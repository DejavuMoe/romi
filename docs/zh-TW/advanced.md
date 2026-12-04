# 進階配置

本頁按任務給出預設安裝之外的常見調整。每個選項的取值範圍見[配置參考](configuration.md)。

## 修改 Hub 連接埠

Hub 預設監聽 `127.0.0.1:28080`。換連接埠時重新執行安裝程式，並把反向代理的上游改成同一個連接埠：

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com --port 28090
```

以後每次升級都要帶上同一個 `--port`，否則會恢復為 28080。

## 調整日誌級別

日誌由環境變數 `ROMI_LOG` 控制，預設 `romi_hub=info,tower_http=warn`。`hub.env` 和服務檔案會被安裝程式重寫，請用 systemd 的 drop-in 保存這項設定：

```sh
sudo systemctl edit romi-hub
```

寫入以下內容後儲存，再執行 `sudo systemctl restart romi-hub`：

```ini
[Service]
Environment=ROMI_LOG=romi_hub=debug,tower_http=info
```

排查結束後刪除這段設定並重新啟動，恢復預設級別。

## 選擇統計流量的介面

Agent 預設自動選擇介面，並避免重複統計橋接、bond、隧道等虛擬介面。結果不符合預期時，在安裝指令後附加 `--iface`：

| 寫法 | 效果 |
| --- | --- |
| `--iface 'eth1'` | 只統計 `eth1` |
| `--iface 'eth0,eth1'` | 只統計這兩個介面 |
| `--iface '-docker0'` | 在預設集合中排除 `docker0` |
| `--iface ''` | 恢復自動辨識 |

設定保存在 `agent.env` 的 `ROMI_IFACE`，以後升級不帶 `--iface` 時自動保留。Docker 部署在 `agent.env` 中加一行 `ROMI_IFACE=eth1`。

## 調整回報間隔

回報間隔是 3–60 秒的整數，預設 5 秒。安裝時用 `--interval` 指定，Docker 部署修改 `agent.env` 的 `ROMI_INTERVAL` 後重建容器。

重新執行安裝程式而不帶 `--interval` 時，間隔會恢復為 5 秒。頁面每 2 秒重新整理一次，間隔越長，即時數值更新越慢，歷史曲線不受影響。

## 無人值守安裝 Agent

面板給出的指令會在終端機詢問權杖。腳本化部署有兩種做法：

- **批量註冊**：在「节点」頁開啟一小時的註冊視窗，所有主機執行同一條帶 `--register-key` 的指令，各自換取權杖。
- **從標準輸入傳入權杖**：權杖不進入命令列和 shell 歷史。

  ```sh
  printf '%s' "$ROMI_TOKEN" | sudo sh "$tmp" --server 'https://hub.example.com' --token-stdin
  ```

## 接入很多節點

- **反向代理連線數**：每個線上 Agent 在 Nginx 佔用兩個連線。`worker_processes` 與 `worker_connections` 的乘積要大於節點數的兩倍加上瀏覽器連線，同時提高 `worker_rlimit_nofile`。
- **Hub 檔案描述元**：服務檔案已設定 `LimitNOFILE=65536`，無需調整。
- **記憶體**：建議從 1 GiB 起步，依歷史規模和實測調整。資料庫維護與刪除節點時記憶體會暫時升高，見[儲存 · 維護](storage.md#maintenance)。
- **歷史體積**：縮短分鐘歷史保留期可以減小資料庫和備份，見下文。

容量的測量方法見[效能測試](bench.md)。

## 使用 CDN

CDN 不是必需項。使用 Cloudflare 等 CDN 時需要滿足：

1. CDN 到源站使用 HTTPS，並保持 `Host` 不變。以 HTTP 回源時，新增和安裝節點會被拒絕。
2. 開啟 WebSocket。
3. 在 Nginx 用 realip 模組（`set_real_ip_from`、`real_ip_header`）還原訪客位址，否則所有訪客共用 CDN 邊緣位址的速率限制配額。

細節見[部署 · 反向代理](deployment.md#reverse-proxy)。

## 顯示節點所在國家/地區

在「设置」頁填寫一個 Country 類型 MMDB 檔案的 HTTPS 直連連結並更新。檔案不超過 32 MiB，下載後在本機完成驗證和查詢，失敗時保留舊檔案。這個檔案不在備份中，還原後重新下載即可。

## 歷史保留與資料庫維護

| 目的 | 做法 |
| --- | --- |
| 保留更久或更短的明細 | 在「设置」頁修改分鐘歷史保留天數（1–3650，預設 30） |
| 回收磁碟空間 | 在「数据」頁執行一次維護 |
| 定期自動維護 | 在「数据」頁把週期維護設為 7、30、90 或 180 天，預設關閉 |

小時歷史固定保留 365 天。清理和維護都不會清零累計流量。備份壓縮後超過 256 MiB 時無法在同一版本還原，需要先縮短保留期或執行維護，見[儲存 · 備份格式與限制](storage.md#backup-format-and-limits)。

## 在同一台主機上安裝 Hub 和 Agent

Hub 與 Agent 各有獨立的版本目錄和服務，可以安裝在同一台主機上，各自升級互不影響。Hub 安裝完成後，按一般節點的方式在面板新增節點並執行安裝指令即可。

## 無法存取 GHCR 時使用 Docker

從發行資產下載 `romi-agent-vX.Y.Z-docker-<arch>.tar.gz` 並驗證，然後匯入映像：

```sh
docker load --input romi-agent-vX.Y.Z-docker-x86_64.tar.gz
docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

之後照常使用 `compose.yml`，見[部署 · Agent Docker](deployment.md#agent-docker)。

## 資料庫記憶體與執行緒

DuckDB 預設使用 512MB 記憶體預算和至多 8 個執行緒。原生安裝程式不提供修改這兩項的選項，直接編輯服務檔案的改動會在下次安裝時被覆蓋。預設值與行為見[儲存 · 檔案與啟動](storage.md#files-and-startup)。
