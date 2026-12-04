# romi

<img src="docs/public/logo.svg" alt="romi 標誌" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · [简体中文](README.zh-CN.md) · **繁體中文** · [日本語](README.ja.md)

自架的 Linux 主機監控。一個 Hub 彙整多台主機的 CPU、負載、RAM/ZRAM/Swap、磁碟、網路、連線與行程，
保存分鐘與小時歷史，執行 TCP 監測，並透過 Telegram 或 Webhook 傳送通知。

- **Hub**：Rust 單一執行檔，內嵌 DuckDB、管理後台與公開狀態頁，不依賴外部資料庫。
- **Agent**：每台主機一個，只採集與探測，不執行遠端指令；從你的 Hub 依精確版本安裝。
- **平台**：Linux x86_64 / ARM64。

`docs/` 下的詳細[文件](docs/zh-TW/README.md)提供英文、簡體中文、繁體中文與日文版本，以簡體中文為原文；依版本記錄的驗證紀錄僅有簡體中文。

## 運作方式

```mermaid
flowchart LR
    Browser["瀏覽器<br/>/admin/ 與狀態頁"] -->|HTTPS| Proxy["反向代理<br/>Nginx / Caddy"]
    Proxy -->|"127.0.0.1:28080"| Hub["romi Hub<br/>+ DuckDB"]
    A1["romi Agent<br/>（systemd）"] -->|"WSS，僅對外連線"| Proxy
    A2["romi Agent<br/>（OpenRC / Alpine）"] -->|"WSS，僅對外連線"| Proxy
    A3["romi Agent<br/>（Docker）"] -->|"WSS，僅對外連線"| Proxy
    Hub -->|通知| Notify["Telegram / Webhook"]
```

- Hub 只監聽迴環位址，由反向代理在前端終止 HTTPS。
- 連線由 Agent 主動發起，受監控主機不需要開放任何入站連接埠。
- Agent 只信任公開 CA，Hub 網域需要公開 CA 簽發的憑證（例如 Let's Encrypt）。

## 環境需求

| 元件 | 需求 |
| --- | --- |
| Hub | x86_64 或 ARM64 Linux，使用 **systemd**，**glibc 2.36+**（Debian 12+、Ubuntu 24.04+），建議從 1 GiB 記憶體起步。不支援 Alpine/musl 或 OpenRC。 |
| 網域 | 解析到 Hub 主機的網域，並使用公開 CA 憑證。新增節點需要 HTTPS 網域，IP 或 `localhost` 會被拒絕。 |
| 反向代理 | Nginx、Caddy 等：保留 `Host`，傳遞 `X-Forwarded-Proto` / `X-Forwarded-For`，支援 WebSocket，允許至少 8 MiB 的請求本文。 |
| Agent | 使用 systemd 或 OpenRC 的 Linux x86_64 / ARM64（Debian、Ubuntu、Alpine 等），或 Docker。glibc 較舊的主機會自動安裝靜態 musl 版本。 |
| 工具 | `curl`、`sha256sum`；驗證發行來源需要 [GitHub CLI](https://cli.github.com/)。 |

## 部署

```mermaid
flowchart TD
    S1["1. 下載並驗證 Hub 發行包"] --> S2["2. 執行 Hub 安裝程式"]
    S2 --> S3["3. 設定 HTTPS 反向代理"]
    S3 --> S4["4. 登入 /admin/ 並修改密碼"]
    S4 --> S5{"5. 接入主機"}
    S5 --> M1["單台：添加节点<br/>安裝指令 + 權杖"]
    S5 --> M2["多台：批量注册<br/>一把金鑰，一小時視窗"]
    S5 --> M3["Docker：compose.yml<br/>+ agent.env"]
```

### 1. 下載並驗證 Hub

在 [Releases](https://github.com/DejavuMoe/romi/releases) 選擇版本，把 `vX.Y.Z` 換成實際版本；ARM64 請把
`x86_64-unknown-linux-gnu` 換成 `aarch64-unknown-linux-gnu`：

```sh
gh release download vX.Y.Z --repo DejavuMoe/romi \
  --pattern 'romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz' \
  --pattern 'SHA256SUMS-x86_64-unknown-linux-gnu'
gh attestation verify romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz --repo DejavuMoe/romi
sha256sum --check --ignore-missing SHA256SUMS-x86_64-unknown-linux-gnu
```

### 2. 安裝 Hub

```sh
mkdir romi-hub
tar -xzf romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz -C romi-hub
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

- `--site` 是使用者開啟面板的位址：`https://` 加網域，不帶路徑。
- Hub 監聽 `127.0.0.1:28080`，可用 `--port` 修改。
- 安裝程式會建立 `romi` 服務帳號與 `romi-hub` systemd 服務，等 `/healthz` 回報健康後才結束。

### 3. 設定 HTTPS

把網域代理到 `127.0.0.1:28080`。Nginx：

```nginx
server {
    listen 443 ssl http2;
    server_name hub.example.com;
    ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;
    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:28080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

或使用 Caddy，它預設會申請憑證並設定這些標頭：

```caddyfile
hub.example.com {
    reverse_proxy 127.0.0.1:28080
}
```

不要把 28080 連接埠暴露到公網。CDN 與大量節點的設定見[部署 · 反向代理](docs/zh-TW/deployment.md#reverse-proxy)。

### 4. 登入

開啟 `https://hub.example.com/admin/`，帳號為 `admin`，首次密碼在 Hub 主機上讀取：

```sh
sudo cat /var/lib/romi/bootstrap-password
```

在「安全」（Security）頁修改密碼後，Hub 會刪除這個檔案。

### 5. 接入主機

每台主機任選一種方式。管理後台提供簡體中文與英文介面，下文以簡體中文介面的名稱為準。

| 方式 | 適用情境 | 操作 |
| --- | --- | --- |
| **添加节点** | 逐台接入 | 「节点 → 添加节点」，在主機上執行彈出的指令，依提示貼上權杖。權杖只顯示一次。 |
| **批量注册** | 一次接入多台 | 「节点 → 批量注册」開啟一小時視窗，所有主機執行同一條指令，各自換取獨立權杖。 |
| **Docker** | 偏好使用容器的主機 | 先建立節點，再用 Docker Compose 執行 Agent 映像，見下文。 |

面板提供的指令大致如下；安裝程式以互動方式讀取權杖，不會留在 shell 歷史中：

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' --interval 5
```

安裝程式會自動辨識 systemd 或 OpenRC、glibc 或 musl。數秒後節點即顯示為上線。

**Docker**：把對應發行標籤下的 [`deploy/agent/compose.yml`](deploy/agent/compose.yml) 放進一個專用目錄，並在同一目錄建立權限為 0600 的
`agent.env`：

```dotenv
ROMI_SERVER=https://hub.example.com
ROMI_TOKEN=<節點權杖>
ROMI_INTERVAL=5
```

```sh
docker compose up -d
```

容器透過唯讀的主機視圖讀取主機指標，以非特權使用者執行，不需要 Docker socket。

## 升級與備份

1. 在「数据」（Data）頁下載一份備份，並保存在 Hub 主機以外。
2. 驗證並解壓新版本，以與先前相同的參數執行它的安裝程式：

   ```sh
   sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
   ```

3. 升級 Agent 時，帶著該節點的權杖重新執行面板指令。Agent 不會自動更新。

回退方式是重新安裝舊版本，再還原升級前的備份；手動修改 `current` 連結無效。請勿直接複製執行中的資料庫檔案，請使用「数据」頁的備份。

## 疑難排解

| 現象 | 檢查 |
| --- | --- |
| 網域回傳 502 | 在 Hub 主機執行 `curl -fsS http://127.0.0.1:28080/healthz` |
| 面板能開啟，但無法新增節點 | 透過 HTTPS 網域開啟面板；代理必須保留 `Host` 並傳遞 `X-Forwarded-Proto` |
| Agent 一直未連線 | 網域解析、公開 CA 憑證、權杖、代理的 WebSocket 升級 |
| 日誌 | `sudo journalctl -u romi-hub -n 100` · `sudo journalctl -u romi-agent -n 100` |

解除安裝、Alpine/OpenRC 細節與檔案配置見[部署](docs/zh-TW/deployment.md)。

## 文件

| 主題 | 文件 |
| --- | --- |
| 安裝、首次登入、接入第一台主機 | [快速開始](docs/zh-TW/quick-start.md) |
| 節點、監測、通知、狀態頁 | [日常使用](docs/zh-TW/guide.md) |
| 代理、服務、Docker、升級、解除安裝 | [部署與升級](docs/zh-TW/deployment.md) |
| 全部選項、預設值與上限 | [配置參考](docs/zh-TW/configuration.md) |
| 連接埠、日誌、介面、CDN、大量節點 | [進階配置](docs/zh-TW/advanced.md) |
| 指標、平台與限制 | [功能範圍](docs/zh-TW/requirements.md) |
| 歷史保留、備份與還原 | [儲存](docs/zh-TW/storage.md) |
| 身分驗證與憑據 | [安全](docs/zh-TW/security-baseline.md) |
| 全部文件 | [文件導覽](docs/zh-TW/README.md) |

## 開發

建置需要 Linux 與 C/C++ 編譯器（DuckDB 從原始碼編譯）。Node.js、pnpm、Python 的版本固定在 `mise.toml`，Rust 固定在
`rust-toolchain.toml`，可用 [mise](https://mise.jdx.dev/) 安裝。

```sh
make setup        # 安裝鎖定的前端相依套件並取得 Rust 相依套件
make check-linux  # 建置、lint、單元測試、fmt、Clippy、Rust 測試與腳本自測
make e2e          # 桌面/行動 Chromium 端對端測試（先執行 pnpm exec playwright install --with-deps chromium）
```

`make dev-server`、`make dev-admin`、`make dev-web` 分別監聽迴環的 9911、5173、5174 連接埠。

| 目錄 | 職責 |
| --- | --- |
| `server/` | Hub：權限、HTTP/WebSocket、DuckDB、通知與 Agent 分發 |
| `agent/` | Linux 採集、連線恢復與 TCP 監測 |
| `admin/` / `web/` | 管理後台 / 公開狀態頁 |
| `shared/` / `styles/` | 共用契約、格式化與視覺規則 |
| `deploy/` / `scripts/` / `e2e/` | 安裝程式、建置檢查、發行與瀏覽器測試 |
| `docs/` | 產品與工程文件，也是 VitePress 文件站 |

見[開發指南](docs/zh-TW/engineering.md)與[測試](docs/zh-TW/testing.md)。

## 回饋與貢獻

- 問題與建議：[GitHub Issues](https://github.com/DejavuMoe/romi/issues)，請使用對應範本。
- 安全漏洞：依 [SECURITY.md](SECURITY.md) 私下回報。
- 程式碼變更請先開 Issue；介面變更需先通過原型確認，見[開發指南](docs/zh-TW/engineering.md)。

## 授權

romi 由 Dejavu Moe 維護，以 [MIT](LICENSE) 授權發布。執行檔中包含的第三方元件及其授權見
[THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)，概覽見 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
