# 授權與標誌

romi 由 Dejavu Moe 以 MIT 授權，授權條款全文見儲存庫根目錄的 [LICENSE](https://github.com/DejavuMoe/romi/blob/master/LICENSE)。

發行的二進位檔與 Agent 映像所含第三方元件的版本、授權與原文見 [THIRD_PARTY_LICENSES.txt](https://github.com/DejavuMoe/romi/blob/master/THIRD_PARTY_LICENSES.txt)，
它由鎖定檔產生、在 CI 中核對，並隨每個發行封存檔及 Agent 映像（`/licenses/`）分發。
概覽與儲存庫內其他素材（如狀態頁地球與晝夜圖使用的 world-atlas 陸地資料）的來源見 [THIRD_PARTY_NOTICES.md](https://github.com/DejavuMoe/romi/blob/master/THIRD_PARTY_NOTICES.md)。

介面只使用系統字型，不分發字型檔案。

## romi 標誌

romi 使用小寫名稱。標誌以小寫 `r` 為骨架，肩部弧線延伸為軌道，前方圓點代表探針；主色為紫色 `#5a44ee`。

文件站使用與公開頁瀏覽器圖示相同的靜態 SVG，檔案為 `docs/public/logo.svg`。產品中的標誌定義在 `web/src/components/ui/brand.tsx`：探針顏色隨節點整體狀態變化，文件站的靜態標誌不表示執行狀態。
