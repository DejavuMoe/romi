# 效能測試

下面的工具用於測量回報、歷史查詢與維護開銷。使用 ext4、固定輸入和 release 執行檔，每次只改變一個因素。
100/500 節點是預設測試規模，實際容量取決於硬體、歷史量和查詢負載。

| 工具 | 用途 |
| --- | --- |
| `scripts/bench.py` | 即時回報、group commit、CPU/RSS 和 API 延遲；預設 20 個節點 |
| `scripts/bench_analytics.py` | 確定性歷史、真實 HTTP 查詢、讀寫並行、備份/還原與維護；預設 100 個節點 |
| `scripts/design_ablation.py` | 單因素 Hub 消融：100/500 節點、各重複 3 次、只在 ext4 上執行；需要以 `--features bench` 建置的 Hub，開關為 `ROMI_BENCH_BATCH_OPS`、`ROMI_BENCH_PUSH_MS`、`ROMI_BENCH_NO_SNAPSHOT_CACHE` |
| `scripts/design_baseline.py` | 對已驗證的基線發行版執行同一組端到端負載檢查 |
| `scripts/rollup_ablation.py` | 分鐘明細與小時彙總的查詢比較，使用正式環境 schema/SQL；需要與引擎同版本的 Python duckdb 2.0.1 |
| `scripts/check_live_capacity.py` | 以真實通訊端檢查即時連線席位與關閉後回收 |
| `scripts/ci_ablation.py` | 在新 runner 上測量完整 CI 門檻與診斷消融 |
| `scripts/frontend_ablation.mjs` | 目前格式化函式與本機基線版本的差分檢查 |
| `server/src/bin/romi-bench.rs` | bench feature 下的資料產生與 SQL profile，不進入發行執行檔 |
| `scripts/documentation_audit.py` | 文件規模與重複度、本機連結；文件消融時確認正式環境原始碼未變。不測執行效能，也不驗證文件與原始碼的語意一致 |

```sh
make bench            # 先建置 release，再對 target/release 執行 scripts/bench.py
make bench-fixture
python3 scripts/bench.py --help
python3 scripts/bench_analytics.py --help
```

`make bench` 依賴 `make release`，後者執行 `scripts/package.py record`，用 `git ls-files` 記錄原始碼狀態；因此須在帶有 Git 中繼資料的簽出中執行，不含 `.git` 的建置映像會在這一步失敗。

執行前固定節點數、歷史時長、回報/探測間隔、查詢視窗、隨機種子、插入順序、並行與儲存位置。
基線和變體至少重複三次；保存原始資料，報告中位數、離散程度、失敗和逾時，不挑選最好的一次。
結果包含原始碼/執行檔摘要、工具鏈、硬體、檔案系統、輸入規模、正確性、錯誤數、延遲與資源使用。
影響精度、樣本涵蓋或還原時，先證明正確性再比較效能；不同原始碼提交或輸入不混為同一組結果。

`bench.py` 與 `bench_analytics.py` 預設把暫時資料庫放在系統暫存目錄；測量時用 `TMPDIR`（`bench_analytics.py` 另有 `--work-dir`、`--db`）指向 ext4 路徑（如 `.local/` 或建置映像）。
