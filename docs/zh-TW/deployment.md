# 部署與升級

本頁說明 Hub 與 Agent 的安裝方式、檔案位置、反向代理、升級、解除安裝和疑難排解。第一次安裝請先看[快速開始](quick-start.md)；
選項的完整清單見[配置參考](configuration.md)，預設安裝之外的調整見[常見調整](#common-adjustments)。

## 支援的環境

| 元件 | 系統 | 交付方式 |
| --- | --- | --- |
| Hub | glibc 2.36 或更高、以 systemd 為 init 的 Linux（如 Debian 12+），需要系統 libstdc++ | 只有 GNU 建置的發行包；沒有 Docker 映像 |
| Agent | systemd（Debian 等）或 OpenRC（Alpine）的 Linux | GNU 與靜態 musl 建置，另有 [Docker 映像](#agent-docker) |

- Alpine 等 musl 或 OpenRC 系統不能執行 Hub；安裝程式在沒有 systemd 的主機上會報錯並結束。
- Hub 和 Agent 都以獨立的非 root 帳號執行。Hub 僅監聽迴環位址，對外 HTTPS 由反向代理終止。
- 原生安裝需要 shell、curl、sha256sum 和系統帳號管理工具。
- Agent 安裝程式支援 `--init auto|systemd|openrc`；平台矩陣與構件見[發行](../release.md)。
- 不提供從可變 master 原始碼執行 `curl | sh` 的安裝路徑。

## 安裝來源與驗證

Hub 從發行包安裝，Agent 從你的 Hub 安裝。兩者使用不同的來源驗證方式。

### 安裝 Hub

1. 從 GitHub Release 下載不可變的 release 資產；
2. 依[發行](../release.md)驗證 attestation 與 `SHA256SUMS`；
3. 在一個空目錄中解壓縮 `romi-hub-vX.Y.Z-<target>.tar.gz`；
4. 在解壓縮目錄執行 romi 自帶的 Hub 安裝程式 `deploy/hub/install.sh --site https://hub.example.com`，指令範例見[快速開始](quick-start.md)。

安裝程式不下載原始碼或二進位檔，也不自行驗證 attestation 或 `SHA256SUMS`；它檢查 `release.json`（Hub 元件、公開發行、版本與 target）並執行兩個二進位檔的 `--version`，拒絕 release candidate 與本機快照。
`--site` 必須是 `https://` 加網域（可帶連接埠），不能是 IP、localhost，也不能帶路徑、查詢或 userinfo。
Hub 預設監聽 `127.0.0.1:28080`，可用 `--port` 修改（Nginx 的 `proxy_pass` 需同步）。
`--no-start` 不啟動 Hub；在已執行的系統上，安裝程式仍會先停止 Hub 再切換 `current`，之後需手動 `systemctl start romi-hub`。

### 接入 Agent

Hub 安裝成功並設定了內建 Agent 分發後：

1. 管理員在面板建立節點或開啟短期註冊視窗；
2. 節點從**受信任的 Hub HTTPS 網域**下載 `/install.sh`；
3. 安裝程式從同一個 Hub 取得精確版本的 Agent；
4. 在本機驗證大小、SHA-256，並在 `/opt/romi/agent/releases/` 下用暫存副本執行 `romi-agent --version` 自我檢查
   （不在常被掛載為 noexec 的 `/tmp` 執行）；失敗時保留二進位檔或 shell 的錯誤輸出，並指出 glibc 過舊、noexec/權限被拒或直譯器缺失等原因；
5. 依目標系統安裝 systemd 或 OpenRC 服務，Agent 連線到同一個 Hub。

這一步的真實性邊界是 **Hub 的 HTTPS 憑證和網域**。Hub 回傳的 SHA-256 能證明傳輸和安裝
物一致，但它和二進位檔來自同一個 Hub，不是獨立的第三方簽章。

## 檔案系統佈局 {#filesystem-layout}

```text
/opt/romi/
    hub/                        # Hub 安裝程式擁有
        releases/
            <version>/
                romi-hub
                romi-agent
                VERSION
                release.json
        current -> releases/<version>/
    agent/                      # Agent 安裝程式擁有
        releases/
            <version>/
                romi-agent
                VERSION
                release.json
        current -> releases/<version>/
/var/lib/romi/
    romi.duckdb                 # 另有 romi.duckdb.wal 與 romi.duckdb.lock，見儲存
    GeoLite2-Country.mmdb      # 選用，由後台下載
    tmp/                        # 0700，Hub 專用的 DuckDB 暫存目錄
    bootstrap-password          # 首次啟動產生，0600
    distribution/
        <version>/
            romi-agent          # 本機目標，0640 root:romi
            distribution.json   # 0640 root:romi
            <target>/           # 其餘目標各一個目錄（0750），檔案 0640，均為 root:romi
                romi-agent
                distribution.json
/etc/romi/
    hub.env                     # ROMI_SITE，0640 root:romi
    agent.env                   # Agent 的位址、權杖與間隔，0600
/etc/systemd/system/romi-hub.service
```

目錄用途：

- 二進位檔和版本中繼資料在 `/opt/romi/<元件>/releases/<version>/`，唯讀、由 root 控制；
- Hub 和 Agent 各有獨立的 `releases/` 與 `current`，因此同一台機器可以同時安裝兩者，各自升級互不影響；
- DuckDB、選用的 Country 資料庫、暫存目錄和分發快取位於 `/var/lib/romi/`，**絕不在 `/opt` 或版本目錄內**；
- 安裝或升級不移動、不覆蓋資料庫；
- 分發目錄由 root 控制，Hub 行程唯讀；
- `/var/lib/romi` 屬於 Hub 帳號，安裝程式以 root 執行時，會拒絕其中是符號連結或不是目錄的 `tmp` 與 `distribution`，不跟隨連結修改權限或擁有者；已存在的 `tmp` 保持原樣；
- Agent 服務帳號只獲得執行所需的最小權限。

## 服務帳號與服務檔案

Hub 使用專用系統帳號 `romi`，無互動 shell。Agent 使用專用系統帳號 `romi-agent`，
同樣無互動 shell。兩者都不獲得 Linux capabilities。

Hub 的 systemd unit 來自 release 封存檔中的 `deploy/hub/romi-hub.service.in`。
Agent 一律使用 `install.sh` 內嵌的 unit 與 OpenRC 腳本，從不讀取腳本所在目錄中的範本檔案；`deploy/agent/romi-agent.service.in` 是與內嵌 unit 保持一致的審閱副本。
systemd 下，安裝程式先對指向新版本目錄的暫存副本執行 `systemd-analyze verify`（如果可用），通過後才安裝。
每次安裝都依本次參數重寫 `hub.env` 與服務檔案。

Hub unit 監聽 `127.0.0.1:<--port>`（預設 28080），並要求：

- `EnvironmentFile=-/etc/romi/hub.env`（提供 `ROMI_SITE`）；
- `--bootstrap-password-file /var/lib/romi/bootstrap-password`；
- `--distribution-dir /var/lib/romi/distribution/<version>`；
- `ReadWritePaths=/var/lib/romi`；
- `LimitNOFILE=65536`：每個線上 Agent 在 Hub 佔用一個 socket，
  預設的 1024 個檔案描述元在約 900 個 Agent 時耗盡；Agent 只持有一條連線和至多 64 個探測連線，沿用系統預設值；
- `ProtectSystem=strict`、`ProtectHome=yes`、`PrivateTmp=yes`、`NoNewPrivileges=yes`；
- 空的 `CapabilityBoundingSet=` / `AmbientCapabilities=`；
- `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK`：`AF_NETLINK` 是
  `getifaddrs`/位址探索和部分名稱解析路徑所需的位址族，而不是放寬任意網路存取。

Agent unit 使用 `EnvironmentFile=/etc/romi/agent.env`，`ExecStart` 中**不包含**伺服器位址
或權杖；systemd 以 root 讀取 0600 的 env 檔案，再把 `ROMI_SERVER`、`ROMI_TOKEN`、
`ROMI_INTERVAL` 與選用的 `ROMI_IFACE` 注入非 root 的 Agent 行程。Agent unit 特別保留了 `/proc` 的完整可見性，
不設定 `ProtectProc=` / `ProcSubset=`，並使用 `ProtectHome=read-only` 而不是 `yes`，
以免隱藏單獨掛載的 `/home` 檔案系統導致磁碟總量錯誤。

## 首次管理員憑證 {#first-admin-credential}

原生安裝的 Hub 在資料庫全新且設定了 `--bootstrap-password-file` 時：

- 產生高熵管理員密碼；
- 用 `O_EXCL` 和 0600 權限以原子方式寫入設定路徑；
- 絕不把密碼寫到 stdout 或 journal；
- 日誌只說明憑證寫到了哪裡；
- 已存在的憑證檔案不會被覆蓋；
- 管理員在面板成功修改密碼或使用者名稱後，Hub 行程立即刪除該檔案（不是安裝程式刪除，也不需要重新安裝）。只改使用者名稱時密碼仍是這份 bootstrap 密碼，刪除前請先記下。

首次登入的帳號為 `admin`，密碼用 `sudo cat /var/lib/romi/bootstrap-password` 讀取（檔案屬於 `romi`，權限 0600）。
資料庫是全新的而舊的憑證檔案仍在時，Hub 拒絕啟動；重建資料庫前請先刪除殘留的該檔案。

未設定該選項時（開發用），Hub 在終端機列印一次性密碼；原生安裝程式一律設定該選項。

## 健康檢查

Hub 提供輕量的免驗證介面：

```text
GET /healthz
```

- 健康：`200 {"status":"ok"}`
- 儲存關閉/不可用：`503 {"status":"unavailable"}`

它只執行一次 `SELECT 1` 並確認 writer 佇列仍在接受工作，不掃描遙測、不讀取設定、不回傳
建置或憑據資訊。安裝程式不會把 `systemctl start` 的結束碼當成成功，而是輪詢該介面。

## 反向代理（Nginx） {#reverse-proxy}

Hub 只監聽迴環位址，外部必須透過 TLS 反向代理存取。Hub 連接埠不得直接對公網可達，否則
用戶端可以繞過代理偽造 `X-Forwarded-Proto` 和 `Host`。

Nginx 的核心設定：

```nginx
server {
    listen 443 ssl http2;
    server_name hub.example.com;

    ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;

    # 瀏覽器每片上傳 4 MiB；Hub 單一請求上限為 8 MiB，這裡留出餘量。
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

要求：

- 必須保留 `Host`（`proxy_set_header Host $host`），否則 Hub 看到的是代理上游位址，新增節點、批量註冊與 Agent 註冊都會被拒絕（403）；
- 傳遞 `X-Forwarded-Proto` 時第一項必須是 `https`；未傳遞時依 `--site` 的 scheme 判斷；
- 必須傳遞 `X-Forwarded-For`，且代理必須把自己觀察到的用戶端位址附加到末尾或直接覆寫整個標頭（Nginx 用 `$proxy_add_x_forwarded_for` 或 `$remote_addr`，Caddy `reverse_proxy` 預設即可）：Hub 只在對端是迴環位址時採信它，取最後一條欄位行的最後一項，用於每來源（IPv6 按 /64）的匿名即時連線配額和登入、註冊速率限制；原樣轉發用戶端自帶的標頭會讓呼叫方自選速率限制身分；缺少時所有訪客共用 127.0.0.1 的配額；
- 每個線上 Agent 在 Nginx 佔用兩個連線（用戶端與上游）；`worker_processes` 與 `worker_connections` 的乘積需大於節點數的兩倍加上瀏覽器連線，
  節點較多時同時提高 `worker_rlimit_nofile`（Debian 預設設定的 `worker_connections 768` 是每個 worker 的上限）；
- WebSocket 必須支援升級，並設定足夠長的閒置逾時（`proxy_read_timeout 300s` 是保守的起點）；
- 上傳備份需要允許至少 8 MiB 的單次請求本文；
- 涵蓋 `/api/`、`/install.sh`、`/agent/`、WebSocket 和一般頁面，無需額外的 location 白名單；
- Agent 只信任二進位檔內建的公開 Web PKI 根憑證（見[安全邊界](security-baseline.md)），Hub 網域必須使用公開 CA 簽發的憑證。

使用 Cloudflare 或其他 CDN 時，保持 TLS 驗證和 Host 語意不變，並用 Nginx realip（`set_real_ip_from`、`real_ip_header`）還原用戶端位址，否則 `X-Forwarded-For` 的最後一項是 CDN 邊緣位址；CDN 以 HTTP 回源時 `$scheme` 為 `http`，新增與安裝節點會被拒絕。CDN 不是必需項。

## Agent 安裝與更新

永久權杖模式（面板預設指令，`--interval` 取面板保存的回報間隔）：

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' --interval 5
```

安裝程式會以互動方式讀取權杖，不把權杖放進命令列或 shell 歷史。需要覆寫預設的流量介面辨識時，可附加
`--iface 'eth1'`（只統計指定介面）或 `--iface '-eth0'`（從預設集合排除介面）。該策略保存為
`ROMI_IFACE`；以後一般升級未提供 `--iface` 時自動保留，明確指定 `--iface ''` 才恢復預設辨識。

安裝程式依主機 libc 選擇 Agent 建置：glibc 不低於 2.36（GNU 建置的發行基線，見[發行](../release.md)）時安裝 GNU 建置；
glibc 更舊、偵測不到 glibc 或主機是 Alpine 時安裝靜態連結的 musl 建置，並列印一行說明。版本取自 `getconf GNU_LIBC_VERSION`，
不可用時取 `ldd --version`。以 `--libc gnu` 或 `--libc musl` 明確指定時不做偵測。

安裝完成後：

- `/etc/romi/agent.env` 為 `0600`；
- `/opt/romi/agent/releases/<version>/romi-agent` 為由 root 控制的版本化二進位檔；
- `/opt/romi/agent/current` 以原子方式切換到新版本，與 Hub 的 `current` 相互獨立；
- service 透過 `EnvironmentFile` 注入權杖；
- 舊版本目錄保留。

服務啟動後，安裝程式從 Agent 日誌確認它是否連上 Hub：連上時輸出 `is active and connected to <Hub>`；15 秒內沒有連上則輸出警告和 Agent 記錄的原因（例如權杖被拒絕、位址無法連線）。Agent 會繼續重試，安裝程式仍以 0 結束。

批量註冊視窗模式：

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' \
       --register-key '<short-lived-key>'
```

註冊金鑰在一小時視窗內可供最多 100 台節點使用，每次註冊換取各自的長期權杖；短期 key 會出現在自動化指令和 shell 歷史中，長期權杖只寫入
受保護的 env 檔案，不列印。安裝程式註冊時隨請求傳送本機主機名稱，Hub 不用它命名：新節點預設公開，
名稱是隨機的 `node-` 加 6 位小寫字母或數字；主機名稱在 Agent 連線後回報，只在管理介面顯示。

key 在本機的安裝步驟全部成功之後才交換，中途失敗不會在 Hub 留下沒有權杖的節點。`agent.env` 已有同一 Hub 的權杖時，再次以 `--register-key` 執行會保留現有節點：不消耗 key，也不新增節點；要把這台主機註冊為新節點，先刪除 `/etc/romi/agent.env`。

更新是明確的維運操作：重新執行安裝程式，並再次提供該節點的永久權杖（互動輸入或 `--token-stdin`）；安裝程式不重用
`agent.env` 中的舊權杖。權杖遺失時在面板輪換權杖，舊連線隨之中斷。未傳 `--interval` 時回報間隔恢復為預設的 5 秒（範圍見[配置參考 · 回報間隔](configuration.md#report-interval)），`--iface` 則會保留。
romi 不實作自我更新、由 Hub 觸發的遠端更新或遠端指令執行。

## 升級與備份 {#upgrade-and-backup}

升級前先在面板「数据」頁做一次應用備份，再在**新 release 的解壓縮目錄**執行安裝程式，並重複首次安裝時的 `--port`：

```sh
sudo sh deploy/hub/install.sh --site https://hub.example.com
```

安裝程式依序驗證新 release、安裝新的版本目錄與分發目錄、重寫 `hub.env` 與服務檔案（`--distribution-dir` 指向新版本）、停止 Hub、以原子方式切換 `current`，
再啟動並輪詢 `/healthz`。啟動失敗時不會自動回退。

只把 `current` 改回舊版本不能回退：舊 Hub 會因分發目錄版本與自身不符而拒絕啟動，資料庫 schema 若已遷移也會被舊 Hub 拒絕開啟（見[儲存](storage.md)）。
回到舊版本需要用舊 release 的安裝程式重新安裝，並還原升級前的應用備份。

從 v0.2.0 升級到 v0.3.0 時，引擎由 DuckDB 1.5.5 換成 2.0.1，schema 由 3 遷移到 4。新 Hub 直接開啟並繼續使用原資料庫，
升級後的資料庫與 v0.3.0 匯出的備份都不能再交給 v0.2.0：schema 4 會被拒絕，還原備份或維護壓縮之後檔案仍是 DuckDB 2.0 格式（見[儲存](storage.md#engine-upgrade-and-file-format)）。
因此升級前**必須**在面板「数据」頁下載一份備份並保存在 Hub 主機以外；回退時用 v0.2.0 的安裝程式重新安裝，再在 v0.2.0 中還原這份升級前的備份。
升級之後寫入的資料無法帶回 v0.2.0。

原先執行在 Alpine（musl 建置）或 OpenRC 上的 Hub 不能原地升級：請在 glibc 2.36+ 的 systemd 主機上安裝新版本，再還原舊 Hub 的應用備份。

備份必須使用 romi 的一致性備份介面（面板「数据」頁或 API），
不要直接複製正在執行的 DuckDB 檔案、WAL 或 spill 目錄；release 目錄的版本化與資料庫安全無關。

## 分發狀態與設定 {#distribution-state-and-config}

只有當 Hub 啟動時設定了合法的 `--distribution-dir`，才會啟用：

- `GET /install.sh`
- `GET /api/agent/distribution`
- `GET /agent/vX.Y.Z/<target>`

未設定時這些路由回傳 503；無版本號的 `/agent/<target>` 在設定了分發時回傳 404。啟動時會驗證本機分發的版本、目標、架構、檔名、大小、
SHA-256 和目標 CPU 對應的 ELF 架構（x86-64/aarch64）；任何一項不符都會讓 Hub 拒絕啟動，而不是提供未經驗證的檔案。
Hub 從不存取 GitHub 取得 Agent。

## Alpine / OpenRC {#alpine-openrc}

Hub 不在 Alpine 上執行。Alpine 主機安裝 curl、ca-certificates 和 OpenRC 後，使用後台產生的 Agent 安裝步驟；
安裝指令碼自動辨識 Alpine 與 CPU 並安裝靜態 musl 建置，也可明確加上 `--init openrc`。
OpenRC 服務由 supervise-daemon 管理，以 romi-agent 帳號執行，權杖從權限 0600 的
設定檔依字面讀取，不作為 shell 腳本執行，也不放進行程命令列。
日誌為 `/var/log/romi-agent.log`，權限 0600；維運時請設定系統日誌輪替。
服務加入 default runlevel，以 `rc-service romi-agent restart/stop` 管理生命週期。

## Agent Docker（Linux 宿主機） {#agent-docker}

映像發布在 GHCR，同一標籤包含 x86_64 與 ARM64，拉取前可驗證來源：

```sh
gh attestation verify oci://ghcr.io/dejavumoe/romi-agent:X.Y.Z --repo DejavuMoe/romi
docker pull ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

無法存取 GHCR 時，下載發行資產中的 `romi-agent-vX.Y.Z-docker-<arch>.tar.gz`（`<arch>` 為 `x86_64` 或 `aarch64`）並驗證，
用 `docker load --input <封存檔>` 匯入，再 `docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z`。

`compose.yml` 取自與發行標籤對應的原始碼 `deploy/agent/compose.yml`。將它放在一個專用目錄，在同目錄建立 `agent.env`（權限 0600）：

```dotenv
ROMI_SERVER=https://hub.example.com
ROMI_TOKEN=<node-token>
ROMI_INTERVAL=5
```

執行 `docker compose up -d`。`image:` 固定到一個版本標籤，不跟隨 `latest`；
升級時把它改為新版本，拉取後重建容器。

host network/PID/UTS 與 `/:/host:ro` 用於讀取宿主機真實指標。容器為 UID 65534，根檔案系統唯讀，
capabilities 全部移除，no-new-privileges 開啟，預設記憶體限制 64 MiB、PID 限制 32；
不需要 privileged 或 Docker socket。移除這些宿主視圖後，採集結果不再代表完整的宿主機指標。
Docker Desktop 的宿主視圖是它的 Linux VM，不代表 Windows/macOS 的實體宿主。
容器啟動後宿主機新增或卸載的掛載不會出現在容器的 `/host` 中，磁碟合計因此不準確；掛載變化後執行 `docker compose restart`。

## 解除安裝

romi 不提供解除安裝腳本。以下指令以 root 執行，逐項刪除安裝程式建立的內容；同一台機器同時安裝了 Hub 與 Agent 時，
兩者共用的 `/opt/romi` 與 `/etc/romi` 留到最後一個元件解除安裝時再刪除。

### 解除安裝 Agent

先在面板刪除該節點：Hub 中斷它的連線，刪除節點記錄（權杖隨之失效）及該節點的指標、流量與探測歷史。
Agent 在節點上不保存資料，沒有資料目錄。

systemd：

```sh
systemctl disable --now romi-agent.service
rm -f /etc/systemd/system/romi-agent.service
systemctl daemon-reload
```

OpenRC：

```sh
rc-service romi-agent stop
rc-update del romi-agent default
rm -f /etc/init.d/romi-agent /var/log/romi-agent.log
```

然後刪除檔案與帳號：

```sh
rm -rf /opt/romi/agent            # 全部版本目錄與 current
rm -f /etc/romi/agent.env         # 位址、權杖與間隔
userdel romi-agent                # Alpine：deluser romi-agent
getent group romi-agent >/dev/null && groupdel romi-agent   # Alpine：delgroup romi-agent
```

帳號的家目錄 `/var/lib/romi-agent` 只是登記值，安裝程式不會建立它。Docker 部署只需在 compose 目錄執行 `docker compose down`，
再刪除該目錄（含 `agent.env`）和映像。

### 解除安裝 Hub

`/var/lib/romi` 存放資料庫（`romi.duckdb` 及其 `.wal`、`.lock`）、選用的 Country 資料庫、DuckDB 暫存目錄 `tmp/`、
Agent 分發快取 `distribution/` 和尚未刪除的 `bootstrap-password`。需要保留歷史時，先在面板「数据」頁下載應用備份；
保留資料庫本身只能在停止 Hub 之後複製整個目錄。

```sh
systemctl disable --now romi-hub.service
rm -f /etc/systemd/system/romi-hub.service
systemctl daemon-reload
rm -rf /opt/romi/hub              # 全部版本目錄（含隨附的 romi-agent）與 current
rm -f /etc/romi/hub.env
rm -rf /var/lib/romi              # 資料：要保留時跳過本行及以下兩行
userdel romi
getent group romi >/dev/null && groupdel romi
```

保留 `/var/lib/romi` 時也保留 `romi` 帳號與群組：資料庫等檔案屬於該帳號，重新安裝只會把目錄本身與新建的 `tmp` 改回 `romi`，
不會修改既有檔案的擁有者，換成新建的同名帳號後 Hub 可能無法開啟資料庫。
同時刪掉反向代理中指向 Hub 的站台設定。

### 共用目錄

兩個元件都解除安裝後刪除共用目錄：

```sh
rmdir /opt/romi
rm -rf /etc/romi
```

只解除安裝 Hub 而保留 Agent 時，`/etc/romi` 仍是 Hub 安裝程式設定的 `root:romi`、0750，可執行 `chown root:root /etc/romi`；
Agent 由 root 讀取 `agent.env`，不依賴該群組。

## 常見調整 {#common-adjustments}

### 修改 Hub 連接埠

Hub 預設監聽 `127.0.0.1:28080`。換連接埠時重新執行安裝程式，並把反向代理的上游改成同一個連接埠：

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com --port 28090
```

以後每次升級都要帶上同一個 `--port`，否則會恢復為 28080。

### 調整日誌級別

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

### 無人值守安裝 Agent

面板給出的指令會在終端機詢問權杖。腳本化部署有兩種做法：

- **批量註冊**：在「节点」頁開啟一小時的註冊視窗，所有主機執行同一條帶 `--register-key` 的指令，各自換取權杖。
- **從標準輸入傳入權杖**：權杖不進入命令列和 shell 歷史。

  ```sh
  printf '%s\n' "$ROMI_TOKEN" | sudo sh "$tmp" --server 'https://hub.example.com' --token-stdin
  ```

### 在同一台主機上安裝 Hub 和 Agent

Hub 與 Agent 各有獨立的版本目錄和服務，可以安裝在同一台主機上，各自升級互不影響。Hub 安裝完成後，按一般節點的方式在面板新增節點並執行安裝指令即可。

### 無法存取 GHCR 時使用 Docker

從發行資產下載 `romi-agent-vX.Y.Z-docker-<arch>.tar.gz` 並驗證，然後匯入映像：

```sh
docker load --input romi-agent-vX.Y.Z-docker-x86_64.tar.gz
docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

之後照常使用 `compose.yml`，見 [Agent Docker](#agent-docker)。

### 接入很多節點

- **反向代理連線數**：每個線上 Agent 佔用兩個 Nginx 連線，調整方法見[反向代理](#reverse-proxy)。
- **Hub 檔案描述元**：服務檔案已設定 `LimitNOFILE=65536`，無需調整。
- **記憶體**：建議從 1 GiB 起步，依歷史規模和實測調整。資料庫維護與刪除節點時記憶體會暫時升高，見[儲存 · 維護](storage.md#maintenance)。

原生安裝程式不提供 `--db-memory`、`--db-threads`，手工修改的服務檔案與 `hub.env` 會在下次安裝時被覆蓋，引擎預設值見[儲存 · 檔案與啟動](storage.md#files-and-startup)。
連線與並行上限見[架構](../architecture.md)，容量測量方法見[容量基準](../bench.md)。

## 疑難排解 {#troubleshooting}

先區分 Hub 服務、反向代理和 Agent 三處連線，再查看對應日誌。

| 現象 | 檢查方向 |
| --- | --- |
| 網域回傳 502 | 在 Hub 主機請求 `curl -fsS http://127.0.0.1:28080/healthz`；使用自訂連接埠時同步修改指令與代理設定 |
| 面板能開啟，但無法新增節點 | 檢查瀏覽器位址是否為 HTTPS 網域，以及代理是否保留 `Host`、傳遞 `X-Forwarded-Proto` |
| 安裝指令不可用或回傳 503 | 檢查 Hub 啟動參數中的 `--distribution-dir`；分發檔案必須與 Hub 版本相符 |
| Agent 一直未連線 | 檢查節點到 Hub 的網路、網域解析、公開 CA 憑證、權杖和 WebSocket 代理設定 |
| WebSocket 頻繁中斷 | 檢查代理的升級標頭與讀取逾時，確認 Hub 或 Agent 服務沒有反覆重新啟動 |
| 還原被拒絕 | 依錯誤檢查備份格式、版本、大小和磁碟空間，限制見[儲存](storage.md#backup-format-and-limits) |

systemd 部署可查看最近的服務日誌：

```sh
sudo journalctl -u romi-hub -n 100 --no-pager
sudo journalctl -u romi-agent -n 100 --no-pager
```

OpenRC 上的 Agent 使用 `rc-service romi-agent status` 檢查服務，日誌位置見 [Alpine / OpenRC](#alpine-openrc)。回報問題前請去掉日誌中的權杖、註冊 key 和其他憑據。
