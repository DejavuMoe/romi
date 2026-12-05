# romi

<img src="docs/public/logo.svg" alt="romi 標誌" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · [简体中文](README.zh-CN.md) · **繁體中文** · [日本語](README.ja.md)

自架的 Linux 主機監控。一個 Hub 彙整多台主機的 CPU、負載、RAM/ZRAM/Swap、磁碟、網路、連線與行程，
保存分鐘與小時歷史，執行 TCP 監測，並透過 Telegram 或 Webhook 傳送通知。

- **Hub**：Rust 單一執行檔，內嵌 DuckDB、管理後台與公開狀態頁，不依賴外部資料庫。
- **Agent**：每台主機一個，只採集與探測，不執行遠端指令；從你的 Hub 依精確版本安裝。
- **狀態頁**：預設關閉；匿名訪客看不到 IP、主機名稱、備註與憑據。
- **平台**：Linux x86_64 / ARM64。Hub 需要 glibc 2.36+ 與 systemd，並由 HTTPS 反向代理接入；Agent 支援 systemd、OpenRC（Alpine）或 Docker。

## 介面預覽

![狀態頁總覽](docs/public/screenshots/overview.webp)

| 卡片檢視 | 清單檢視 |
| --- | --- |
| ![節點卡片檢視](docs/public/screenshots/nodes-cards.webp) | ![節點清單檢視](docs/public/screenshots/nodes-list.webp) |

| 節點詳情 | 世界地圖 |
| --- | --- |
| ![節點詳情與歷史圖表](docs/public/screenshots/node-detail.webp) | ![底部世界地圖與節點分布](docs/public/screenshots/world-map.webp) |

## 安裝

在 [Releases](https://github.com/DejavuMoe/romi/releases) 下載對應 CPU 的 Hub 封存檔並驗證，然後執行隨附的安裝程式：

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

驗證、HTTPS 代理、首次登入與接入第一台主機見[快速開始](docs/zh-TW/quick-start.md)。

## 文件

| 主題 | 文件 |
| --- | --- |
| 節點、監測、通知與狀態頁 | [日常使用](docs/zh-TW/guide.md) |
| 代理、服務、Docker、常見調整、升級與解除安裝 | [部署與升級](docs/zh-TW/deployment.md) |
| 全部選項、預設值與上限 | [配置參考](docs/zh-TW/configuration.md) |
| 歷史保留、備份、還原與維護 | [儲存](docs/zh-TW/storage.md) |
| 認證、匿名存取與憑據 | [安全](docs/zh-TW/security-baseline.md) |
| 其他 | [文件索引](docs/zh-TW/README.md) |

[`docs/`](docs/README.md) 中的簡體中文頁面是權威來源，譯文在每次發布時同步。

## 開發與回饋

開發者文件只有簡體中文：[開發指南](docs/engineering.md)與[檢查命令](docs/testing.md)。
問題與建議請提交 [GitHub Issues](https://github.com/DejavuMoe/romi/issues)，安全問題依 [SECURITY.md](SECURITY.md) 私下回報。

## 授權

romi 由 Dejavu Moe 維護，以 [MIT](LICENSE) 授權發布。二進位檔包含的第三方元件及其授權列於
[THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)，摘要見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
