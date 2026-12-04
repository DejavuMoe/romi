# パフォーマンステスト

次のツールは、レポート、履歴クエリ、メンテナンスのオーバーヘッドを測定するためのものです。ext4、固定の入力、release バイナリを使い、毎回 1 つの要因だけを変えます。
100/500 ノードはあらかじめ決めたテスト規模であり、実際の容量はハードウェア、履歴の量、クエリの負荷によって決まります。

| ツール | 用途 |
| --- | --- |
| `scripts/bench.py` | リアルタイムのレポート、group commit、CPU/RSS、API のレイテンシ。既定は 20 ノード |
| `scripts/bench_analytics.py` | 決定的な履歴、実際の HTTP クエリ、読み書きの並行、バックアップ/復元とメンテナンス。既定は 100 ノード |
| `scripts/design_ablation.py` | 単一要因の Hub アブレーション：100/500 ノード、それぞれ 3 回ずつ繰り返し、ext4 上でのみ実行する。`--features bench` でビルドした Hub が必要で、スイッチは `ROMI_BENCH_BATCH_OPS`、`ROMI_BENCH_PUSH_MS`、`ROMI_BENCH_NO_SNAPSHOT_CACHE` |
| `scripts/design_baseline.py` | 検証済みのベースラインリリースに対して、同じエンドツーエンドの負荷チェックを実行する |
| `scripts/rollup_ablation.py` | 分単位の明細と時間単位の集計のクエリ比較。本番のスキーマ/SQL を使う。エンジンと同じバージョンの Python duckdb 2.0.1 が必要 |
| `scripts/check_live_capacity.py` | 実際のソケットで、リアルタイム接続の枠とクローズ後の回収を検査する |
| `scripts/ci_ablation.py` | 新しい runner で、完全な CI ゲートと診断アブレーションを測定する |
| `scripts/frontend_ablation.mjs` | 現在のフォーマット関数とローカルのベースライン版との差分検査 |
| `server/src/bin/romi-bench.rs` | bench feature でのデータ生成と SQL プロファイル。リリースバイナリには含まれない |
| `scripts/documentation_audit.py` | ドキュメントの規模と重複度、ローカルリンク。ドキュメントのアブレーションでは本番ソースが変更されていないことを確認する。実行性能は測定せず、ドキュメントとソースの意味的な一致も検証しない |

```sh
make bench            # 先に release をビルドし、target/release に対して scripts/bench.py を実行する
make bench-fixture
python3 scripts/bench.py --help
python3 scripts/bench_analytics.py --help
```

`make bench` は `make release` に依存し、後者は `scripts/package.py record` を実行して `git ls-files` でソースの状態を記録します。そのため、Git メタデータのあるチェックアウトで実行する必要があり、`.git` を含まないビルドイメージではこの手順で失敗します。

実行前に、ノード数、履歴の期間、レポート/プローブの間隔、クエリウィンドウ、乱数シード、挿入順序、並行数、ストレージの場所を固定してください。
ベースラインとバリアントは少なくとも 3 回繰り返し、生データを保存し、中央値、ばらつき、失敗とタイムアウトを報告します。最良の 1 回を選ばないでください。
結果には、ソース/バイナリのダイジェスト、ツールチェーン、ハードウェア、ファイルシステム、入力規模、正確性、エラー数、レイテンシ、リソース使用量を含めます。
精度、サンプルのカバレッジ、復元に影響する場合は、先に正確性を証明してから性能を比較します。ソースのコミットや入力が異なる結果を、同じ組として混ぜません。

`bench.py` と `bench_analytics.py` は、既定で一時データベースをシステムの一時ディレクトリに置きます。測定時は `TMPDIR`（`bench_analytics.py` には別に `--work-dir` と `--db` があります）で ext4 のパス（`.local/` やビルドイメージなど）を指定してください。
