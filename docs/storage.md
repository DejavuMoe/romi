# romi 存储架构

romi 的生产持久化只有一种引擎：内嵌 DuckDB。服务端通过 crate
`duckdb = "=1.20001.0"` 从源码静态编译引擎 v2.0.1（v0.2.0 及更早为 v1.5.5），不在目标机安装或查找
`libduckdb`，也不回退到任何其他数据库。引擎经系统 glibc malloc 分配内存，不编入 jemalloc。

## 两级历史

分钟明细默认保留 30 天（后台可设 1–3650 天），较老的完整小时转入 `metric_hour` / `ping_hour`，
小时数据固定保留 365 天。汇总、删除明细和清理过期小时在同一事务内执行；重复维护不会重复计数。
汇总只覆盖最近一年：保留期超过 365 天时，更老的分钟明细到期后直接删除，在此之前也超出历史查询窗口。
累计流量独立保存，不随历史过期而减少。

指标保存样本数与加权和，避免把缺样小时当成完整小时平均。整数和采用 `DECIMAL(38,0)`，
因为 DuckDB 的 `HUGEINT` 导出 Parquet 会变成 DOUBLE，不能用于精确备份往返。
TCP 每小时保存整数延迟的计数分布，查询以计数计算中位数、范围和丢包率，不计算“中位数的中位数”。
分钟和小时数据在查询时组合，管理员最大窗口为一年，公开查询限制为七天。

备份格式 3 包含九张持久表（不包含 session），另加 manifest。后台维护在阻塞线程执行，不占用 Tokio
异步工作线程。Agent 上报、Agent 重连时等待旧会话上报完成的激活步骤、退出登录和修改凭据后重新签发会话
也在阻塞线程上等待 writer；writer 忙时，Agent 连接的心跳和探测推送照常发出，同一会话的上报仍按顺序处理。
DuckDB 的内存参数只限制引擎预算，不是整个 Hub 的 RSS 上限。

## Schema

当前 schema 为 4。节点保存优先级、双向可用带宽、IP 协议可用性、额度输入单位、连续在线起点与到期日的续期锚点。
schema 4 增加续期锚点：schema 3 的数据库（含 v0.2.0 写出的库）打开时迁移，schema 3 及更早的备份恢复时补齐，两者都把锚点设为当时的到期日。旧版本逐次续期已经截断的日期（例如 01-31 先变 02-28、再变 03-28）无法从数据还原，仍按截断后的日号续期，管理员重新填写一次到期日即可恢复。新增列不改变备份成员与 manifest 结构，备份格式仍为 3；schema 4 的备份不能交给 schema 3 的 Hub 恢复。
分钟历史中只有 ZRAM、普通 Swap、Swapfile、交换分区四个字段可为空，读取不到时保留 null；其余分钟指标缺失时按 0 保存。
小时历史按各字段的有效样本数加权，并包含进程数、TCP/UDP 连接数。读取端使用返回的桶宽断开缺失区间，不补零或跨空值连线。
schema 变更在打开数据库时于事务内执行；较新 schema 的数据库或备份不能交给较旧的 Hub，回退方式见[部署](deployment.md#升级与备份)。
本地 GeoLite Country 文件位于数据库同目录的 `GeoLite2-Country.mmdb`，不进入 DuckDB 备份；恢复后可重新下载。

## 文件与启动

数据保存在 `--db` 指定的单个文件中（默认 `romi.db`）；`--db :memory:` 只用于测试，重启即丢失全部数据。

- 路径不存在：创建新的 romi DuckDB 数据库。
- 路径存在且是有效的 romi DuckDB 数据库：直接打开。
- 路径存在但不是 DuckDB 文件：只读取文件头 12 字节即拒绝启动，不加载、改写、重命名或删除原文件；空文件视为新库。
- 是 DuckDB 文件但含有表、却没有 `romi_schema` 记录：打开后拒绝，不写入任何 schema；不含任何表的 DuckDB 文件按新库初始化。

DuckDB 只允许一个进程读写同一数据库文件。romi 另外持有 `<db>.lock` 排他锁，
用明确的中文错误拒绝第二个 Hub 进程，也拒绝同一进程重复打开同一路径（POSIX 锁按进程生效，引擎自己的锁拦不住后者）。
数据库文件、`<db>.wal`、spill 目录与锁文件都限制为当前用户可读写（0600/0700）。
上传中的备份、导出、恢复 staging 与压缩副本都写在数据库同目录，需要同一文件系统有足够空间。

引擎在打开时关闭扩展自动安装/自动加载以及社区与未签名扩展，并设置：

| 参数 | 默认值 |
| --- | --- |
| `--db-memory`（`memory_limit`） | 512MB |
| `--db-threads` | 机器核心数与 8 的较小值，可设 1–64 |
| `--db-temp`（spill 目录） | `<db>.tmp`，上限 2GB |

DuckDB 2.0 另有异步 I/O 线程池（`async_threads`），默认按主机核心数的 4 倍取值；Hub 改为 `--db-threads` 的 4 倍，
在 8 核及以下的主机上与默认相同，更多核心时不再随核心数增长。

Parquet 备份格式静态编入二进制，运行时不需要联网获取扩展。

DuckDB 2.0 遇到致命错误（例如提交时内存不足）会使整个数据库实例失效，之后所有读写都报
`database has been invalidated`；1.5.5 在同类错误下直接终止进程。Hub 发现数据库失效后以退出码 70 退出，
由 systemd（`Restart=on-failure`）重启；已提交的事务在数据库文件或 WAL 中，重启后照常可用。
为了不在提交时耗尽内存，维护压缩在复制前按带主键的历史行数（`metric`、`ping_record`、`metric_hour`、`ping_hour`）估算所需内存，
见[维护](#维护)。

### 引擎升级与文件格式

DuckDB 2.0 能直接打开 1.5.5（romi v0.2.0）写出的数据库及其未合并的 WAL，并在其上继续读写；升级后首次启动不转换文件。
文件格式取决于文件由哪个引擎创建：

| 文件 | 格式 | v0.2.0（DuckDB 1.5.5）能否打开 |
| --- | --- | --- |
| 1.5.5 创建、由新 Hub 打开后继续写入并 CHECKPOINT | 保持 1.x 格式（主头版本 64） | 能（实测） |
| 新 Hub 新建的数据库 | 2.0 格式 | 不能 |
| 恢复备份：staging 新文件替换原库 | 2.0 格式 | 不能 |
| 维护达到压缩条件：复制到新文件后替换 | 2.0 格式 | 不能 |

1.5.5 打开 2.0 格式时报 `Trying to read a database file with version number 999, but we can only read versions between 64 and 68` 并拒绝启动。
因此升级后的库在第一次恢复或第一次压缩时变为旧版不可读；开启自动维护时，压缩可能在无人操作时发生。
新 Hub 写入 1.x 格式文件后崩溃留下的 WAL 能否被 1.5.5 重放没有验证。romi 不支持把升级后的库交回旧版 Hub，
支持的回退方式是用旧版 Hub 恢复升级前下载的备份，见[部署](deployment.md#升级与备份)。

备份是 Parquet，与数据库文件格式无关：v0.3.0 导出的备份（格式 3、schema 3、manifest 记录引擎 `v2.0.1`）实测可由 v0.2.0 恢复。
这只对 schema 相同的两个版本成立；schema 更高的备份会被较旧的 Hub 拒绝。

## 写入队列与 group commit

所有写操作通过一个有界通道提交给唯一的 writer 线程：

- 通道容量为 512。调用方在队列满时阻塞，而不是让内存中的未提交窗口无限增长。
- writer 取到一个遥测任务后，继续取走紧随其后的遥测任务（连同首个最多 256 个），在**一个事务**中提交，
  然后逐条答复调用方。这就是 group commit。遇到非遥测任务即停止合批，该任务随后单独执行。
- 调用方只有在 `COMMIT` 返回后才收到成功。已接受但未提交的写入只存在于进程队列中，断电丢失窗口有界：
  累计流量可由 Agent 下一份绝对值计数报告补回，未提交的分钟指标与探测结果不会重发。

操作分成四类语义：

| 类别 | 例子 | 行为 |
| --- | --- | --- |
| Batch | Agent 的流量累计、分钟指标、探测结果与 last_seen | 与其他遥测共享 group commit；失败处理见下 |
| Solo | 设置、节点、会话及保留期清理 | 单独事务，错误不会连累其他写入 |
| Maintenance | CHECKPOINT、测量可复用空间 | 不推进 generation，不清空/拒绝排队写入 |
| Replace | 恢复备份、达到压缩条件的维护 | 排空并拒绝旧 generation 的排队写入、在换文件的瞬间停止 reader；无论成败都推进 generation |

DuckDB 没有 savepoint，一条语句失败会污染整个事务。因此一批遥测里若有一条失败，
writer 先回滚该事务，再把这一批逐条放进各自的事务重放：只有出错的那条得到失败答复，
同批其他节点的分钟行和探测结果照常提交。`COMMIT` 本身失败时无法归咎于某一条，整批都报告失败。

备份快照不是 Replace。它不经过 writer 队列，而是在 reader 连接的事务中读取；
因此下载备份不会拒绝任何已接受的遥测，也不会断开 Agent 或增加 generation。

替换栅栏只覆盖换文件本身。恢复构建 staging 库、压缩复制整个数据库都可能持续数分钟，
这两段期间只读请求（会话校验、Agent 令牌鉴权、页面与历史读取）不受影响；
但它们占用唯一的 writer，任何写入（包括登录创建会话）会在队列中等待，
替换完成后因 generation 已推进而被拒绝，需要重试。这类等待发生在阻塞线程池上，不占用 Tokio 工作线程；
例外是登录创建会话和恢复完成后重新签发会话，二者仍在请求处理器内等待。只有重命名加重新打开这一步需要排除 reader。
恢复另在开始时退休全部 Agent 会话：恢复期间节点显示为离线，上报被丢弃而不排队，完成后连接关闭，Agent 重新连接。

## 读取与快照

短元数据读取使用 prototype 连接，历史扫描和备份使用三个分析 reader。
这样历史连接全部繁忙时，Agent 鉴权、会话与节点列表仍可读取。
实时视图读取 Agent 最近发布的指标副本，不等待它正在进行的数据库写入。写入顺序与
令牌撤销由单会话状态锁保护。每条语句按次 prepare：`duckdb` 1.10505.0 的 `prepare_cached`
在其他连接提交后会返回陈旧结果；1.20001.0 不再复现（`server/tests/duckdb_engine.rs` 记录此行为），是否改用语句缓存留待单独测量。

三个 reader 连接共享一个池。历史查询在连接池上执行，并带 30 秒中断上限；
一个慢查询不会堵住 writer。备份导出同样使用 reader 连接和单个只读事务，
多张表来自同一个 MVCC 快照，并且在导出期间只持有文件替换栅栏的读侧，
不会把 writer 挡在后面。

## 标识与关系完整性

`node` 与 `ping_task` 的 id 来自 `romi_id` 分配表，在 writer 事务内通过
`UPDATE ... RETURNING` 原子分配。分配器只前进：`resync_ids` 用 `GREATEST` 把 `next`
抬到现存最大 id 加一，绝不调低，所以删除末尾 id 后重启也不会再次发放它。
恢复时另把当前库的计数器作为下界写入 staging 库——备份不含 `romi_id`，
备份之后创建的节点 id 只存在于这份计数器里。删除事务同时清除该对象的历史，
因此新对象既拿不到旧 id，也继承不到旧历史。

DuckDB 的外键不支持级联删除，且其检查看不到同一事务中先执行的子行删除。
romi 因此在应用事务内显式维护关系：删除节点时清空该节点的 traffic、metric、metric_hour、
ping_node、ping_record 和 ping_hour 记录，保留探测任务本身；删除探测任务时清空其指派及历史。
恢复时 `verify_relationships` 会在切换前拒绝任何孤儿。

## 备份格式与限制

备份是一个 gzip tar，包含：

- 每张持久表一个 Parquet 成员；
- 一个 `manifest.json`，记录格式与类型（`romi-duckdb-backup`）、应用 schema 版本、写入引擎、创建时间，以及每张表的行数、字节数和 SHA-256。

`session` 表**不在备份中**。它是运行时安全状态，不是业务数据：恢复后的数据库
始终从当前 schema 创建一张空的 `session` 表，因此恢复不会复活管理员已经注销的登录。

导出不设大小上限；超过 256 MiB 的备份在报告中标记为 `restorable: false`，同一版本无法恢复它，应缩短保留期或先维护。
读取备份时同时执行四个明确上限：压缩文件 ≤ 256 MiB、成员数 ≤ 10（9 张持久表加
manifest）、单个成员展开 ≤ 256 MiB、全部成员展开总量 ≤ 1 GiB。解压采用固定 64 KiB
缓冲流式写入磁盘，不会把大成员整体读进内存；manifest 是唯一允许驻留内存的成员，
且有独立上限。校验/路径检查/重复成员/摘要检查在任何 staging 数据库创建之前完成。
如果平台能提供空闲空间信息，构建 staging 数据库前还会做一次咨询性磁盘空间检查（要求至少为展开大小的两倍再加 16 MiB）；
它不构成预留，最终仍以真实写入错误为准。

## 恢复顺序与回滚

恢复后的账号和密码以备份为准，所以接收上传前先验证当前密码，换取恢复票据（见[安全边界](security-baseline.md)）；
没有有效票据的分片在写入前被拒绝，不能开始、截断、续写或完成一次上传。

恢复按以下顺序执行，把可能失败的工作放在旧库被永久丢弃之前。staging 数据库先以
不带 `metric`、`metric_hour`、`ping_record`、`ping_hour` primary key 的形式建表并批量装入，再通过
`ALTER TABLE ... ADD PRIMARY KEY` 构建 ART 索引；这避免 DuckDB 在逐行写入时维护
大索引而超出正常服务的 memory limit。恢复会根据归档行数临时提高 staging 的
DuckDB memory limit，并在主机内存预算不足时返回明确错误，而不是让进程被 OOM kill：

1. 校验归档（成员、路径、数量、展开大小、类型、摘要）。
2. 在 scratch 文件中构建完整的新数据库，逐表导入并校验行数、列名和类型。
3. 在同一 staging 数据库中执行恢复变换：构建延迟的主键（重复行即失败）、清空 session 表、清除已下线功能的设置、校验关系，再按现存最大 id 与当前库计数器抬高 id 分配器。
4. CHECKPOINT 并关闭 staging 数据库。
5. 对当前库执行 `CHECKPOINT`，把 WAL 折入主文件；失败则中止恢复，原库不变。
6. 在替换栅栏内激活：关闭旧库所有连接，原文件连同 `<db>.wal` 改名为 `.replaced`（`.replaced.wal`），staging 改名到正式路径。
7. 重新打开全部读写连接后返回成功。激活成功后恢复不再需要任何数据库变更。

原文件只在新文件成功打开后才删除；改名发布失败或新文件打开失败都会把原文件及其 WAL
改名回来并重新打开，回滚只删除新文件留下的 WAL。因此失败的恢复仍然留在原数据库上。内存数据库则在一个事务里替换所有持久表，
且所有可失败步骤在 `COMMIT` 之前完成。

## 维护

`POST /api/db/maintenance` 与 `Db::maintenance()`：

1. 先把过期的分钟明细汇总进小时表，再删除过期分钟明细与超过 365 天的小时数据（不触碰累计流量）。
2. 执行 `CHECKPOINT`，把 WAL 折入主文件。
3. 读取 `pragma_database_size()` 的可复用空间。
4. 仅当可复用空间不少于 4 MiB 时，复制到新文件并切换（Replace 语义）。复制会在新文件里重建历史表的主键索引，
   所需内存按 128 MiB 加每行 80 字节估算（100 节点、30 天约 1.3 千万行时约 1.1 GiB）。估算超过 `--db-memory` 时，
   复制期间整个引擎的 `memory_limit` 临时提高到估算值，切换后恢复为配置值；Hub 进程的 RSS 在这段时间相应升高。
   估算超过主机内存的 3/4（且超过 `--db-memory`）时不复制，返回错误说明所需与可用内存，已完成的清理和 CHECKPOINT 保留，数据库照常使用。
5. 报告清理的行数 `pruned`、实测 `freed`（磁盘字节差）、`reusable`、`compacted` 和文件大小。

## 历史查询

历史查询（`Db::metrics` / `Db::ping_records`）在同一节点 id 上过滤后按时间分桶。
按 DuckDB 默认参数（`index_scan_percentage = 0.001`、`index_scan_max_count = 2048`），匹配行数超过
2048 与表行数 0.1% 中的较大者时不走 ART 索引，而是顺序扫描并靠 ts zone map 剪裁时间范围。
测量方法见[容量基准](bench.md)。

## 监控与关闭

`GET /api/db` 的 `queue` 字段暴露 writer 队列诊断：

- `queued_ops_current` / `queue_capacity` / `batch_capacity`
- `accepted_ops_total` / `committed_ops_total` / `completed_ops_total` / `refused_ops_total` / `failed_ops_total` / `submit_failed_ops_total`
- `transactions_total` / `batch_transactions_total` / `batch_ops_total`
- `max_batch_size` / `average_batch_size`
- `queue_wait_us_*` 与 `transaction_us_*`

`committed_ops_total` 按操作计数，不按事务计数；一个包含 N 条遥测的 group commit
同时贡献 N 个 committed operation 和 1 个 batch transaction。被 generation 失效拒绝或
执行失败的任务不会计入已提交。

`Db::close()` 先停止接受新工作，然后确定性地等待 writer 排空已接受任务并完成最终
CHECKPOINT；随后等待所有进行中的 reader，关闭 prototype/reader/writer 连接，最后释放
`<db>.lock`。关闭返回成功后，不再有活动存储句柄使用该文件，同一路径可以立即重新打开。
如果 writer 无法结束，关闭会等待而不是返回一个“成功但仍有未完成写入”的结果；
硬终止由进程 supervisor 负责。

最后一个 `Db` 句柄被直接 drop（没有显式 close）时也执行同一段排空/关闭顺序，因此
implicit drop 不会比优雅关闭更早释放文件锁。
