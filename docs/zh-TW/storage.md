# romi 儲存架構

romi 的正式環境持久化只有一種引擎：內嵌 DuckDB。伺服器端透過 crate
`duckdb = "=1.20001.0"` 從原始碼靜態編譯引擎 v2.0.1（v0.2.0 及更早為 v1.5.5），不在目標機器安裝或尋找
`libduckdb`，也不回退到任何其他資料庫。引擎經系統 glibc malloc 配置記憶體，不編入 jemalloc。

## 維運要點

| 問題 | 結論 |
| --- | --- |
| 歷史保留多久 | 分鐘明細預設 30 天（可設 1–3650），小時歷史固定 365 天，見[兩級歷史](#two-tier-history) |
| 怎樣備份 | 在面板「数据」頁下載；不要複製執行中的資料庫檔案，見[備份格式與限制](#backup-format-and-limits) |
| 備份有多大的限制 | 壓縮後超過 256 MiB 的備份無法在同一版本還原 |
| 還原會改變什麼 | 取代全部資料，帳號密碼換成備份裡的，舊登入工作階段失效，見[還原順序與回滾](#restore-order-and-rollback) |
| 怎樣回收磁碟空間 | 在「数据」頁執行維護，見[維護](#maintenance) |
| 能否降級 | 較新 schema 的資料庫和備份不能交給較舊的 Hub，見 [Schema](#schema) |

以下各節說明實作細節。

## 兩級歷史 {#two-tier-history}

分鐘明細預設保留 30 天（後台可設 1–3650 天），較舊的完整小時轉入 `metric_hour` / `ping_hour`，
小時資料固定保留 365 天。彙總與刪除同一段分鐘明細在同一交易內執行，每個交易最多處理一天的分鐘明細，積壓多天時逐日提交；重複維護不會重複計數，中途失敗時已提交的日子保留、其餘留給下一次清理。
彙總只涵蓋最近一年：保留期超過 365 天時，更舊的分鐘明細到期後直接刪除，在此之前也超出歷史查詢視窗。
累計流量獨立保存，不隨歷史過期而減少。

指標保存樣本數與加權和，避免把缺樣小時當成完整小時平均。整數和採用 `DECIMAL(38,0)`，
因為 DuckDB 的 `HUGEINT` 匯出 Parquet 會變成 DOUBLE，不能用於精確備份往返。
TCP 每小時保存整數延遲的計數分布，查詢以計數計算中位數、範圍和遺失率，不計算「中位數的中位數」。
分鐘和小時資料在查詢時組合，管理員最大視窗為一年，公開查詢限制為七天。

備份格式 3 包含九張持久資料表（不包含 session），另加 manifest。後台維護在阻塞執行緒執行，不占用 Tokio
非同步工作執行緒。Agent 上報、Agent 重連時等待舊工作階段上報完成的啟用步驟、登出和修改憑據後重新簽發工作階段
也在阻塞執行緒上等待 writer；writer 忙碌時，Agent 連線的心跳和探測推送照常送出，同一工作階段的上報仍按順序處理。
DuckDB 的記憶體參數只限制引擎預算，不是整個 Hub 的 RSS 上限。

## Schema {#schema}

目前 schema 為 4。節點保存優先順序、雙向可用頻寬、IP 協定可用性、額度輸入單位、連續上線起點與到期日的續期錨點。
schema 4 新增續期錨點：schema 3 的資料庫（含 v0.2.0 寫出的資料庫）開啟時遷移，schema 3 及更早的備份還原時補齊，兩者都把錨點設為當時的到期日。舊版本逐次續期已經截斷的日期（例如 01-31 先變 02-28、再變 03-28）無法從資料還原，仍按截斷後的日號續期，管理員重新填寫一次到期日即可恢復。新增欄位不改變備份成員與 manifest 結構，備份格式仍為 3；schema 4 的備份不能交給 schema 3 的 Hub 還原。
分鐘歷史中只有 ZRAM、一般 Swap、Swapfile、交換分割區四個欄位可為空，讀取不到時保留 null；其餘分鐘指標缺失時按 0 保存。
小時歷史按各欄位的有效樣本數加權，並包含行程數、TCP/UDP 連線數。讀取端使用回傳的桶寬斷開缺失區間，不補零或跨空值連線。
schema 變更在開啟資料庫時於交易內執行；較新 schema 的資料庫或備份不能交給較舊的 Hub，回退方式見[部署](deployment.md#upgrade-and-backup)。
本機 GeoLite Country 檔案位於資料庫同目錄的 `GeoLite2-Country.mmdb`，不進入 DuckDB 備份；還原後可重新下載。

## 檔案與啟動 {#files-and-startup}

資料保存在 `--db` 指定的單一檔案中（預設 `romi.db`）；`--db :memory:` 只用於測試，重新啟動即遺失全部資料。

- 路徑不存在：建立新的 romi DuckDB 資料庫。
- 路徑不存在而 `<db>.replaced` 存在：這是一次被中斷的檔案切換（還原或壓縮）留下的原資料庫，Hub 把它連同 WAL 改名回原路徑後開啟，並在日誌中記錄。
- 路徑存在且是有效的 romi DuckDB 資料庫：直接開啟。
- 路徑存在但不是 DuckDB 檔案：只讀取檔頭 12 位元組即拒絕啟動，不載入、改寫、重新命名或刪除原檔案；空檔案視為新資料庫。
- 是 DuckDB 檔案但含有資料表、卻沒有 `romi_schema` 記錄：開啟後拒絕，不寫入任何 schema；不含任何資料表的 DuckDB 檔案按新資料庫初始化。

DuckDB 只允許一個行程讀寫同一資料庫檔案。romi 另外持有 `<db>.lock` 排他鎖，
用明確的中文錯誤訊息拒絕第二個 Hub 行程，也拒絕同一行程重複開啟同一路徑（POSIX 鎖按行程生效，引擎自己的鎖攔不住後者）。
資料庫檔案、`<db>.wal`、spill 目錄與鎖檔案都限制為目前使用者可讀寫（0600/0700）。
上傳中的備份、匯出、還原 staging 與壓縮副本都寫在資料庫同目錄，需要同一檔案系統有足夠空間。

引擎在開啟時關閉擴充功能自動安裝/自動載入以及社群與未簽署擴充功能，並設定：

| 參數 | 預設值 |
| --- | --- |
| `--db-memory`（`memory_limit`） | 512MB |
| `--db-threads` | 機器核心數與 8 的較小值，可設 1–64 |
| `--db-temp`（spill 目錄） | `<db>.tmp`，上限 2GB |

DuckDB 2.0 另有非同步 I/O 執行緒池（`async_threads`），預設按主機核心數的 4 倍取值；Hub 改為 `--db-threads` 的 4 倍，
在 8 核及以下的主機上與預設相同，更多核心時不再隨核心數增長。

Parquet 備份格式靜態編入二進位檔，執行時不需要連網取得擴充功能。

DuckDB 2.0 遇到致命錯誤（例如提交時記憶體不足）會使整個資料庫實例失效，之後所有讀寫都報
`database has been invalidated`；1.5.5 在同類錯誤下直接終止行程。Hub 發現資料庫失效後以結束碼 70 結束，
由 systemd（`Restart=on-failure`）重新啟動；已提交的交易在資料庫檔案或 WAL 中，重新啟動後照常可用。
為了不在提交時耗盡記憶體，維護壓縮在複製前按帶主鍵的歷史列數（`metric`、`ping_record`、`metric_hour`、`ping_hour`）估算所需記憶體，
見[維護](#maintenance)。

### 引擎升級與檔案格式 {#engine-upgrade-and-file-format}

DuckDB 2.0 能直接開啟 1.5.5（romi v0.2.0）寫出的資料庫及其未合併的 WAL，並在其上繼續讀寫；升級後首次啟動不轉換檔案格式。
v0.2.0 的資料庫同時是 schema 3，新 Hub 開啟時遷移到 schema 4（見 [Schema](#schema)），此後 v0.2.0 以「schema 版本为 4，高于本服务支持的 3」拒絕啟動，
與檔案格式無關。檔案格式取決於檔案由哪個引擎建立，決定 DuckDB 1.5.5 本身能否讀取它：

| 檔案 | 格式 | DuckDB 1.5.5 能否讀取 |
| --- | --- | --- |
| 1.5.5 建立、由新 Hub 開啟後繼續寫入並 CHECKPOINT | 保持 1.x 格式（主標頭版本 64） | 能 |
| 新 Hub 新建的資料庫 | 2.0 格式 | 不能 |
| 還原備份：staging 新檔案取代原資料庫 | 2.0 格式 | 不能 |
| 維護達到壓縮條件：複製到新檔案後取代 | 2.0 格式 | 不能 |

1.5.5 開啟 2.0 格式時報 `Trying to read a database file with version number 999, but we can only read versions between 64 and 68` 並拒絕啟動。
新 Hub 寫入 1.x 格式檔案後當機留下的 WAL 能否被 1.5.5 重放沒有驗證。升級後的資料庫不能交回 v0.2.0，
支援的回退方式是用 v0.2.0 還原升級前下載的備份，見[部署](deployment.md#upgrade-and-backup)。

備份是 Parquet，與資料庫檔案格式無關，但帶有 schema 版本：v0.3.0 匯出的備份是 schema 4，v0.2.0 以「备份来自更新的 romi（schema 4，本版本读取 3）」拒絕還原。

## 寫入佇列與 group commit

所有寫入操作透過一個有界通道提交給唯一的 writer 執行緒：

- 通道容量為 512。呼叫方在佇列滿時阻塞，而不是讓記憶體中的未提交視窗無限增長。
- writer 取到一個遙測任務後，繼續取走緊隨其後的遙測任務（連同首個最多 256 個），在**一個交易**中提交，
  然後逐筆答覆呼叫方。這就是 group commit。遇到非遙測任務即停止合批，該任務隨後單獨執行。
- 呼叫方只有在 `COMMIT` 回傳後才收到成功。已接受但未提交的寫入只存在於行程佇列中，斷電遺失視窗有界：
  累計流量可由 Agent 下一份絕對值計數回報補回，未提交的分鐘指標與探測結果不會重發。

操作分成四類語意：

| 類別 | 例子 | 行為 |
| --- | --- | --- |
| Batch | Agent 的流量累計、分鐘指標、探測結果與 last_seen | 與其他遙測共用 group commit；失敗處理見下 |
| Solo | 設定、節點、工作階段及保留期清理 | 單獨交易，錯誤不會連累其他寫入 |
| Maintenance | CHECKPOINT、測量可重複使用空間 | 不推進 generation，不清空/拒絕排隊寫入 |
| Replace | 還原備份、達到壓縮條件的維護 | 排空並拒絕舊 generation 的排隊寫入、在換檔案的瞬間停止 reader；無論成敗都推進 generation |

DuckDB 沒有 savepoint，一條陳述式失敗會污染整個交易。因此一批遙測裡若有一筆失敗，
writer 先回滾該交易，再把這一批逐筆放進各自的交易重放：只有出錯的那筆得到失敗答覆，
同批其他節點的分鐘列和探測結果照常提交。`COMMIT` 本身失敗時無法歸咎於某一筆，整批都回報失敗。

備份快照不是 Replace。它不經過 writer 佇列，而是在 reader 連線的交易中讀取；
因此下載備份不會拒絕任何已接受的遙測，也不會中斷 Agent 或增加 generation。

取代柵欄只涵蓋換檔案本身。還原建置 staging 資料庫、壓縮複製整個資料庫都可能持續數分鐘，
這兩段期間唯讀請求（工作階段驗證、Agent 權杖鑑別、頁面與歷史讀取）不受影響；
但它們占用唯一的 writer，任何寫入（包括登入建立工作階段）會在佇列中等待，
取代完成後因 generation 已推進而被拒絕，需要重試。這類等待發生在阻塞執行緒池上，不占用 Tokio 工作執行緒；
例外是還原完成後重新簽發工作階段，它仍在請求處理器內等待。只有重新命名加重新開啟這一步需要排除 reader。
還原另在開始時退休全部 Agent 工作階段：還原期間節點顯示為離線，上報被丟棄而不排隊，完成後連線關閉，Agent 重新連線。

## 讀取與快照

短中繼資料讀取使用 prototype 連線，歷史掃描和備份使用三個分析 reader。
這樣歷史連線全部忙碌時，Agent 鑑別、工作階段與節點清單仍可讀取。
即時檢視讀取 Agent 最近發布的指標副本，不等待它正在進行的資料庫寫入。寫入順序與
權杖撤銷由單一工作階段狀態鎖保護。每條陳述式按次 prepare：`duckdb` 1.10505.0 的 `prepare_cached`
在其他連線提交後會回傳過期結果；1.20001.0 不再重現（`server/tests/duckdb_engine.rs` 記錄此行為），是否改用陳述式快取留待單獨測量。

三個 reader 連線共用一個連線池，全部忙碌時，等待的查詢使用最先歸還的那個連線。歷史查詢帶 30 秒中斷上限；
一個慢查詢不會堵住 writer。備份匯出同樣使用 reader 連線和單一唯讀交易，
多張資料表來自同一個 MVCC 快照。連線和檔案取代柵欄的讀取側只在把各資料表寫成 Parquet 時持有，打包壓縮在歸還之後進行；
匯出讀取期間到來的換檔操作先等匯出讀完，再申請柵欄，其他讀取不會排在它後面。

## 標識與關聯完整性 {#identity-and-relational-integrity}

`node` 與 `ping_task` 的 id 來自 `romi_id` 配置表，在 writer 交易內透過
`UPDATE ... RETURNING` 原子配置。配置器只前進：`resync_ids` 用 `GREATEST` 把 `next`
抬到現存最大 id 加一，絕不調低，所以刪除末尾 id 後重新啟動也不會再次發放它。
還原時另把目前資料庫的計數器作為下界寫入 staging 資料庫——備份不含 `romi_id`，
備份之後建立的節點 id 只存在於這份計數器裡。刪除交易同時清除該物件的歷史，
因此新物件既拿不到舊 id，也繼承不到舊歷史。

刪除節點要從歷史資料表的主鍵索引裡移除它的全部鍵，這會把索引載入記憶體。所需記憶體按與維護壓縮相同的方式估算（見[維護](#maintenance)）：
超過 `--db-memory` 時先暫時提高 `memory_limit` 再刪除，刪除後恢復為設定值。載入的索引留在記憶體中，設定值有時降不回去；
這時 Hub 關閉並重新開啟資料庫檔案，把上限和這部分記憶體一併還回，期間讀取短暫等待，排隊的寫入照常執行。估算超過主機記憶體預算時拒絕刪除，節點及其歷史保持原樣。

DuckDB 的外鍵不支援級聯刪除，且其檢查看不到同一交易中先執行的子列刪除。
romi 因此在應用程式交易內明確維護關聯：刪除節點時清空該節點的 traffic、metric、metric_hour、
ping_node、ping_record 和 ping_hour 記錄，保留探測任務本身；刪除探測任務時清空其指派及歷史。
還原時 `verify_relationships` 會在切換前拒絕任何孤兒。

## 備份格式與限制 {#backup-format-and-limits}

備份是一個 gzip tar，包含：

- 每張持久資料表一個 Parquet 成員；
- 一個 `manifest.json`，記錄格式與類型（`romi-duckdb-backup`）、應用程式 schema 版本、寫入引擎、建立時間，以及每張資料表的列數、位元組數和 SHA-256。

`session` 資料表**不在備份中**。它是執行時安全狀態，不是業務資料：還原後的資料庫
始終從目前 schema 建立一張空的 `session` 資料表，因此還原不會復活管理員已經登出的登入。

匯出不設大小上限；超過 256 MiB 的備份在報告中標記為 `restorable: false`，同一版本無法還原它，應縮短保留期或先維護。
讀取備份時同時執行四個明確上限：壓縮檔 ≤ 256 MiB、成員數 ≤ 10（9 張持久資料表加
manifest）、單一成員展開 ≤ 256 MiB、全部成員展開總量 ≤ 1 GiB。解壓縮採用固定 64 KiB
緩衝串流寫入磁碟，不會把大成員整體讀進記憶體；manifest 是唯一允許常駐記憶體的成員，
且有獨立上限。驗證/路徑檢查/重複成員/摘要檢查在任何 staging 資料庫建立之前完成。
如果平台能提供可用空間資訊，建置 staging 資料庫前還會做一次諮詢性磁碟空間檢查（要求至少為展開大小的兩倍再加 16 MiB）；
它不構成預留，最終仍以真實寫入錯誤為準。

## 還原順序與回滾 {#restore-order-and-rollback}

還原後的帳號和密碼以備份為準，所以接收上傳前先驗證目前密碼，換取還原票據（見[安全邊界](security-baseline.md)）；
沒有有效票據的分片在寫入前被拒絕，不能開始、截斷、續寫或完成一次上傳。
票據閒置 15 分鐘後失效；沒有有效票據的上傳檔案由每小時的例行工作刪除，Hub 啟動時也會清理上次留下的。

還原按以下順序執行，把可能失敗的工作放在舊資料庫被永久丟棄之前。staging 資料庫先以
不帶 `metric`、`metric_hour`、`ping_record`、`ping_hour` primary key 的形式建表並批次載入，再透過
`ALTER TABLE ... ADD PRIMARY KEY` 建置 ART 索引；這避免 DuckDB 在逐列寫入時維護
大索引而超出正常服務的 memory limit。還原會根據封存檔列數暫時提高 staging 的
DuckDB memory limit，並在主機記憶體預算不足時回傳明確錯誤，而不是讓行程被 OOM kill。預算是可用記憶體的 3/4 減去 `--db-memory`（線上執行個體在還原期間繼續佔用它），且不低於 `--db-memory`；可用記憶體取實體記憶體、`/proc/meminfo` 的 `MemTotal` 與行程所在各層 cgroup 記憶體上限中最小的一個：

1. 驗證封存檔（成員、路徑、數量、展開大小、類型、摘要）。
2. 在 scratch 檔案中建置完整的新資料庫，逐表匯入並驗證列數、欄位名稱和類型。
3. 在同一 staging 資料庫中執行還原轉換：建置延遲的主鍵（重複列即失敗）、清空 session 資料表、清除已下線功能的設定、驗證關聯，再按現存最大 id 與目前資料庫計數器抬高 id 配置器。
4. CHECKPOINT 並關閉 staging 資料庫。
5. 對目前資料庫執行 `CHECKPOINT`，把 WAL 折入主檔案；失敗則中止還原，原資料庫不變。
6. 在取代柵欄內啟用：關閉舊資料庫所有連線，原檔案連同 `<db>.wal` 改名為 `.replaced`（`.replaced.wal`），staging 改名到正式路徑。
7. 重新開啟全部讀寫連線後回傳成功。啟用成功後還原不再需要任何資料庫變更。

原檔案只在新檔案成功開啟後才刪除；改名發布失敗或新檔案開啟失敗都會把原檔案及其 WAL
改名回來並重新開啟，回滾只刪除新檔案留下的 WAL。因此失敗的還原仍然留在原資料庫上。記憶體資料庫則在一個交易裡取代所有持久資料表，
且所有可失敗步驟在 `COMMIT` 之前完成。

## 維護 {#maintenance}

`POST /api/db/maintenance` 與 `Db::maintenance()`：

1. 先把過期的分鐘明細彙總進小時資料表，再刪除過期分鐘明細與超過 365 天的小時資料（不觸碰累計流量）。
2. 執行 `CHECKPOINT`，把 WAL 折入主檔案。
3. 讀取 `pragma_database_size()` 的可重複使用空間。
4. 僅當可重複使用空間不少於 4 MiB 時，複製到新檔案並切換（Replace 語意）。複製會在新檔案裡重建歷史資料表的主鍵索引，
   所需記憶體按 128 MiB 加每列 80 位元組估算（100 節點、30 天約 1.3 千萬列時約 1.1 GiB）。估算超過 `--db-memory` 時，
   複製期間整個引擎的 `memory_limit` 暫時提高到估算值，切換後恢復為設定值；Hub 行程的 RSS 在這段時間相應升高。
   估算超過可用記憶體的 3/4（取法同還原預算，且超過 `--db-memory`）時不複製，回傳錯誤說明所需與可用記憶體，已完成的清理和 CHECKPOINT 保留，資料庫照常使用。
5. 回報清理的列數 `pruned`、實測 `freed`（磁碟位元組差）、`reusable`、`compacted` 和檔案大小。

## 歷史查詢

歷史查詢（`Db::metrics` / `Db::ping_records`）在同一節點 id 上篩選後按時間分桶。
按 DuckDB 預設參數（`index_scan_percentage = 0.001`、`index_scan_max_count = 2048`），符合的列數超過
2048 與資料表列數 0.1% 中的較大者時不走 ART 索引，而是循序掃描並靠 ts zone map 剪裁時間範圍。
測量方法見[容量基準](bench.md)。

## 監控與關閉

`GET /api/db` 的 `queue` 欄位公開 writer 佇列診斷：

- `queued_ops_current` / `queue_capacity` / `batch_capacity`
- `accepted_ops_total` / `committed_ops_total` / `completed_ops_total` / `refused_ops_total` / `failed_ops_total` / `submit_failed_ops_total`
- `transactions_total` / `batch_transactions_total` / `batch_ops_total`
- `max_batch_size` / `average_batch_size`
- `queue_wait_us_*` 與 `transaction_us_*`

`committed_ops_total` 按操作計數，不按交易計數；一個包含 N 筆遙測的 group commit
同時貢獻 N 個 committed operation 和 1 個 batch transaction。被 generation 失效拒絕或
執行失敗的任務不會計入已提交。

`Db::close()` 先停止接受新工作，然後確定性地等待 writer 排空已接受任務並完成最終
CHECKPOINT；隨後等待所有進行中的 reader，關閉 prototype/reader/writer 連線，最後釋放
`<db>.lock`。關閉回傳成功後，不再有作用中的儲存控制代碼使用該檔案，同一路徑可以立即重新開啟。
如果 writer 無法結束，關閉會等待而不是回傳一個「成功但仍有未完成寫入」的結果；
強制終止由行程 supervisor 負責。

最後一個 `Db` 控制代碼被直接 drop（沒有明確 close）時也執行同一段排空/關閉順序，因此
implicit drop 不會比優雅關閉更早釋放檔案鎖。
