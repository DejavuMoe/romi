# 本機開發快照

`make package` 建置兩個前端和 Rust release 執行檔，記錄原始碼樹、執行檔、產生的資源與工具鏈版本，再產生開發封存檔。
原始碼樹記錄讀取 `git ls-files`，因此必須在帶有 Git 中繼資料的 Linux 簽出中執行。
輸出為 `dist/romi-<原始碼樹摘要前 12 位>-<target>.tar.gz` 和相鄰的 `.sha256`；後者與封存檔同源，不能當作可信摘要。

開發快照允許未打標籤或未提交的原始碼，但內容必須與建置記錄完全一致。修改任何輸入後，舊記錄不可用於打包。
manifest 的 kind 為 local-snapshot、signed 為 false；不會建立標籤、發布或簽署。

套件中包含本機執行檔、公開頁資源、工具鏈與相依鎖定檔、專案 MIT 和第三方授權。
原生安裝媒體使用[發布封存檔](release.md)，開發快照不是安裝套件。

```sh
python3 scripts/package.py verify dist/romi-<摘要>-<target>.tar.gz --sha256 '<可信摘要>'
```

只有驗證成功後才解壓縮；不要覆蓋已有的資料目錄。快照適用於建置機對應的架構/ABI，不代表跨平台發行驗收。
