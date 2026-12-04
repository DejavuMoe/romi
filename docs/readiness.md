# 验证记录

本页保存版本候选执行过的检查。结果只适用于当时的源码和产物，不表示当前开发分支已经通过同样的检查。

## 记录规则

- 每次发版在本页新增一个 `## vX.Y.Z` 小节，新版本在上，旧版本的小节保留不改。
  当前 `VERSION` 的小节缺失或为空会让版本门禁失败，见[发布](release.md)。
- 小节记录发版前在本地实际执行的检查、结果和未覆盖的范围，不写未执行的检查，也不预填结果。
- 小节随候选提交一起提交，因此不写候选提交自身的 SHA：版本标签指向的提交就是它适用的源树。
- CI、Release 与 Release Rehearsal 的结果以 GitHub 上同一提交的运行记录为准（查询方法见[发布](release.md)），不复制到本页。

## v0.3.4

2026-12-05 执行。本版本修复 Agent 握手、公开页地球与后台节点检查器的缺陷，不改数据库 schema、备份格式和 Agent 协议。下表的检查执行在 `bbcc15c` 的源树上，在 Debian Linux 的 ext4 工作区以调试构建运行；之后的提交只改构建目录配置、Release 工作流、版本号、本小节和发布说明，未在本地重跑，完整检查交给同一提交的 CI。

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `make check-scripts check-licenses check-frontends check-format check-clippy check-rust-tests` | 通过 | 脚本、许可、两端前端 lint 与单测、fmt、Clippy；Hub 255、Agent 37 项测试通过，1 项手动基准按设计忽略 |
| `make e2e` | 通过 | 桌面与手机两个项目共 205 项通过、5 项按项目跳过，8 个 worker；含本版本新增的「保存确认的同一刻离开不再询问未保存修改」用例 |
| `pnpm test:e2e e2e/public.spec.mjs -g "public cards keep" --repeat-each 16`（16 个 worker） | 通过 | 卡片网格用例改为按布局行归类后，在高负载下 32 次全部通过 |
| `make check-docs` | 通过 | 文档站构建、站内链接与锚点、搜索、移动导航与各宽度溢出 |
| `node designs/romi-next/tools/exercise.cjs` | 通过 | 已批准原型的 8 项浏览器检查；执行在 `fcaff74` |

未覆盖：

- release 二进制的 smoke、live-capacity 与 E2E 未在本地执行；由同一候选提交的 CI 对发布构建运行。
- 同一候选提交的远端 CI、四个平台、OpenRC Agent 演练、候选组装与 Release Rehearsal；这些结果需由该提交的实际工作流提供。
- 从 v0.3.3 升级未演练：本版本不改数据库、备份格式和 Agent 协议。
- 只在 Chromium 的桌面与手机模拟下执行；真实服务器部署、Firefox、真实 iOS/Safari、触摸硬件与读屏器未验证。

## v0.3.3

2026-12-05 执行。本版本修复 Hub、Agent、安装器与两个前端的缺陷，实时推送改为只发送变化，不改数据库 schema、备份格式和 Agent 协议。完整检查交给同一提交的 CI 与 Linux platforms；下表只列发版前在本地执行过的检查。除版本一致性检查外，它们执行在候选提交的前一个提交上，两者只差版本号、本小节和发布说明。构建和运行时检查在 Debian Linux 的 ext4 工作区执行。

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `make check-linux` | 通过 | 脚本、版本与许可、两端前端 lint（0 警告）与单测、fmt、Clippy；Hub 240、`clock` 对照 6、DuckDB 引擎 9、Agent 36 项测试通过，1 项手动基准按设计忽略 |
| `make release-binaries` 后 `scripts/smoke.py --release` | 通过 | release Hub/Agent：登录、节点、DuckDB 存储、凭据轮换、真实 Agent 指标与版本化分发 |
| `ROMI_E2E_BIN_DIR=target/release pnpm test:e2e` | 通过 | 桌面与手机两个项目共 203 项通过、5 项按项目跳过；含本版本新增的检查器保留未保存输入、轮询状态、隐藏标签页放开实时连接等用例 |
| `scripts/check_live_capacity.py --bin-dir target/release` | 通过 | 真实套接字：单地址 4 个、匿名 64 个、管理员预留 32 个实时连接，超限拒绝，关闭后席位回收 |
| `make check-docs` | 通过 | 文档站 86 个页面（四种语言）、770 个本地链接与锚点、688 种布局、搜索与移动导航 |
| `python scripts/version.py check` | 通过 | 候选提交上的 VERSION、两份 Cargo 清单与锁文件、Agent 镜像标签和本小节 |

在更早的提交上执行、之后未重跑的检查：

- `scripts/bench.py --nodes 100|500 --interval 5 --stagger --viewers 8 --seconds 40`，全量与 `--delta` 各 3 次，release 二进制：8 个观看者的推送带宽中位数在 100 个节点下为 546,915 与 90,827 字节/秒，500 个节点下为 2,391,773 与 501,712 字节/秒；各组写入失败与拒绝均为 0。执行时尚未包含之后的 lint 清理与文档提交，两者不改 Hub。

未覆盖：

- 同一候选提交的远端 CI、四个平台、OpenRC Agent 演练、候选组装与 Release Rehearsal；这些结果需由该提交的实际工作流提供。
- 从 v0.3.2 升级未演练：本版本不改数据库、备份格式和 Agent 协议。
- 删除节点后重新打开数据库归还内存，只有强制进入该路径的单元测试，没有在千万行级的数据库上确认上限降回与内存释放。cgroup 内存上限的读取只有解析测试，未在 cgroup v1、LXC 或设了 `MemoryMax=` 的真实服务中执行。
- 基准中的历史查询在两种推送方式下各有数百次错误响应，原因未分析，也未与此前版本对照；基准只用于比较两种推送方式的带宽，不作为与旧版本比较的性能结论。
- 监测图表按探测间隔计算步长的修复用拦截的响应验证，没有真实 Agent 探测数据的端到端复现。
- 只在 Chromium 的桌面与手机模拟下执行；真实服务器部署、Firefox、真实 iOS/Safari、触摸硬件与读屏器未验证。
- `e2e/visual-contract.spec.mjs` 的参考图比对未启用（未设置 `ROMI_VISUAL_REFERENCE`），只执行了其中的实测断言。

## v0.3.2

2026-12-04 执行。本版本不改界面与功能：两个前端移除 Tailwind 与不再渲染的组件，Hub 的接口与存储代码按领域拆分，Hub 自身代码不再使用 chrono。完整检查交给同一提交的 CI 与 Linux platforms；下表只列发版前在本地执行过的检查，均在候选提交的源树上执行。

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `make check-linux` | 通过 | 脚本、版本与许可、两端前端 lint/单测、fmt、Clippy；Hub 203、`clock` 对照 6、DuckDB 引擎 9、Agent 33 项测试通过 |
| `make release-binaries` 后 `scripts/smoke.py --release` | 通过 | release Hub/Agent：登录、节点、DuckDB 存储、凭据轮换、真实 Agent 指标 |
| `ROMI_E2E_BIN_DIR=target/release pnpm test:e2e` | 通过 | 桌面与手机两个项目共 197 项通过、5 项按项目跳过 |
| `scripts/check_live_capacity.py --bin-dir target/release` | 通过 | 真实套接字：单地址 4 个、匿名 64 个、管理员预留 32 个实时连接，超限拒绝，关闭后席位回收 |
| `make check-docs` | 通过 | 文档站页面、本地链接与锚点、布局、搜索与移动导航 |
| 计算样式对比 | 通过 | 移除 Tailwind 前后，在真实 Hub 上对公开页、节点详情、登录、节点管理、检查器四个页签与五个分区页，按 1280 与 390 宽逐元素比较计算样式：除 `.sr-only` 新增的 `margin: -1px` 与 `clip-path`，只有不生效的属性不同。对比在版本号变更之前的提交上执行，节点均未连接 |
| `server/tests/clock.rs` | 通过 | `clock` 与 chrono 对照：1500–2500 年逐日的日期换算、月份加法、日期解析，以及 20 个时区 1900–2100 年的本地午夜与偏移（glibc） |
| `python scripts/version.py check` | 通过 | 候选提交上的 VERSION、两份 Cargo 清单与锁文件、Agent 镜像标签和本小节 |

未覆盖：

- 同一候选提交的远端 CI、四个平台、OpenRC Agent 演练、候选组装与 Release Rehearsal；这些结果需由该提交的实际工作流提供。
- 从 v0.3.1 升级未演练：本版本不改数据库、备份格式和 Agent 协议。资源占用未重测。
- 计算样式对比不含在线节点的指标界面、悬停与聚焦状态、添加节点对话框；这些只由 E2E 的断言覆盖。
- `clock` 未在 musl 上执行（Hub 只发布 GNU 构建）；运行中更换系统时区、`TZ` 为 chrono 不接受的写法时的行为未测试。
- 锁文件在无法访问 npm registry 的环境中以 `pnpm install --offline` 更新；联网的 `--frozen-lockfile` 安装由 CI 执行。
- 只在 Chromium 的桌面与手机模拟下执行；真实服务器部署、Firefox、真实 iOS/Safari、触摸硬件与读屏器未验证。
- `e2e/visual-contract.spec.mjs` 的参考图比对未启用（未设置 `ROMI_VISUAL_REFERENCE`），只执行了其中的实测断言。

## v0.3.1

2026-12-04 执行。本版本只改两个前端及其测试与文档，不改 Hub、Agent、存储和发布脚本。完整检查交给同一提交的 CI 与 Linux platforms；下表只列发版前在本地执行过的检查。除版本一致性检查外，它们执行在候选提交的前一个提交上，两者只差版本号、本小节和发布说明。构建和运行时检查在 Debian Linux 的 ext4 工作区执行。

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `make check-linux` | 通过 | 脚本、版本与许可、两端前端 lint/单测、fmt、Clippy；Hub 203、DuckDB 引擎 9、Agent 33 项测试通过 |
| `make release-binaries` 后 `scripts/smoke.py --release` | 通过 | release Hub/Agent：登录、节点、DuckDB 存储、凭据轮换、真实 Agent 指标 |
| `ROMI_E2E_BIN_DIR=target/release pnpm test:e2e` | 通过 | 桌面与手机两个项目共 197 项通过、5 项按项目跳过；含本版本新增的自绘下拉、分卡保存、状态筛选计数、错误不推动控件、历史表格与监测对齐用例 |
| `scripts/check_live_capacity.py --bin-dir target/release` | 通过 | 真实套接字：单地址 4 个、匿名 64 个、管理员预留 32 个实时连接，超限拒绝，关闭后席位回收 |
| `make check-docs` | 通过 | 文档站 21 个页面、155 个本地链接与锚点、168 种布局、搜索与移动导航 |
| 原型检查 `designs/romi-next/tools/exercise.cjs` | 通过 | 已批准原型的 60 个状态、16 个页面 320–1440px、触控尺寸、键盘、减少动态效果、对齐、刻度与地球；在原型批准前的最后一次修改之后执行 |
| `python scripts/version.py check` | 通过 | 候选提交上的 VERSION、两份 Cargo 清单与锁文件、Agent 镜像标签和本小节 |

未覆盖：

- 同一候选提交的远端 CI、四个平台、OpenRC Agent 演练、候选组装与 Release Rehearsal；这些结果需由该提交的实际工作流提供。
- 从 v0.3.0 升级未演练：本版本不改数据库、备份格式和 Agent 协议。资源占用未重测。
- 监测表格按时间对齐的用例用拦截的 `/metrics` 响应合成延迟样本，测试 Hub 没有产生探测数据的 Agent；真实探测数据下的对齐与步长显示没有端到端复现。
- 自动填充底色与 Edge 自带密码按钮的隐藏无法由自动化触发，只核对了样式规则。
- 只在 Chromium 的桌面与手机模拟下执行；真实服务器部署、Firefox、真实 iOS/Safari、触摸硬件与读屏器未验证。
- `e2e/visual-contract.spec.mjs` 的参考图比对未启用（未设置 `ROMI_VISUAL_REFERENCE`），只执行了其中的实测断言。

## v0.3.0

2026-12-03 执行。本版本的完整检查交给同一提交的 CI 与 Linux platforms；下表只列发版前在本地执行过的检查。除版本一致性检查外，它们执行在候选提交的前一个提交上，两者只差版本号、本小节和发布说明。构建和运行时检查在 Debian Linux 的 ext4 工作区执行。

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `make check-linux` | 通过 | 脚本、版本与许可、两端前端 lint/单测、fmt、Clippy；Hub 203、DuckDB 引擎 9、Agent 33 项测试通过 |
| `make release-binaries` 后 `scripts/smoke.py --release` | 通过 | release Hub/Agent：登录、节点、引擎版本 v2.0.1、凭据轮换、真实 Agent 指标与版本化分发 |
| 从 v0.2.0 升级 | 通过 | 用校验过 SHA-256 的 v0.2.0 发布包写库，再用本版本 release Hub 打开：schema 3 迁移到 4，续期锚点等于迁移时的到期日，节点、设置、探测任务与历史保持，v0.2.0 与本版本的 Agent 均能上报；v0.2.0 能恢复升级前的备份，并按预期拒绝升级后的数据库与本版本导出的备份 |
| `python scripts/version.py check` | 通过 | 候选提交上的 VERSION、两份 Cargo 清单与锁文件、Agent 镜像标签和本小节 |

在更早的提交上执行、之后未重跑的检查：

- 512 MB 内存上限、100 个节点 30 天历史（约 1300 万行带主键的历史）：清理 15 天加维护压缩，在 v0.2.0 升级来的库和本版本新建的库上各完成 2 次以上，实例未失效，剩余行数与 DuckDB 1.5.5 的结果逐表一致；删除节点在两种文件格式下完成，Hub 未退出。执行时尚未合并 schema 4 的改动，该改动不涉及清理、压缩和删除节点。
- `scripts/platform_build.py --target x86_64-unknown-linux-gnu`：Debian 12 构建镜像内编译和容器内 smoke 通过，符号要求最高 GLIBC_2.34。执行时尚未加入压缩、删除节点与清理的内存修复。
- 10 个 Agent 接入 90 秒、各 3 次取中位数：Hub 空闲 RSS 39,760 KiB、峰值 72,132 KiB、CPU 2.16%（同机 DuckDB 1.5.5 为 34,304 KiB、68,944 KiB、1.10%）。分析基准只各运行 1 次，不满足[基准](bench.md)要求的次数，不作为性能结论。

未覆盖：

- 同一候选提交的远端 CI、四个平台、OpenRC Agent 演练、候选组装与 Release Rehearsal；这些结果需由该提交的实际工作流提供。
- aarch64 构建未在本地执行。自动维护失败后不再于重启时立即重试，只有调度逻辑的单元测试，没有端到端复现。
- 本版本写过的 1.x 格式数据库在崩溃后留下的 WAL 能否被 DuckDB 1.5.5 重放。
- 真实服务器部署、真实 iOS/Safari、触摸硬件与读屏器；`make live-capacity`、`make check-docs` 与完整 E2E 未在最终源树上本地执行。

## v0.2.0

2026-10-01 执行。构建和运行时检查在 Debian Linux 的 ext4 工作区执行；需要 Git 元数据或修改临时 Git 仓库的发布工具检查在 Windows 检出中执行。

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `make check-linux` | 通过 | 脚本、版本与许可、两端前端 lint/单测、fmt、Clippy；Hub 171、DuckDB 引擎 9、Agent 26 项测试通过，1 项手动基准按设计忽略 |
| `ROMI_E2E_BIN_DIR=target/release pnpm test:e2e` | 115 通过，5 跳过 | 重新构建 release Hub；桌面 1280×900、移动 390×844 Chromium；真实 Hub 的登录、匿名隔离、数据和设置回归，以及 v15 详情、导航、检查器、三步接入、注册列表、精确计数；窄屏系统字体回退、长站点名和导航点击区域 |
| `make smoke` | 通过 | release Hub/Agent：登录、节点、DuckDB 单写锁、凭据轮换、真实 Agent 指标与版本化分发 |
| `make live-capacity` | 通过 | 真实套接字席位上限、超额拒绝与关闭后回收 |
| `make check-docs` | 通过 | 文档构建、站内链接、明暗/响应式布局、搜索与移动导航 |
| 发布脚本与文档链接检查 | 通过 | 发布工具 15 项自测、发布矩阵、演练标签、归档防护与项目文档本地链接；未推送或创建版本标签 |
| UI 契约与文案清单 | 通过 | 5 个 surface 的结构/映射；额外采集生产 DOM 的 498 条字符串并分类审查，70 条提示为运行状态或数据属性 |
| 原型/生产渲染与详情补测 | 通过 | 1440×900、390×844 截图对照；详情在中英文 320/390/768/1440px 无溢出，实时曲线、图表/表格、十字线、缩放、刷新失败与重试 |

未覆盖：

- 同一候选提交的远端 CI、四个平台、候选组装与 Release Rehearsal；这些结果需由该提交的实际工作流提供。
- 真实服务器部署、真实 iOS/Safari、触摸硬件与读屏器。
- 浏览器接入流程中的 Agent 上报和分发可用性使用合成状态；真实 Agent 上报与分发由 release smoke 检查。跨版本升级、四平台发行和 GHCR 发布未在本候选执行。
- 监测、通知、数据、安全和站点设置的页面主体保留既有布局与中文文案；v15 后台迁移覆盖登录、导航和节点管理流程。

## v0.1.0

2026-09-25 执行。Linux 检查在 Debian WSL2 的 ext4 构建镜像中运行；需要 Git 元数据或会修改临时 Git 仓库的脚本在 Windows 检出中运行。

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| `make check-linux` | 通过 | 脚本自测、版本同步、第三方许可清单（419 个组件）、两端前端 lint/单测、fmt、Clippy；Rust 测试 Hub 170、DuckDB 引擎 9、Agent 26（另 1 项手动基准按设计忽略） |
| `make smoke` | 通过 | release 二进制：登录、创建节点、私有默认值、DuckDB 单写锁、令牌轮换、Agent 上报、健康检查与版本化 Agent 分发 |
| `make e2e` | 88 通过，2 项按设计跳过 | 桌面 1280×900 与移动 390×844 Chromium；公开页、登录与全部后台页面的 v14 视觉契约、弹窗与手机底部面板 |
| `make check-docs` | 通过 | 22 个页面、23 个站内路径与资源、中文搜索、320/390/1360px 无横向溢出 |
| `make live-capacity` | 通过 | 真实套接字：单地址 4 个、匿名 64 个、管理员预留 32 个实时连接，关闭后席位回收 |
| `scripts/release.py check` 等发布脚本（Windows） | 通过 | 发布工具 15 项自测、发布矩阵、演练标签只在本地、快照安全检查 |
| `scripts/documentation_audit.py check`（Windows） | 通过 | 项目文档本地链接 |
| `scripts/publish_image.py` 对本地 registry | 通过 | 发布演练产出的两个镜像归档：架构核对、单架构推送、合成含 linux/amd64 与 linux/arm64 的索引并输出摘要 |
| `validate_workflow.py contract --phase implemented` | 通过 | 3 个界面契约；32 条内容审查提示为已复核的数据属性标识 |

未覆盖：

- 真实服务器上的完整部署（systemd、Nginx 与公共 CA 证书）。Release Rehearsal 在 CI 的一次性 runner 上演练 systemd、TLS、注册、重装与重启；真实 VPS 部署由维护者另行测试。
- 向 GHCR 的实际推送与镜像 attestation 只在打标签的发布 job 中发生，本地只对临时 registry 演练。
- OpenRC 安装由 Linux platforms 工作流的 musl 任务验证，本地未重复。
- 100/500 节点的容量基准未在本候选重跑，方法见[容量基准](bench.md)。
- 真实 iOS/Safari 设备、触摸硬件与读屏器。
