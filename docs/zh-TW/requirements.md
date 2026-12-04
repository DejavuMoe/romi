# 功能範圍

romi 由一個 Hub 和多個 Linux Agent 組成。Hub 內嵌管理後台、公開狀態頁與 DuckDB，不依賴外部資料庫；Agent 在被監測主機上採集指標並執行 TCP 探測。

## 監測與歷史

- CPU、負載、RAM、ZRAM、Swap、磁碟、網路、行程數、連線數與系統執行時長。
- 分鐘明細與小時歷史，缺少樣本的區間留空，累計流量不隨歷史清理而減少。
- 從指定節點探測 TCP 目標，記錄延遲與遺失率。探測不包含 HTTP 狀態碼和頁面內容檢查。

## 節點與通知

- 節點搜尋、上線狀態篩選、顯示優先順序、帳單與到期日、流量額度和可用頻寬。
- 單節點安裝、批次註冊視窗、權杖換發；從自己的 Hub 安裝精確版本的 Agent。
- Telegram 與 Webhook，支援離線、恢復、流量、到期和後台登入提醒。
- 公開頁預設關閉，開放後可按節點控制可見性；匿名回應隱藏管理位址與憑據。

狀態頁支援卡片和清單、明暗主題，適配桌面與行動裝置；狀態頁與管理後台的介面文案支援中英文。操作說明見[日常使用](guide.md)，具體欄位規則見[節點、流量與警示](domain.md)。

## 平台與限制

支援 Linux x86_64 / ARM64。Hub 只提供 GNU 建置，需要 glibc 2.36 或更高與 systemd；Agent 提供 GNU 與靜態 musl 建置，支援 systemd / OpenRC，另有 Docker 映像。Hub 的 HTTPS 由反向代理提供，Agent 驗證公開 CA 憑證。安裝需求見[部署](deployment.md)。

不提供遠端終端機、任意指令執行、檔案管理、自動更新、多租戶、分散式儲存或 Hub Docker。只提供內建主題，不載入第三方主題。

## 開發驗收索引

以下編號用於關聯實作與測試，不代表目前分支已經通過驗收。歷史檢查記錄見[驗證記錄](../readiness.md)。

| ID | 檢查範圍 | 實作參考 |
| --- | --- | --- |
| R-01 | Linux 指標；上報間隔為 3–60 秒整數，預設 5 秒 | `agent/src/collect.rs`、`agent/src/main.rs` |
| R-02 | 分鐘/小時歷史、缺樣、累計量 | [儲存](storage.md) |
| R-03 | TCP host:port、節點指派、5–3600 秒探測間隔、延遲與遺失率 | `server/src/api/probes.rs`、Agent 測試 |
| R-04 | 總流量與本期流量、四種用量模式、重新啟動後的累計 | [領域規則](domain.md)、`shared/format.ts` |
| R-05 | 通知管道、離線/恢復、流量、到期與續期、後台登入 | `server/src/notify.rs` |
| R-06 | 節點管理、帳單、頻寬、協定、安裝、註冊視窗與權杖 | `admin/src/components/sections/` |
| R-07 | 公開頁與節點預設值、匿名欄位篩選 | API 驗證測試、公開頁 E2E |
| R-08 | HTTPS Hub 分發精確版本 Agent | `server/src/distribution.rs`、`deploy/` |
| R-09 | CPU/ABI、初始化系統、Docker 主機指標 | 平台矩陣與安裝演練 |
| R-10 | 有界備份/還原、失敗保留原資料庫、不還原舊工作階段 | `server/src/db/backup.rs` |
| R-11 | 請求、連線、任務、佇列與封存上限 | [架構](architecture.md)、[效能測試](bench.md) |
| R-12 | 明暗主題、320px 起適配、鍵盤與觸控操作 | [介面能力](ui/capabilities.md)、瀏覽器檢查 |
