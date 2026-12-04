# 程式碼導覽

本文介紹 Hub、Agent、前端和資料庫之間的資料流，並列出主要原始碼入口。安裝與日常操作見[快速開始](quick-start.md)和[日常使用](guide.md)；並行上限、儲存實作與欄位含義分別見[架構](architecture.md)、[儲存](storage.md)和[領域規則](domain.md)。

## 1. 系統邊界與執行型態

romi 採用一個 Rust Hub 管理多個 Linux Agent。Hub 內嵌管理後台、公開狀態頁和 DuckDB；Agent 讀取本機事實與指標，並執行 Hub 指派的 TCP 連線探測。非目標見[需求](requirements.md)。預設監聽 `127.0.0.1:28080`，對外存取由 HTTPS 反向代理接入。

Agent 透過 WebSocket 回報；Hub 將即時狀態保存在記憶體，持久資料交給 DuckDB 寫入執行緒。瀏覽器訂閱即時快照，歷史與設定透過 HTTP 查詢。通知模組讀取節點狀態並傳送到 Telegram 或 Webhook。

| 程式碼位置 | 主要職責 |
| --- | --- |
| `agent/src/collect.rs`、`agent/src/main.rs` | Linux 採集、WebSocket 回報、重新連線與 TCP 探測 |
| `server/src/main.rs`、`agent_ws.rs` | 啟動、路由、Agent 身分、回報順序與即時狀態 |
| `server/src/api/`、`auth.rs` | HTTP 權限、節點與設定、登入和工作階段 |
| `server/src/frontend.rs` | 內嵌頁面、靜態資源快取與安全回應標頭 |
| `server/src/db/` | DuckDB schema、單一 writer、歷史查詢、備份還原與維護 |
| `server/src/notify.rs`、`geo.rs`、`distribution.rs` | 通知、本機國家資料庫、已驗證的 Agent 分發 |
| `server/src/clock.rs` | 系統時鐘、公曆日期運算、Hub 本機時區（經 libc 讀取 `TZ` 與 `/etc/localtime`） |
| `admin/`、`web/`、`shared/`、`styles/` | 後台、公開頁、共用的用戶端契約、文案翻譯與樣式 |

Hub 的 `App` 持有資料庫、連線中的 Agent、依公開/管理受眾分開的快照、查詢准入、通知佇列與 GeoLite 狀態。`agents` 和瀏覽器快照是行程內狀態；節點設定、歷史、累計流量與設定值在 DuckDB 中。Hub 重新啟動後 Agent 會重新連線並重新提供即時資料，已提交的累計量不依賴記憶體快照。

## 2. 前端與瀏覽器資料流

| 入口 | 職責 | 原始碼 |
| --- | --- | --- |
| `/`、`/node/{id}` | 公開狀態與節點歷史；登入後可檢視私有節點 | `web/src/App.tsx`、`web/src/components/` |
| `/admin/`、`/admin/node/{id}` | 帳號登入、節點管理與同一套詳情元件 | `admin/src/App.tsx`、`Navigation.tsx` |
| `/admin/nodes`、`ping`、`notify`、`data`、`security`、`settings` | 節點、探測、通知、資料、帳號與站點設定 | `admin/src/components/sections/` |

頁面操作見[日常使用](guide.md)，介面與錯誤狀態見[介面能力](ui/capabilities.md)，版面和元件對應見[介面實作](ui/implementation.md)。

### 瀏覽器資料與失敗處理

頁面載入時並行請求 `/api/me`（身分與站點設定）和 `/api/nodes`（初始節點清單），並連線 `/api/ws`。Hub 定時推送依受眾產生的節點快照：頁面以 `?delta=1` 連線，第一次推送是完整清單，之後只含有變化的欄位；不帶該參數的連線每次都收到完整清單。頁面隱藏 30 秒後中斷連線，重新顯示時再連；WebSocket 失敗時頁面每 5 秒輪詢，並嘗試重新連線。工作階段被撤銷或公開頁被關閉後，伺服器端停止原連線，用戶端重新讀取身分或轉到登入頁。詳情歷史依目前分頁呼叫 `/api/nodes/{id}/metrics?hours=&points=&series=`；切換視窗會取消舊請求，避免舊資料覆蓋新視窗。圖表縮放儲存開始與結束時間，重新整理時維持這段時間；未縮放時視窗隨目前時間移動。共用的 `shared/http.ts` 保留 HTTP 狀態碼，且對 `204 No Content` 不嘗試解析 JSON。

匿名與管理檢視包含的欄位見[安全邊界](security-baseline.md)。權限由 Hub 的工作階段與節點可見性檢查決定，隱藏介面按鈕不能取代它。

## 3. 業務流程與資料流

### 3.1 首次啟動、驗證與節點接入

1. Hub 開啟/初始化資料庫並在首次啟動時產生本機管理員密碼；開發執行時列印一次，服務安裝則寫入權限為 `0600` 的檔案（見[部署](deployment.md#first-admin-credential)）。管理員密碼以 Argon2 摘要儲存於 `setting`。
2. 登入同時核對帳號與密碼，這是唯一的登入方式；工作階段與限流規則見[安全邊界](security-baseline.md)。
3. 新增節點時 Hub 以不可分割的方式建立 `node` 與 `traffic` 列，依配置器取得 ID，回傳只顯示一次的長期權杖；安裝指令不把長期權杖放進 shell 命令列，安裝程式在節點本機讀取它。註冊視窗是另一個入口，短期 key 換取各自的長期權杖。
4. Hub 僅在啟動時載入通過版本、大小、SHA-256、ELF 架構及路徑檢查的本機 Agent 分發，分發路由見[部署](deployment.md#distribution-state-and-config)。安裝程式下載中繼資料和執行檔後再次核對雜湊，可安裝 systemd 或 OpenRC 服務。
5. Agent 使用 `Authorization: Bearer` 建立 `/api/agent/ws`。Hub 再查詢摘要並啟用唯一的節點工作階段；連線時即視為上線。輪替權杖、刪除節點或還原資料庫會讓舊工作階段退役，並等待進行中的回報完成，避免舊連線繼續寫入。

### 3.2 採集、累計與歷史

Agent 的 `hello` 回報主機名稱、OS/核心/架構、CPU、容量、版本及本機雙協定堆疊位址。Hub 將這些變化較慢的事實寫到 `node`。回報包含 CPU/負載、RAM、ZRAM、一般 Swap、磁碟、網路速率與絕對計數、連線數、行程數和系統 uptime。Agent 從 Linux `/proc`、`/sys` 與掛載資訊讀取，不保存計費累計量；`--iface` 可選擇指定或排除網卡。

Hub 驗證回報欄位後，依單一節點的工作階段鎖序列處理：在 `traffic` 中比較同一計數 epoch 的絕對 `rx/tx`，把非負增量計入終身、本期和當天計數；首次回報、重新啟動、介面集合變化或計數倒退只重建基線。沒有有效計數時不會寫入偽造的零基線。計費週期與用量模式見[領域規則](domain.md)。

每份有效回報會更新即時記憶體快照、`node.last_seen` 與連續上線起點。跨過分鐘邊界時，Hub 從該工作階段累積的回報產生分鐘列：CPU/記憶體等使用取樣平均值，網路速率由 Hub 的累計量變化計算；每個節點每分鐘最多一列，即時頁仍顯示最新一份回報。查詢歷史時合併 `metric` 與 `metric_hour`，依回傳的桶寬做加權平均；沒有樣本的時間段保留空白。保留期與彙總見[儲存](storage.md)，歷史准入與視窗見[架構](architecture.md)。

### 3.3 TCP 監測與通知

管理員儲存探測目標、間隔與節點指派。面板在提交前就地驗證間隔，Hub 同樣拒絕越界值。Hub 驗證 `host:port`（IPv6 使用 `[位址]:port`）和每節點任務上限，在一個交易內取代任務指派，並立刻向線上 Agent 推送。Agent 保留未變化任務的計時器，先解析 DNS 再嘗試最多 3 個位址；TCP 交握延遲以毫秒記錄。連線失敗寫入 `-1` 作為封包遺失，DNS 解析逾時則沒有樣本。Hub 只接受該節點仍被指派任務的結果，寫入 `ping_record`；歷史桶以整數延遲分布計算中位數、範圍和封包遺失率，不能將失敗當作 0 ms。

通知掃描讀取連線狀態及本期流量，警示規則見[領域規則](domain.md#alerts)。佇列已滿或嘗試次數用盡時會記錄警告並放棄，因此介面上的「已排队」不能等同於外部已送達；後台的「发送测试」直接嘗試目標渠道並回報其錯誤。

### 3.4 國家資料庫、備份與維護

GeoLite Country 下載由管理員指定 HTTPS 直接連結，成功後以不可分割的方式取代資料庫同目錄的 `GeoLite2-Country.mmdb`，並依連線來源 IP 更新國家代碼；限制見[部署](deployment.md#country-region-database)。進度可查詢，下載可取消，失敗時保留舊資料庫。

還原上傳以 4 MiB 分片依序傳送；取消或離開資料頁會在分片邊界停止，最後一個分片送出後不可取消，因此「已取消」只在 Hub 未收到最後分片時出現。還原成功後會清除舊工作階段、給目前操作者新的工作階段，並讓 Agent 重新驗證連線。備份內容、還原順序與維護步驟見[儲存](storage.md)，週期維護見[領域規則](domain.md)。

## 4. HTTP / WebSocket 契約索引

| 對象 | 介面 | 作用與權限要點 |
| --- | --- | --- |
| 瀏覽器訪客 / 管理員 | `GET /api/me`、`GET /api/nodes`、`WS /api/ws` | 身分、可見節點和即時快照；公開頁關閉時匿名清單/串流被拒絕，管理工作階段失效時串流中斷 |
| 瀏覽器訪客 / 管理員 | `GET /api/nodes/{id}/metrics` | 逐節點歷史；匿名只能讀取公開節點，視窗與並行受限 |
| 登入 | `POST /api/auth/login`、`POST /api/auth/logout` | 帳號密碼登入與登出 |
| 管理員 | `POST /api/nodes`、`PUT/DELETE /api/nodes/{id}`、`PUT /api/nodes/order`、`POST /api/nodes/{id}/token`、`PUT /api/nodes/{id}/traffic` | 節點、排序、權杖與流量校正；新增與換發權杖另需 HTTPS 網域入口 |
| 管理員 | `POST/DELETE /api/register-window`、`GET/POST /api/ping-tasks`、`DELETE /api/ping-tasks/{id}` | 註冊視窗及探測任務 |
| 管理員 | `GET/PUT /api/settings`、`GET /api/sessions`、`DELETE /api/sessions/{id}`、`POST /api/notify/test`、`GET/POST/DELETE /api/geolite` | 設定、工作階段、渠道測試和國家資料庫 |
| 管理員 | `GET /api/db`、`GET /api/db/backup`、`POST /api/db/restore/authorize`、`POST /api/db/restore`、`POST /api/db/maintenance` | 資料統計、備份、還原與維護 |
| Agent / 安裝程式 | `WS /api/agent/ws`、`POST /api/agent/register`、`GET /api/agent/distribution`、`GET /install.sh`、`GET /agent/v{version}/{target}` | 節點權杖、短期註冊 key 和已驗證的本機分發；不帶版本的 `GET /agent/{arch}` 只提示改用帶版本的位址；另有 `GET /healthz` 健康檢查 |

即時連線中，單一來源位址超限回傳 429，匿名或管理總席位用盡回傳 503；瀏覽器關閉時立即歸還席位。其餘上限見[架構](architecture.md)，路由細節和失敗狀態以 `server/src/main.rs`、`server/src/api/` 為準。

## 5. DuckDB 資料庫設計

### 5.1 資料表與關係

正式環境的持久化是由 `--db` 指定的單一 DuckDB 檔案；schema、引擎與備份格式見[儲存](storage.md)。下表涵蓋十張應用資料表和兩張內部中繼資料表。

| 資料表 | 主鍵 / 關鍵欄位 | 作用與關係 |
| --- | --- | --- |
| `setting` | `key`、`value` | 站點、帳號密碼摘要、通知、保留與註冊視窗等鍵值設定；部分值屬於憑據，應保護資料庫檔案 |
| `romi_id` | `name`、`next` | 為 `node`、`ping_task` 配置 ID；每次開啟和還原資料庫時依現存最大 ID 重新同步 |
| `romi_schema` | 固定 `id=1`、`version`、`engine`、`written_by` | 應用 schema 中繼資料和寫入版本 |
| `node` | `id`、唯一 `token_hash`；設定、帳單（含續期錨點 `expiry_anchor`）、硬體事實、位址、`last_seen`、`online_since` | 節點主表；長期權杖只存 SHA-256 摘要，位址和備註只供管理狀態使用 |
| `traffic` | `node_id`；`boot_id`、上次絕對計數、終身/本期/當天雙向累計、週期起點 | 與節點一對一；獨立於歷史保留期 |
| `metric` | `(node_id, ts)`；CPU、RAM/Swap/ZRAM、磁碟、網路速率、連線/行程 | 每個節點每分鐘最多一列；只有四個 Swap 來源欄位可為 `NULL`，表示舊 Agent 或讀取失敗 |
| `metric_hour` | `(node_id, ts)`；`samples`、各指標加權和與有效樣本數 | 過期分鐘資料的小時摘要；大整數和用 `DECIMAL(38,0)` 保證 Parquet 往返精度 |
| `ping_task` | `id`；名稱、目標、間隔 | TCP 探測定義 |
| `ping_node` | `(task_id, node_id)` | 任務與執行節點的多對多指派 |
| `ping_record` | `(node_id, ts, task_id)`；`latency` | 探測樣本，`-1` 為連線失敗 |
| `ping_hour` | `(node_id, ts, task_id, latency)`；`samples` | 每小時依整數延遲計數的分布，可重建中位數、範圍和封包遺失 |
| `session` | `token_hash`、`expires_at` | 登入安全狀態，存在於執行中的資料庫，但不進入備份 |

DuckDB 沒有在這些資料表上宣告外鍵級聯。`Db::create_node` 在同一交易寫入 `node` 與 `traffic`；`Db::save_ping_task` 核對節點及指派、一次取代全部關聯；刪除節點/探測任務時在同一交易明確清除其歷史與關聯。還原在切換前驗證孤立關係。`metric` 與 `ping_record` 的複合主鍵負責去重；設定中的「未傳送欄位」與「明確清空」由 patch 語意區分，例如 `expires_at: null` 才會清除到期日。
ID 配置規則見[儲存](storage.md#identity-and-relational-integrity)，`a_deleted_id_stays_retired_across_a_restart` 與 `a_restore_does_not_reissue_ids_created_after_the_backup` 涵蓋它。

### 5.2 讀寫與檔案生命週期

所有變更經單一 writer 佇列，同類遙測合入一個交易，提交成功才回覆呼叫者；短中繼資料讀取使用獨立連線，歷史/備份使用分析 reader。即時節點清單來自 Agent 的最近發布副本和已提交設定，避免慢查詢堵住頁面。寫入佇列、取代柵欄、檔案鎖、啟動檢查與關閉順序見[儲存](storage.md)。

## 6. 程式碼核對入口與審查重點

| 需要核對的事實 | 原始碼及現有迴歸入口 |
| --- | --- |
| 頁面路徑、狀態與互動 | `web/src/App.tsx`、`web/src/components/`、`admin/src/App.tsx` 與 `Navigation.tsx`（後台外殼與導覽）、`admin/src/components/Admin.tsx`（分區路由）、`admin/src/components/sections/`（各頁面）；`e2e/public.spec.mjs`、`admin.spec.mjs`、`navigation.spec.mjs`、`hardening.spec.mjs`、`visual-contract.spec.mjs`、`approved-v12.spec.mjs` 至 `approved-v15.spec.mjs`、`v15-admin.spec.mjs`、`v15-sections.spec.mjs` |
| Agent 回報與探測 | `agent/src/collect.rs`、`agent/src/main.rs`、`server/src/agent_ws.rs`；各檔案內的 Rust 單元測試 |
| API 權限、節點、驗證 | `server/src/main.rs`、`server/src/api/`（`mod.rs` 管理員擷取器與共用輔助函式，`origin.rs` 來源與 HTTPS 網域入口檢查，`nodes.rs`、`register.rs`、`history.rs`、`live.rs`、`probes.rs`、`settings.rs`、`data.rs`、`site.rs`）、`server/src/auth.rs`、`server/src/frontend.rs`；對應模組測試 |
| 累計、查詢、schema、備份 | `server/src/db/mod.rs`（控制代碼、開啟、寫入佇列、引擎設定）、`writer.rs`（寫入執行緒）、`nodes.rs`、`traffic.rs`、`history.rs`、`ping.rs`、`settings.rs`、`sessions.rs`、`file.rs`、`model.rs`、`schema.rs`、`queries.rs`、`backup.rs`；`server/src/db/tests.rs`、`server/tests/duckdb_engine.rs` |
| 通知、國家資料庫、分發 | `server/src/notify.rs`、`geo.rs`、`distribution.rs`；對應模組測試與 `deploy/agent/install.sh` |
| 日期、月份運算、本機時區 | `server/src/clock.rs`；`server/tests/clock.rs` 以 chrono（僅測試相依）逐日對照，時區部分依 `TZ` 逐一以子行程執行 |

審查時特別區分三個邊界：**線上連線狀態**與**警示離線判定**使用不同寬限；**即時速率**與**計費週期累計**來自不同計算；**API 支援的欄位**不一定有後台操作入口。
