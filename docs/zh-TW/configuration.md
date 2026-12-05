# 配置參考

本頁列出全部可設定項目：安裝程式選項、啟動參數、環境變數、後台設定與固定上限，是各項預設值與範圍的唯一出處。操作步驟見[部署與升級](deployment.md)，連接埠、日誌等常見調整見[部署 · 常見調整](deployment.md#common-adjustments)。

## 設定放在哪裡

| 位置 | 內容 | 如何修改 |
| --- | --- | --- |
| Hub 安裝程式 | 存取位址、監聽連接埠 | 重新執行安裝程式 |
| `/etc/romi/hub.env` | `ROMI_SITE` | 由安裝程式重寫，不要手動編輯 |
| `/etc/romi/agent.env` | Agent 的位址、權杖、間隔、介面 | 重新執行 Agent 安裝程式 |
| 後台「设置」「通知」「安全」 | 公開頁、歷史保留、提醒、帳號 | 在面板儲存，立即生效 |
| 後台「节点」「监测」 | 每個節點和探測任務的參數 | 在面板儲存，立即生效 |

每次安裝都會按本次參數重寫 `hub.env` 與服務檔案，手動修改不會保留。

## Hub

### 安裝程式 `deploy/hub/install.sh`

| 選項 | 預設 | 說明 |
| --- | --- | --- |
| `--site URL` | 必填 | 使用者存取面板的位址：`https://` 加網域，可帶連接埠；不能是 IP、localhost，不能帶路徑 |
| `--port PORT` | `28080` | 迴環監聽連接埠；升級時需重複填寫，並同步反向代理 |
| `--no-start` | 關 | 安裝並切換版本，不啟動服務；已在執行的 Hub 會先被停止 |
| `--root-prefix DIR` | 無 | 測試用：安裝到指定目錄，寫入服務檔但不建立帳號、不啟動服務 |
| `--require-systemd` | 關 | 找不到 `systemctl` 時失敗，包括 `--root-prefix` 模式 |

### 啟動參數 `romi-hub`

原生安裝由服務檔案傳入這些參數，通常不需要自己填寫。

| 參數 | 預設 | 說明 |
| --- | --- | --- |
| `--listen ADDR` | `127.0.0.1:28080` | 監聽位址；監聽非迴環位址時啟動日誌給出警告 |
| `--db PATH` | `romi.db`（安裝後為 `/var/lib/romi/romi.duckdb`） | 資料庫檔案 |
| `--site URL` | 取 `ROMI_SITE` | 對外位址，用於產生安裝指令和驗證請求來源 |
| `--db-memory SIZE` | `512MB` | DuckDB 引擎的記憶體預算，不是行程記憶體上限 |
| `--db-threads N` | 核心數與 8 的較小值 | DuckDB 工作執行緒，1–64 |
| `--db-temp DIR` | `<db>.tmp`（安裝後為 `/var/lib/romi/tmp`） | DuckDB 暫存目錄，上限 2GB |
| `--distribution-dir DIR` | 無 | 提供 Agent 安裝腳本與二進位檔；未設定時 `/install.sh` 回傳 503 |
| `--bootstrap-password-file PATH` | 無 | 把首次產生的管理員密碼寫入該檔案（0600），而不是列印到終端機 |
| `--version` | | 列印版本後結束，不開啟資料庫 |

### 環境變數

| 變數 | 預設 | 說明 |
| --- | --- | --- |
| `ROMI_SITE` | 無 | 與 `--site` 相同，參數優先 |
| `ROMI_LOG` | `romi_hub=info,tower_http=warn` | 日誌篩選規則，格式為 `模組=級別`，以逗號分隔 |

## Agent

### 安裝程式 `/install.sh`

從你的 Hub 下載，面板會給出完整指令。

| 選項 | 預設 | 說明 |
| --- | --- | --- |
| `--server URL` | 必填 | Hub 的 HTTPS 位址；`http://` 只接受迴環位址 |
| `--token-stdin` | 關 | 從標準輸入讀取節點權杖；不加時在終端機互動輸入 |
| `--register-key KEY` | 無 | 用批次註冊視窗的短期 key 換取權杖 |
| `--interval SECONDS` | `5` | 回報間隔，見[回報間隔](#report-interval) |
| `--iface LIST` | 自動識別 | 統計流量的介面，以逗號分隔；`-名稱` 表示從預設集合排除 |
| `--init SYSTEM` | `auto` | `auto`、`systemd` 或 `openrc` |
| `--libc LIBC` | `auto` | `auto`、`gnu` 或 `musl`；自動模式只在 glibc 2.36+ 上選 GNU 建置 |
| `--no-start` | 關 | 安裝並切換版本，不啟動也不重新啟動服務；已在執行的 Agent 繼續使用舊版本 |
| `--root-prefix DIR` | 無 | 測試用：安裝到指定目錄，寫入服務檔但不建立帳號、不啟動服務 |
| `--require-systemd` | 關 | 找不到 `systemctl` 時失敗 |

### 啟動參數與環境變數 `romi-agent`

原生安裝從 `/etc/romi/agent.env` 讀取，Docker 從 compose 目錄的 `agent.env` 讀取。

| 參數 | 環境變數 | 預設 | 說明 |
| --- | --- | --- | --- |
| `--server URL` | `ROMI_SERVER` | 必填 | Hub 位址 |
| `--token TOKEN` | `ROMI_TOKEN` | 必填 | 節點權杖 |
| `--interval SECS` | `ROMI_INTERVAL` | `5` | 回報間隔，見[回報間隔](#report-interval) |
| `--iface LIST` | `ROMI_IFACE` | 自動識別 | 流量介面，寫法同安裝程式 |
| `--insecure` | | 關 | 允許到遠端 Hub 的明文 `ws://`，權杖明文傳輸；沒有關閉憑證驗證的選項 |
| | `ROMI_HOST_ROOT` | 無 | 主機根目錄的掛載點，必須是絕對路徑；Docker 的 `compose.yml` 設為 `/host` |
| `--version` | | | 列印版本後結束 |

### 流量介面 {#traffic-interfaces}

Agent 預設自動選擇介面，並避免重複統計橋接、bond、隧道等虛擬介面。結果不符合預期時，在安裝指令後附加 `--iface`：

| 寫法 | 效果 |
| --- | --- |
| `--iface 'eth1'` | 只統計 `eth1` |
| `--iface 'eth0,eth1'` | 只統計這兩個介面 |
| `--iface '-eth1'` | 在預設集合中排除 `eth1` |
| `--iface ''` | 恢復自動辨識 |

設定保存在 `agent.env` 的 `ROMI_IFACE`，以後升級不帶 `--iface` 時自動保留。Docker 部署在 `agent.env` 中加一行 `ROMI_IFACE=eth1`。

### 回報間隔 {#report-interval}

回報間隔是 3–60 秒的整數，預設 5 秒。安裝時用 `--interval` 指定，Docker 部署修改 `agent.env` 的 `ROMI_INTERVAL` 後重建容器。

重新執行安裝程式而不帶 `--interval` 時，間隔恢復為預設值；已安裝節點 `agent.env` 中寫明的 `ROMI_INTERVAL`（包括以前的預設值 3）在重新執行安裝程式之前一直生效。頁面每 2 秒重新整理一次，間隔越長，即時數值更新越慢，歷史曲線不受影響。

## 後台設定

### 站點與資料

| 設定 | 預設 | 範圍 |
| --- | --- | --- |
| 公開狀態頁 | 關閉 | 開 / 關 |
| 公開頁預設檢視 | 卡片 | 卡片 / 清單 |
| 上線寬限 | 5 分鐘 | 1–60 分鐘 |
| 分鐘歷史保留 | 30 天 | 1–3650 天；小時歷史固定 365 天 |
| 週期維護 | 關閉 | 關閉 / 7 / 30 / 90 / 180 天 |
| 國家/地區資料庫位址 | 空 | HTTPS 直連連結，不帶憑據；檔案 ≤ 32 MiB |

### 通知

| 設定 | 預設 | 範圍 |
| --- | --- | --- |
| 離線提醒等待 | 3 分鐘 | 1–30 分鐘 |
| 流量閾值 | 80% | 0–100，0 為關閉；達到閾值和 100% 各提醒一次 |
| 到期提前天數 | 7 天 | 0–365，0 為關閉 |
| 後台登入提醒 | 開啟 | 開 / 關 |

觸發條件見[警示規則](../domain.md#告警)。

### 通知管道與範本 {#notification-channels-and-templates}

| 管道 | 填寫項目 | 預設範本 |
| --- | --- | --- |
| Telegram | Bot 權杖、Chat ID、訊息範本 | <code v-pre>{{title}}</code> 換行 <code v-pre>{{message}}</code> |
| Webhook | 位址、請求標頭、JSON 本文範本 | <code v-pre>{"event":"{{event}}","node":"{{node}}","title":"{{title}}","message":"{{message}}"}</code> |

Webhook 以 `POST` 傳送，`Content-Type` 為 `application/json`。請求標頭每行一條，寫作 `Name: value`。本文範本必須在取代後仍是合法 JSON，變數值會自動跳脫。

| 變數 | 內容 |
| --- | --- |
| <code v-pre>{{event}}</code> | 事件類型：`offline`、`online`、`traffic`、`expiry`、`renew`、`login`、`test` |
| <code v-pre>{{node}}</code> | 相關節點名稱 |
| <code v-pre>{{title}}</code> | 標題 |
| <code v-pre>{{message}}</code> | 本文，可能有多行 |
| <code v-pre>{{site}}</code> | 站點名稱；未設定時為 `romi` |
| <code v-pre>{{time}}</code> | 事件時間（Hub 本機時間） |

已儲存的權杖和位址不回顯；留空表示保留，範本留空儲存則恢復預設。

### 帳號

| 設定 | 預設 | 規則 |
| --- | --- | --- |
| 帳號 | `admin` | 1–64 位字母、數字、`.`、`_`、`-` |
| 密碼 | 首次隨機產生 | 至少 12 位元組；修改需要目前密碼 |
| 登入工作階段 | | 有效期 14 天，可在「安全」頁逐個撤銷 |

### 節點與監測

| 設定 | 預設 | 範圍 |
| --- | --- | --- |
| 公開狀態頁 | 公開 | 公開 / 私有 |
| 顯示優先順序 | 0 | 0–999999，越大越靠前 |
| 可用頻寬 | 0（未設定） | 0–1000000 Mbps |
| 流量重設日 | | 1–31，短月落到月底 |
| 用量模式 | 雙向合計 | 雙向合計 / 上傳 / 下載 / 較大值 |
| 付款週期 | | 月、季、半年、一年、兩年、三年、一次性 |
| TCP 探測間隔 | | 5–3600 秒 |

### 國家/地區資料庫 {#country-region-database}

在「设置」頁儲存 Country 類型 MMDB 檔案的 HTTPS 直連連結並更新，可取消或重試；下載上限 32 MiB、總逾時 120 秒，格式完整驗證後以原子方式替換，失敗保留舊庫。查詢完全在本機進行。這個檔案不在備份中，還原後重新下載即可。

## 固定上限

這些數值編入程式，不能設定。完整清單見[執行架構](../architecture.md)。

| 項目 | 上限 |
| --- | --- |
| 批次註冊視窗 | 1 小時，最多 100 個節點 |
| 每節點探測任務 | 64 個 |
| 匿名即時連線 | 64 個，每個來源 4 個 |
| 管理即時連線 | 32 個 |
| 歷史查詢視窗 | 匿名 7 天，管理 1 年 |
| 可還原的備份 | 壓縮後 ≤ 256 MiB |
| 登入失敗鎖定 | 同一來源失敗 5 次後鎖定 15 分鐘 |

## 連接埠與路徑

| 項目 | 值 |
| --- | --- |
| Hub 監聽 | `127.0.0.1:28080` |
| 管理後台 | `/admin/` |
| 公開狀態頁 | `/` |
| 健康檢查 | `GET /healthz` |
| 程式 | `/opt/romi/hub/`、`/opt/romi/agent/` |
| 資料 | `/var/lib/romi/` |
| 設定 | `/etc/romi/` |

完整目錄結構見[部署 · 檔案系統配置](deployment.md#filesystem-layout)。
