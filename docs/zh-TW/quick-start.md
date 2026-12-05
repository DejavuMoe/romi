# 快速開始

本文從發行包安裝 Hub，再接入第一台 Linux 主機。已有實例的升級和其他安裝方式見[部署與升級](deployment.md)。

## 準備

- 一台執行 Hub 的 x86_64 或 ARM64 Linux 主機，使用 systemd，glibc 2.36 或更高（如 Debian 12+、Ubuntu 24.04+），建議從 1 GiB 記憶體起步。
  Hub 不能執行在 Alpine 等 musl 或 OpenRC 系統上；被監測的 Alpine 主機只安裝 Agent。
- 一個解析到該主機的網域，以及公開 CA 簽發的憑證（例如 Let's Encrypt）。Agent 只信任公開 CA；面板也只在 HTTPS 網域下允許新增節點。
- 一個反向代理，下文以 Nginx 為例。Hub 只監聽迴環位址，不要把它的連接埠直接暴露到公網。
- `curl`、`sha256sum`；驗證來源時還需要 [GitHub CLI](https://cli.github.com/)。

## 1. 下載並驗證

在 [Releases](https://github.com/DejavuMoe/romi/releases) 選擇版本與 CPU。Hub 只有 GNU 封存檔，以 x86_64 為例，把 `vX.Y.Z` 換成實際版本：

```sh
gh release download vX.Y.Z --repo DejavuMoe/romi \
  --pattern 'romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz' \
  --pattern 'SHA256SUMS-x86_64-unknown-linux-gnu'
gh attestation verify romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz --repo DejavuMoe/romi
sha256sum --check --ignore-missing SHA256SUMS-x86_64-unknown-linux-gnu
```

ARM64 請選擇 `aarch64-unknown-linux-gnu`。

## 2. 安裝 Hub

```sh
mkdir romi-hub
tar -xzf romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz -C romi-hub
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

`--site` 是使用者存取面板的位址：`https://` 加網域，不能是 IP、localhost，也不能帶路徑。安裝程式會建立 `romi` 服務帳號、安裝 systemd 服務，並等 `/healthz` 回傳健康後才結束。

## 3. 設定 HTTPS 反向代理

把網域的 443 連接埠代理到 `127.0.0.1:28080`，保留 `Host`，傳遞 `X-Forwarded-Proto` 與 `X-Forwarded-For`，允許 WebSocket 升級和至少 8 MiB 的請求本文。
完整的 Nginx 設定與要求見[部署 · 反向代理](deployment.md#reverse-proxy)。

## 4. 登入

開啟 `https://hub.example.com/admin/`，帳號為 `admin`，首次密碼在 Hub 主機上讀取：

```sh
sudo cat /var/lib/romi/bootstrap-password
```

登入後在「安全」頁修改密碼，Hub 會隨即刪除這個檔案。

## 5. 接入第一台主機

在「节点」頁選擇「添加节点」。建立後會彈出安裝對話框，給出安裝指令和只顯示這一次的節點權杖。
在要監測的主機上執行該指令，依提示輸入權杖；幾秒後節點顯示為線上。

一次接入多台主機時，用「批量注册」開啟一小時的註冊視窗，每台主機用同一條指令換取各自的權杖。

## 接下來

按[日常使用](guide.md)配置監測、通知和公開範圍：

- 公開狀態頁預設關閉，在「设置」中開放，並選擇預設的卡片或清單視圖。
- 在「通知」中配置 Telegram 或 Webhook，按節點開啟離線提醒。
- 在「数据」中下載一次備份；升級前同樣先備份，見[部署 · 升級與備份](deployment.md#upgrade-and-backup)。
- 需要改連接埠、選擇流量介面、調整回報間隔或接入 CDN 時，見[部署 · 常見調整](deployment.md#common-adjustments)與[配置參考](configuration.md)。
- 遇到問題請先看[部署](deployment.md)，再到 [Issues](https://github.com/DejavuMoe/romi/issues) 回饋；安全問題見[安全政策](https://github.com/DejavuMoe/romi/blob/master/SECURITY.md)。
