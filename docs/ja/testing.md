# テスト

変更の範囲に応じて、以下のチェックを選んでください。コマンドはリポジトリのルートで実行します。ブラウザテストには Playwright Chromium が必要です。

## Linux のチェック

Linux でロックされた依存関係をインストールし、完全なチェックを実行します。

```sh
make setup && make check-linux
```

`make check-linux` には、2 つのフロントエンドのビルド、lint/ユニットテスト、Rust の fmt/Clippy/テスト（`cargo nextest` が各テストを独立したプロセスで並列実行する。バージョンは `mise.toml` で固定）、インストーラとリハーサルドライバーのオフラインチェック、
およびバージョンの同期（[検証状況](../readiness.md)にある現在のバージョンのセクションを含む）とサードパーティライセンス一覧の照合が含まれます。
依存関係を変更したら `python3 scripts/third_party.py generate` を実行して `THIRD_PARTY_LICENSES.txt` を再生成してください。そうしないと `make check-licenses` が失敗します。
Rust 依存関係のセキュリティアドバイザリ、ライセンス、禁止クレート（OpenSSL/native-tls）、取得元はルートの `deny.toml` で制約されています。
ローカルでは `cargo deny --manifest-path server/Cargo.toml check`（`agent/` も同様）で確認します。Dependencies ワークフローは Rust の依存関係または `deny.toml` を変更する PR と master へのプッシュ、および毎日の定期実行で動作しますが、必須チェックでもリリースゲートでもありません。
これには Git メタデータは不要です。`make check` は、一時的な Git リポジトリを変更するリリースチェック（`make check-release-scripts`）も実行するため、完全な Git チェックアウトまたは使い捨ての CI 環境が必要です。
`documentation_audit.py check` は `git ls-files` を使って、`docs/`、ルートの README とその翻訳（`README.zh-CN.md`、`README.zh-TW.md`、`README.ja.md`）、AGENTS、コンポーネントの README、`THIRD_PARTY_NOTICES.md`、デザインの README のローカルリンクを検査します。
これも Git メタデータのあるチェックアウトで実行する必要があります。

```sh
python3 scripts/release.py check
python3 scripts/test_release_matrix.py
python3 scripts/rehearse_release.py check
python3 scripts/package.py check
python3 scripts/documentation_audit.py check
```

フロントエンドのみの変更では `make frontend check-frontends` を実行します。Rust の局所的な変更では対応する Cargo テストを実行し、影響に応じて統合チェックに広げます。
ドキュメントサイトの変更では `make check-docs` を実行します。これは、生成ページ、サイト内リンクとアンカー、ロゴリソース、中国語検索、モバイルナビゲーション、各言語のページ集合の一致、およびすべてのページのライト/ダークテーマと 320/390/768/1360px での横方向オーバーフローを検査します。

## ブラウザとネイティブプロセス

初めて Linux でロックされた依存関係とブラウザをインストールし、次を実行します。

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install --with-deps chromium
make e2e
make smoke
make live-capacity
```

`make e2e` は Hub をビルドした後、一時的なサービスを起動します。正確な成果物がすでにある場合は `ROMI_E2E_BIN_DIR=<ディレクトリ> pnpm test:e2e` を使えます。
Hub のビルドには生成済みのフロントエンドページが必要です。Cargo を直接呼び出す前に `make frontend` を実行してください。
各 E2E は独立した Hub、データベース、ループバックのランダムなポートを使い、既存のインスタンスや本番の資格情報は使いません。
チャートの障害テストは指定したリクエストだけをインターセプトし、残りのリクエストは実際の Hub に流れます。Agent のレポートと履歴の計算は、それぞれ smoke と Rust テストがカバーします。
`make live-capacity` は実際のソケットで、リアルタイム接続の各種の枠（数値は[アーキテクチャ](architecture.md)を参照）とクローズ後の枠の回収を検査します。CI は x86_64 GNU のリリースビルドのバイナリに対して同じスクリプトを実行するので、これらの上限を変更するときはローカルで先に実行してください。

重点は、セッション、匿名の分離、保存/更新、エラーからの復旧、詳細のナビゲーション、リソースの欠測、コピー、既定ビュー、モバイルナビゲーションです。
デスクトップ/モバイルの Chromium エミュレーションは、実際の iOS/Safari、タッチハードウェア、スクリーンリーダーでの検証の代わりにはなりません。
実際の HTTPS リバースプロキシと systemd は Release Rehearsal で検証し、Agent の OpenRC インストールは CI の OpenRC ジョブが GNU Hub に対して検証します。[リリース](release.md)を参照してください。
バックアップと復元は Rust のストレージテストと E2E がカバーします。バージョンをまたぐアップグレードには自動リハーサルがありません。

失敗レポートは `playwright-report/` と `test-results/` に出力され、どちらもコミットしません。スクリーンショットとログに、資格情報、データベース、ブラウザの認証状態を含めてはいけません。
