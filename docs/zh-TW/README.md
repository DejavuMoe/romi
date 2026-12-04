# 文件

第一次使用從[快速開始](quick-start.md)安裝 Hub 和 Agent，之後按[日常使用](guide.md)設定公開頁、監測與通知。

## 使用與維運

| 文件 | 內容 |
| --- | --- |
| [快速開始](quick-start.md) | 安裝 Hub、登入、接入第一台主機 |
| [日常使用](guide.md) | 查看節點、流量與歷史，設定監測和通知，開放狀態頁 |
| [部署與升級](deployment.md) | HTTPS 代理、系統服務、Agent Docker、升級與疑難排解 |
| [進階配置](advanced.md) | 連接埠、日誌、流量介面、上報間隔、CDN 與大量節點 |
| [配置參考](configuration.md) | 安裝程式選項、啟動參數、環境變數、後台設定與固定上限 |
| [功能範圍](requirements.md) | 支援的指標、平台與功能限制 |
| [節點、流量與警示](domain.md) | 上線狀態、計費週期、累計量與提醒規則 |
| [儲存、備份與還原](storage.md) | 歷史保留、資料庫參數、備份限制和還原流程 |
| [安全](security-baseline.md) | 身分驗證、匿名存取、憑據與傳輸 |

## 開發與維護

| 文件 | 內容 |
| --- | --- |
| [開發指南](engineering.md) | 本機環境、開發伺服器與貢獻約定 |
| [測試](testing.md) | 按改動範圍選擇檢查，執行瀏覽器與整合測試 |
| [程式碼導覽](codebase-guide.md) | 模組、業務流程、介面與資料庫資料表 |
| [執行架構](architecture.md) | 請求、連線、佇列與並行限制 |
| [介面能力](ui/capabilities.md) · [介面約束](product/constraints.md) · [介面實作](ui/implementation.md) | 頁面行為、互動規則與原始碼位置 |
| [效能測試](bench.md) | 負載產生、容量測量與對照實驗 |
| [發行流程](release.md) · [本機快照](local-release.md) | 建置、驗證與打包 |
| [驗證記錄](../readiness.md) | 特定版本執行過的檢查與未涵蓋範圍 |
| [授權與標誌](legal.md) | MIT、第三方元件與 romi 標誌 |

本目錄是繁體中文版本。簡體中文（原文）、English 和日本語版本在 [`../`](../README.md)、[`../en/`](../en/README.md) 和 [`../ja/`](../ja/README.md)，頁面一一對應；版本記錄只有簡體中文。

本目錄也是 VitePress 站點的內容來源。在儲存庫根目錄執行 `pnpm docs:dev`，開啟 `http://127.0.0.1:4312/`；修改後執行 `make check-docs`。
