# 目前 UI 能力與狀態

本文只記錄現有原始碼的能力。介面規格和正式環境對應見[介面實作](implementation.md)，檢查範圍見[驗收狀態](../../readiness.md)。

## 使用者與頁面

匿名訪客檢視已公開節點；管理員管理節點、探測、通知、憑據和資料。

| Surface ID | 正式入口 | 操作 | 證據 |
| --- | --- | --- | --- |
| public | `/` | 概覽與依狀態篩選、依名稱/地區/系統搜尋、卡片/清單切換、站點預設檢視、節點搜尋面板（`/`、⌘K 或 Ctrl+K）、中英文與明暗切換、地球與晝夜圖、進入詳情/登入；狀態頁未公開時顯示登入提示 | `web/src/App.tsx`、`Fleet.tsx`、`Globe.tsx`、`DayMap.tsx`、`Palette.tsx`、`Shell.tsx` |
| node-detail | `/node/{id}`、`/admin/node/{id}` | 資源（CPU、RAM/ZRAM/Swap、磁碟、行程、TCP/UDP）、監測（逐任務延遲、範圍與封包遺失，可削峰）與流量（上傳/下載）三個分頁，各自有時間視窗；圖表/表格、同步十字線與拖曳選取縮放；即時指標與系統資訊；登入後顯示位址與備註；返回/深層連結 | `web/src/components/NodeDetail.tsx` |
| login | `/admin/` 未登入狀態 | 帳號密碼（唯一登入方式）、錯誤提示、密碼顯示開關、語言與主題 | `admin/src/components/Login.tsx`、`auth.rs` |
| nodes | `/admin/nodes` | 關注節點、依名稱/地區/系統/IP/接入識別搜尋、與公開頁一致的四種狀態篩選、每列的詳情入口、資源/網路管理清單、雙協定堆疊 IP 複製、Agent 版本、優先順序；四分頁檢查器、新建/編輯/刪除、頻寬/協定、安裝、輪替、流量修正與帳單；三步新增並等待首次回報 | `sections/nodes.tsx`、`sections/node-forms.tsx` |
| registration | 後台對話方塊 | 開啟/關閉註冊視窗、複製短期指令、倒數計時、視窗開啟後新增的節點清單；說明新節點預設公開、名稱為隨機的 `node-xxxxxx`、可在節點設定中修改 | `useRegisterWindow`、`RegisterDialog` |
| probes | `/admin/ping` | 新增/編輯/刪除 host:port、間隔、節點指派；節點可篩選，可全選、僅選線上或清空 | `sections/probes.tsx`；`api::save_ping_task` |
| notifications | `/admin/notify` | Telegram/Webhook、憑據不回顯、範本在游標處插入佔位符與預覽、Webhook 請求本文 JSON 驗證、依渠道測試且各渠道操作有獨立忙碌狀態、未儲存時停用測試、提醒規則、節點離線開關 | `sections/notify.tsx`；`notify.rs` |
| data | `/admin/data` | 資料統計、下載備份、上傳還原（須填寫目前密碼並勾選已保留目前備份；密碼錯誤就地提示並保留輸入，嘗試次數過多在核取方塊下提示；驗證階段不可取消）、取消、維護確認與週期設定；重新整理失敗時保留已顯示的資料並提供重試 | `sections/data.tsx`；`api::db_*` |
| security | `/admin/security` | 修改帳號/密碼（需目前密碼；改名也須同時設定至少 12 位的新密碼）、刪除工作階段（先確認）；工作階段清單讀取失敗時在卡片內提示並可重試 | `sections/security.tsx`；`auth.rs` |
| settings | `/admin/settings` | 站點名稱、分鐘保留期、公開頁及預設檢視、連續上線閾值、本機 GeoLite Country 更新；欄位就地驗證；站點、歷史與上線兩張卡片各自儲存或捨棄，儲存一張不影響另一張未儲存的輸入 | `sections/settings.tsx`；`api::save_settings`、`geo.rs` |

## 領域物件與權限

詳情的資源與流量分頁對訪客提供 1 小時、6 小時、24 小時和 7 天視窗，登入後增加 30 天、90 天和 1 年；監測分頁對所有使用者最多提供 24 小時。實際回傳的桶寬由 Hub 決定，瀏覽器依頁面像素提供點數預算。

節點包含身分、排序、公開性、靜態硬體事實、上線狀態、最新指標、累計流量、帳單與到期資訊。
節點的 `public` 欄位由編輯對話方塊的「公开状态页」顯示/不顯示選項控制，管理清單同時保留「私有」標記。
探測物件包含名稱、目標、間隔和節點集合；公開歷史只給名稱和結果，不公開探測目標/指派管理介面。
通知設定的憑據只回傳已設定標記；未輸入表示保持不變，清除是明確動作。

## 狀態矩陣

| 流程 | Loading / Ready / Empty | Error / Retry | Disabled / Permission / Offline | Progress / Cancel |
| --- | --- | --- | --- | --- |
| 節點/公開頁 | 首次載入、節點清單、無節點、無符合結果 | 請求錯誤與重試；輪詢回退 | 上線/重新連線中/離線/未連線；WebSocket 中斷或節點請求失敗時顯示提示列，卡片檢視同時淡化；匿名不可見節點不可直接以連結讀取；狀態頁未公開時顯示登入提示 | WS 關閉後重新連線 |
| 節點詳情 | 骨架、歷史圖、無歷史 | 首次失敗重試；重新整理失敗時保留舊圖 | 節點不存在或未公開 | 切換分頁停止輪詢 |
| 登入/工作階段 | 登入中、已登入 | 密碼/網路錯誤 | 工作階段撤銷後登出 | 提交按鈕忙碌狀態 |
| 節點建立/安裝 | 建立、一次性權杖、安裝指令 | 儲存/複製錯誤 | 非 HTTPS 網域或缺少分發時禁止 provisioning | 對話方塊取消；權杖輪替確認 |
| 探測 | 載入、任務、無任務 | 失敗不可偽裝成空表；重試 | 管理員權限；節點可選 | 儲存忙碌狀態、刪除確認 |
| 通知/設定/安全 | 載入與已設定的值 | 載入重試、儲存/測試錯誤 | 秘密遮蔽；有未儲存修改時停用測試；修改帳號/密碼須填寫目前密碼，錯誤就地提示 | 儲存/傳送中 |
| 資料 | 統計、無明細 | 備份/還原/維護失敗；重新整理失敗時保留已顯示資料並重試 | 管理員權限；封存檔和分片有大小限制；未填目前密碼或未勾選已保留備份時不能還原；先驗證目前密碼，通過後才上傳 | 驗證密碼與分片進度、AbortController 取消（驗證階段停用）、還原確認 |

## 介面對應

| 操作 | HTTP / WS | 失敗語意 |
| --- | --- | --- |
| 頁面身分 / 即時清單 | GET `/api/me`、GET `/api/nodes`、WS `/api/ws` | 401 改變存取狀態；網路錯誤不等於空資料 |
| 節點歷史 | GET `/api/nodes/{id}/metrics?hours=&points=&series=` | 權限、視窗上限、並行拒絕 |
| 登入/登出 | POST `/api/auth/login`（username/password）、POST `/api/auth/logout` | 工作階段 Cookie；回傳 `{"ok":true}` |
| 節點變更 | POST `/api/nodes`、PUT/DELETE `/api/nodes/{id}` | 部分欄位更新、刪除級聯/讓連線退役；後台透過優先順序欄位調整順序，不呼叫批次順序介面 PUT `/api/nodes/order` |
| 權杖/流量 | POST `/api/nodes/{id}/token`、PUT `/api/nodes/{id}/traffic` | 單次顯示；空輸入不得將累計量歸零 |
| 註冊視窗 | POST/DELETE `/api/register-window` | 短期 key，關閉後交換失敗；關閉回傳 204，不解析 JSON |
| 探測 | GET/POST `/api/ping-tasks`、DELETE `/api/ping-tasks/{id}` | 目標/間隔/節點驗證 |
| 通知/設定 | GET/PUT `/api/settings`、POST `/api/notify/test`（`channel` 為 `telegram` 或 `webhook`，未帶時測試全部已設定的渠道） | 整份 patch 先驗證；敏感值不回顯 |
| 工作階段 | GET `/api/sessions`、DELETE `/api/sessions/{id}` | 目前工作階段撤銷後的頁面復原；撤銷回傳 204 |
| 資料 | GET `/api/db`、GET `/api/db/backup`、POST `/api/db/restore`、POST `/api/db/maintenance` | 有界上傳、並行門限、還原回滾 |
| GeoLite | GET/POST/DELETE `/api/geolite` | 管理權限、單一任務、進度、取消（回傳 204）、失敗時保留舊資料庫 |

## 互動、無障礙與限制

目前使用 React、表單控制項（下拉選單是自繪的按鈕加清單，鍵盤操作與原生一致；日期與檔案仍用原生控制項，外觀依設計變數繪製）、Radix Dialog（對話方塊、檢查器與搜尋面板）、以 CSS 實作的圖示按鈕提示、SVG 歷史圖，以及 canvas 地球與晝夜圖；有可見焦點、明暗主題、減少動畫樣式。
節點詳情的歷史分頁依 ARIA tabs 實作：整組只占一個 Tab 停留點，方向鍵與 Home/End 切換並循環、焦點跟隨；分頁的 `aria-controls` 只指向頁面中存在的面板，面板以 `aria-labelledby` 指回所選分頁。
公開卡片的連結只含節點名稱，點擊卡片任意處都會進入詳情；狀態、資源與帳單數字作為卡片本身的文字朗讀，不被 `aria-label` 覆蓋。
狀態區塊是可按下的按鈕，卡片/清單是單選群組；搜尋面板用方向鍵選擇、Enter 開啟、Esc 關閉。
公開頁的清單/卡片選擇在往返詳情時保留；節點順序規則見[領域規則](../domain.md)。
瀏覽器迴歸的範圍與未涵蓋項目見[驗收狀態](../../readiness.md)。

文案依據現有中文領域術語與實際介面；英文文字見 `shared/locale-en.ts`。狀態頁、節點詳情和整個管理後台（登入、導覽、節點管理，以及監測、通知、資料、安全和站點設定）的介面文字都經 `T()` 取詞條，隨所選語言顯示中文或英文。
