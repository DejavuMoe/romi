# 發布

版本來源為根目錄 `VERSION`，Hub/Agent 版本保持一致，標籤為嚴格的 `vX.Y.Z`。發布需要明確授權，
不可覆蓋已公開的版本、標籤或附件；新的原始碼歷史不能冒用既有版本的驗收記錄。

## 工件

目標為 x86_64/aarch64 的 GNU 與 musl。GNU 在 Debian 12 基線建置，拒絕高於 GLIBC_2.36 的符號需求；musl 要求靜態連結。
Hub 只有 GNU 建置，執行需要 glibc 2.36 或更高版本；Agent 四個目標都有，靜態 musl 建置供 Alpine 與 glibc 較舊的主機使用。
使用相符 CPU 的原生 runner，固定建置映像；manifest 記錄版本、完整原始碼提交、target、編譯器、引擎及檔案摘要。

GNU 目標交付 Hub 與 Agent 封存檔，musl 目標只交付 Agent 封存檔；每個目標另有 release manifest（`romi-release-vX.Y.Z-<target>.json`）和 `SHA256SUMS-<target>`。
另有涵蓋全部資產的 `SHA256SUMS`、兩種 CPU 的 Docker Agent 映像封存檔及其驗收記錄 `container-<arch>.json`，一次發布共 19 個檔案。
同一對映像封存檔推送到 `ghcr.io/dejavumoe/romi-agent`：`X.Y.Z` 與 `latest` 是包含兩種 CPU 的索引，`X.Y.Z-amd64`/`X.Y.Z-arm64` 為單一架構映像。
Hub 封存檔包含受控分發所需的全部四個目標的 Agent；Agent 封存檔只包含對應的 Agent。安裝程式、服務範本、專案 MIT 及必要的第三方聲明隨套件提供。
不交付測試資料庫、開發憑據或 benchmark 執行檔。

## 版本準備

一次發布對應一個候選提交，候選提交必須同時包含：

1. `VERSION` 與各處同步的版本（`scripts/version.py check` 核對 Cargo 套件名稱與版本、鎖定檔、`admin`/`web` 套件清單，以及 `deploy/agent/compose.yml` 的映像標籤）；
2. [驗收狀態](../readiness.md)中該版本的 `## vX.Y.Z` 小節，記錄本機執行的檢查、結果與未涵蓋的範圍。
   `scripts/version.py check` 在 CI 和打標籤時都要求該小節存在且非空，漏寫會讓門檻失敗；
3. 可選的發布說明 `docs/release-vX.Y.Z.md`，發布工作流程從標籤的簽出讀取。缺少時發布說明只包含版本、原始碼提交和本頁的指引。

這些檔案必須在打標籤之前提交。標籤之後再修改會改變提交，使既有驗收記錄失效。

## 一份工件貫穿驗收與發布

1. CI 完成前端/Rust/指令碼檢查，並在四個平台原生建置：GNU 執行 Hub/Agent smoke，musl 只建置 Agent 並核對靜態連結與版本。
   只改 `docs/`、`.agents/` 與根目錄 Markdown 的提交只執行檢查與文件建置，不能作為發布候選。
2. 同一次 CI 執行在 runner 上對 x86_64 GNU 二進位檔執行 smoke、live-capacity 與分三片平行的 E2E；
   再用 GNU Hub 驗證 musl Agent 的原生與 Docker 主機指標，以及從 Hub 分發安裝到 Alpine 的真實 OpenRC 演練，上傳已驗證的工件。
3. 在最終 master SHA 手動執行 Release：用只存在於 runner 的暫時標籤組合同一次 CI 執行的平台工件，驗證發行形態，
   並對 x86_64 GNU 套件執行 smoke 與 live-capacity；E2E 已在第 2 步對相同位元組執行。此步驟不發布。
4. Release Rehearsal 使用第 3 步的確定位元組，在 x86_64/aarch64 GNU 套件上驗證 systemd、Nginx/TLS、註冊、同版本重新安裝與重新啟動後的持久性；
   不含跨版本升級與備份還原。
5. 授權後推送同一提交的版本標籤。工作流程核對門檻與摘要，重用已驗收的封存檔，不重新編譯。
6. 發布 job 再核對身分，上傳資產並產生 attestation，把已驗收的映像封存檔推送到 GHCR 並為映像產生 attestation，
   全部完成後才把草稿發布為正式版本並標記為最新。

`python3 scripts/release_gate.py --repo DejavuMoe/romi --sha <完整提交>` 檢查候選門檻（需要已登入的 `gh`）。
失敗、未完成、skipped、PR 或舊提交的成功不能取代目前候選。工件位元組變更後需要重新演練。

## 驗證入口

下載後先驗證 attestation，再校驗 SHA-256，最後解壓縮到空目錄：

```sh
gh attestation verify <檔案> --repo DejavuMoe/romi
gh attestation verify oci://ghcr.io/dejavumoe/romi-agent:X.Y.Z --repo DejavuMoe/romi
```

以下驗證器都要在對應標籤的原始碼簽出中執行。全部資產（目錄須恰好包含全部發行資產）：

```sh
python3 scripts/release_matrix.py verify --directory ./release --commit <完整SHA>
```

單一目標（目錄只放該目標的檔案）：

```sh
ROMI_RELEASE_TARGET=<target> python3 scripts/release.py verify <目錄> --tag vX.Y.Z --commit <完整SHA>
```

單一目標驗證檢查路徑、成員、規模、版本/提交、摘要與 Hub 內的 Agent 清單，可加 `--run-binaries`；
Hub 內各 Agent 與 Agent 封存檔逐位元組一致、Docker 驗收記錄與映像摘要一致，只由全量驗證檢查。
SHA-256 證明完整性；GitHub attestation 綁定儲存庫和工作流程身分，不是對軟體絕對安全的保證。

## 本機入口

| 命令 | 用途 |
| --- | --- |
| `make package` | 開發快照，見[本機開發快照](local-release.md) |
| `make release-candidate` | 本機公開形態候選：精確的 `VERSION`、HEAD 與乾淨的工作區，不建立標籤 |
| `make release-package TAG=vX.Y.Z` | 為指向 HEAD 的既有標籤打包，不推送 |
| `make release-rehearsal` | 遠端不存在該標籤時，在本簽出暫時打標籤並打包，完成後刪除 |
| `make systemd-rehearsal` | 真實 systemd 演練；只在沒有 `/opt/romi`、`/var/lib/romi`、`/etc/romi` 的一次性主機上以 root 執行 |

這些入口都不等於正式發布。第三方授權清單須與鎖定的相依套件一致（`make check-licenses`）。詳細安裝見[部署](deployment.md)。
