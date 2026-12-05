# 測試

依改動範圍選擇下面的檢查。命令在儲存庫根目錄執行，瀏覽器測試需要 Playwright Chromium。

## Linux 檢查

在 Linux 上安裝鎖定的相依套件並執行完整檢查：

```sh
make setup && make check-linux
```

`make check-linux` 包含兩端建置、lint/單元測試、Rust fmt/Clippy/測試（`cargo nextest` 讓每個測試在獨立行程中平行執行，版本由 `mise.toml` 鎖定）、安裝程式和演練驅動的離線檢查，
以及版本同步（含[驗收狀態](../readiness.md)中目前版本的小節）與第三方授權清單核對。
相依套件變化後執行 `python3 scripts/third_party.py generate` 重新產生 `THIRD_PARTY_LICENSES.txt`，否則 `make check-licenses` 失敗。
Rust 相依套件的安全公告、授權、禁用 crate（OpenSSL/native-tls）與來源由根目錄 `deny.toml` 約束，
本機用 `cargo deny --manifest-path server/Cargo.toml check`（`agent/` 同理）核對；Dependencies 工作流程在改動 Rust 相依套件或 `deny.toml` 的 PR 與 master 推送上、以及每日排程執行它，不屬於必要檢查和發行門檻。
它不需要 Git 中繼資料。`make check` 還會執行修改暫存 Git 儲存庫的發行檢查（`make check-release-scripts`），需要完整的 Git 簽出或一次性 CI 環境。
`documentation_audit.py check` 用 `git ls-files` 檢查 `docs/`、根 README 及其譯本（`README.zh-CN.md`、`README.zh-TW.md`、`README.ja.md`）與 AGENTS、元件 README、`THIRD_PARTY_NOTICES.md` 與設計 README 的本機連結，
也需在帶有 Git 中繼資料的簽出中執行：

```sh
python3 scripts/release.py check
python3 scripts/test_release_matrix.py
python3 scripts/rehearse_release.py check
python3 scripts/package.py check
python3 scripts/documentation_audit.py check
```

只改前端時執行 `make frontend check-frontends`；Rust 局部修改執行對應的 Cargo 測試，依影響範圍擴展到整合檢查。
文件站改動執行 `make check-docs`；它檢查產生的頁面、站內連結與錨點、標誌資源、中文搜尋、行動版導覽，各語言頁面集合是否一致，以及所有頁面在明暗主題、320/390/768/1360px 下的橫向溢位。

## 瀏覽器和原生行程

首次在 Linux 安裝鎖定的相依套件和瀏覽器，然後執行：

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
make e2e
make smoke
make live-capacity
```

`make e2e` 建置 Hub 後啟動暫時的服務；已有精確產物可用 `ROMI_E2E_BIN_DIR=<目錄> pnpm test:e2e`。
Hub 建置要求已產生的前端頁面，直接呼叫 Cargo 前先執行 `make frontend`。
每條 E2E 使用獨立的 Hub、資料庫和迴環隨機連接埠；不使用現有執行個體或正式環境憑據。
因此各條測試平行執行：本機預設每個核心一個 worker，CI 每個執行器一個 worker、把套件分成三片；`ROMI_E2E_WORKERS` 可改為個數或核心數的百分比（`6`、`75%`）。
圖表故障測試只攔截指定請求，其餘請求仍走真實 Hub。Agent 回報與歷史計算分別由 smoke 和 Rust 測試涵蓋。
`make live-capacity` 用真實通訊端檢查即時連線的各類席位（數值見[架構](architecture.md)）以及關閉後席位回收；CI 對發行建置的 x86_64 GNU 二進位檔執行同一指令碼，改動這些上限時先在本機執行它。

重點包括工作階段、匿名隔離、儲存/重新整理、錯誤復原、詳情導覽、資源缺樣、複製、預設檢視和行動版導覽。
`e2e/steady.spec.mjs` 檢查頁面穩定：逐一按下單選組和分頁，被按下的控制項在之後每一格畫面都留在原位；頁面載入期間不發生非輸入引起的版面位移（累計小於 0.01）。量測函式在 `scripts/steady.cjs`，原型檢查使用同一組函式。
桌面/行動版 Chromium 模擬不等於真實 iOS/Safari、觸控硬體或螢幕閱讀器驗收。
真實 HTTPS 反向代理與 systemd 由 Release Rehearsal 驗證，Agent 的 OpenRC 安裝由 CI 的 OpenRC 任務對 GNU Hub 驗證，見[發布](release.md)；
備份與還原由 Rust 儲存測試和 E2E 涵蓋；跨版本升級沒有自動演練。

### 只跑一部分

`make e2e` 把 `E2E` 的內容交給 Playwright，一條指令完成建置並執行選中的測試：

```sh
make e2e E2E='e2e/admin.spec.mjs'    # 一個檔案
make e2e E2E='-g restore'            # 標題符合的測試
make e2e E2E='--project desktop'     # 只跑桌面檢視區
make e2e E2E='--last-failed'         # 上一輪失敗的測試
```

偵錯建置的 Hub 在執行時從磁碟讀取兩端頁面，發行建置把頁面嵌入二進位檔。只改前端時重新產生頁面即可，已有的偵錯版 Hub 不必重新建置：`make frontend && pnpm test:e2e <參數>`。
提交前執行不帶 `E2E` 的完整套件。

### 失敗時

輸出到終端機時每條測試一行；輸出被重新導向或由管線讀取時每條測試一個字元，結尾只列出失敗的測試，各帶斷言、呼叫位置、該測試的 Hub 日誌（憑據已替換）和附件路徑。
`test-results/` 下每條失敗的測試有一個目錄，包含頁面快照 `error-context.md` 和失敗時的截圖（顯示權杖的流程不截圖）；`test-results/.last-run.json` 列出失敗的測試，`--last-failed` 據此重跑。
`playwright-report/` 是同一結果的 HTML 報告。兩個目錄均不提交，截圖和日誌不得包含憑據、資料庫或瀏覽器驗證狀態。

原型與產品分開檢查：`make check-prototype` 在瀏覽器中檢查 `designs/romi-next` 的原型，不需要 Hub；`ONLY=<檢查編號>`、`MATCH=<狀態>` 只執行一部分。它同樣平行執行並一次列出所有失敗，各項檢查見 `designs/romi-next/README.md`。
