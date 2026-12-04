# 開發指南

romi 的 Hub 和 Agent 使用 Rust，管理後台與公開頁使用 React。先閱讀[程式碼導覽](codebase-guide.md)定位模組，檢查命令見[測試](testing.md)。

## 準備環境

Linux 建置需要 C/C++ 編譯器，DuckDB 從原始碼靜態編譯。Node.js、pnpm 和 Python 版本見 `mise.toml`，Rust 版本見 `rust-toolchain.toml`。

安裝對應工具鏈後，在儲存庫根目錄執行：

```sh
make setup
make check-linux
```

`make setup` 安裝鎖定的前端相依套件並取得 Rust 相依套件。首次建置 DuckDB 耗時較長；後續建置可重用產物。

## 本機執行

在三個終端機分別啟動 Hub、後台和公開頁：

```sh
make dev-server  # Hub：http://127.0.0.1:9911
make dev-admin   # 後台：http://127.0.0.1:5173/admin/
make dev-web     # 公開頁：http://127.0.0.1:5174
```

開發 Hub 首次啟動時會列印初始管理員密碼。兩端開發伺服器把 API 請求代理給 Hub。
建立節點和註冊分發仍需要 HTTPS 網域入口；完整安裝流程見[部署](deployment.md)，瀏覽器測試使用獨立執行個體。

只修改文件時執行 `pnpm docs:dev`，在 `http://127.0.0.1:4312/` 預覽。

## 修改與檢查

| 改動 | 檢查 |
| --- | --- |
| 文件內文 | 對照原始碼檢查事實，執行 `python3 scripts/documentation_audit.py check` |
| 文件站 | `make check-docs`，檢查建置、導覽、搜尋和響應式版面 |
| 前端或共用模組 | `make frontend check-frontends`，再執行受影響的 E2E |
| Hub 或 Agent | 對應的 Cargo 測試、fmt、Clippy；完整檢查用 `make check-linux` |
| 儲存 | 涵蓋交易、精度、並行、還原失敗和遷移情境 |
| 安裝或打包 | 相關指令碼自測；系統服務在一次性演練環境中驗證 |

產品介面以 `designs/romi-next/` 的已核准原型為規格，原型、核准和實作分別提交。工作流程工具在 `.agents/skills/prototype-first-ui/`；模擬資料和原型執行環境不進入正式程式碼。VitePress 文件頁面直接修改、建置和驗證。

文件依主題維護，儲存庫內索引為 `docs/README.md`。一個事實只在對應文件詳細說明，其他頁面連結過去。

站點根目錄的簡體中文頁面是權威來源；English、繁體中文和日本語譯文在 `docs/en/`、`docs/zh-TW/`、`docs/ja/` 下使用相同的相對路徑。修改一頁時同步更新另外三份譯文，譯文中被連結的標題使用與中文頁相同的明確英文錨點。依版本記錄的文件（`release-v*.md`、`readiness.md`）只有簡體中文。

## 提交改動

較大的改動先開 Issue 討論範圍。提交使用 `type(scope): subject`，例如 `fix(agent): handle missing network counters`。每次提交圍繞一個問題，說明相關驗證和未涵蓋的範圍。

預設分支是 `master`。PR 描述應說明修改前後的行為、重現或驗證方法；截圖、日誌和測試資料不得包含憑據。
發布版本前依[發布流程](release.md)核對候選與工件。
