# リリース

バージョンの正本はルートの `VERSION` で、Hub と Agent のバージョンは一致させ、タグは厳密な `vX.Y.Z` です。リリースには明示的な承認が必要で、
公開済みのバージョン、タグ、添付ファイルは上書きできません。新しいソース履歴が既存バージョンの検証記録を流用することはできません。

## 成果物

ターゲットは x86_64/aarch64 の GNU と musl です。GNU は Debian 12 のベースラインでビルドされ、GLIBC_2.36 より高いシンボル要求を拒否します。musl は静的リンクが必須です。
Hub は GNU ビルドのみで、実行には glibc 2.36 以上が必要です。Agent は 4 つのターゲットすべてがあり、静的な musl ビルドは Alpine と glibc の古いホスト向けです。
CPU が一致するネイティブ runner と固定のビルドイメージを使い、manifest にはバージョン、完全なソースコミット、target、コンパイラ、エンジン、ファイルのダイジェストを記録します。

GNU ターゲットは Hub と Agent のアーカイブを、musl ターゲットは Agent のアーカイブのみを提供します。ターゲットごとに、release manifest（`romi-release-vX.Y.Z-<target>.json`）と `SHA256SUMS-<target>` もあります。
さらに、すべてのアセットを対象とする `SHA256SUMS`、2 種類の CPU 向けの Docker Agent イメージアーカイブとその検証記録 `container-<arch>.json` があり、1 回のリリースは合計 19 ファイルです。
同じイメージアーカイブのペアが `ghcr.io/dejavumoe/romi-agent` にプッシュされます。`X.Y.Z` と `latest` は 2 種類の CPU を含むインデックスで、`X.Y.Z-amd64`/`X.Y.Z-arm64` は単一アーキテクチャのイメージです。
Hub アーカイブには、管理された配布に必要な 4 つのターゲットすべての Agent が含まれます。Agent アーカイブには対応する Agent のみが含まれます。インストーラ、サービステンプレート、プロジェクトの MIT、必要なサードパーティの表示がパッケージに同梱されます。
テスト用データベース、開発用の資格情報、benchmark バイナリは提供しません。

## バージョンの準備

1 回のリリースは 1 つの候補コミットに対応し、候補コミットには次をすべて含める必要があります。

1. `VERSION` と各所で同期されたバージョン（`scripts/version.py check` が、Cargo のパッケージ名とバージョン、ロックファイル、`admin`/`web` のパッケージマニフェスト、`deploy/agent/compose.yml` のイメージタグを照合します）。
2. [検証状況](../readiness.md)にある、そのバージョンの `## vX.Y.Z` セクション。ローカルで実行したチェック、結果、カバーしていない範囲を記録します。
   `scripts/version.py check` は CI とタグ付けの両方でこのセクションが存在し空でないことを要求するので、書き漏らすとゲートが失敗します。
3. 任意のリリースノート `docs/release-vX.Y.Z.md`。リリースワークフローがタグのチェックアウトから読み取ります。ない場合、リリースノートにはバージョン、ソースコミット、このページへの案内のみが含まれます。

これらのファイルは、タグを付ける前にコミットしておく必要があります。タグ付けの後に変更するとコミットが変わり、既存の検証記録が無効になります。

## 1 つの成果物で検証からリリースまで

1. CI がフロントエンド/Rust/スクリプト、smoke、E2E を完了する。
2. Linux platforms が 4 つのプラットフォームでネイティブにビルドする。GNU は Hub/Agent の smoke を実行し、musl は Agent のみをビルドして静的リンクとバージョンを確認する。
   その後、GNU Hub で musl Agent のネイティブおよび Docker ホストのメトリクスと、Hub から配布して Alpine にインストールする実際の OpenRC リハーサルを検証し、検証済みの成果物をアップロードする。
3. 最終的な master の SHA で Release を手動実行する。runner 上にのみ存在する一時的なタグで同じ SHA のプラットフォーム成果物を組み合わせ、リリースの形状を検証し、
   x86_64 GNU パッケージに対して smoke、live-capacity、E2E を実行する。この手順では公開しない。
4. Release Rehearsal は手順 3 の確定したバイト列を使い、x86_64/aarch64 の GNU パッケージで systemd、Nginx/TLS、登録、同一バージョンの再インストール、再起動後の永続性を検証する。
   バージョンをまたぐアップグレードとバックアップの復元は含まない。
5. 承認後、同じコミットのバージョンタグをプッシュする。ワークフローがゲートとダイジェストを照合し、検証済みのアーカイブを再利用して、再コンパイルしない。
6. リリースジョブがさらに ID を照合し、アセットをアップロードして attestation を生成し、検証済みのイメージアーカイブを GHCR にプッシュしてイメージの attestation を生成する。
   すべて完了してから初めて、ドラフトを正式バージョンとして公開し、最新としてマークする。

`python3 scripts/release_gate.py --repo DejavuMoe/romi --sha <完全なコミット>` で候補のゲートを確認します（ログイン済みの `gh` が必要）。
失敗、未完了、skipped、PR、古いコミットの成功は、現在の候補の代わりにはなりません。成果物のバイトが変わった場合は、リハーサルをやり直す必要があります。

## 検証の入口

ダウンロード後、まず attestation を検証し、次に SHA-256 を確認し、最後に空のディレクトリに展開します。

```sh
gh attestation verify <ファイル> --repo DejavuMoe/romi
gh attestation verify oci://ghcr.io/dejavumoe/romi-agent:X.Y.Z --repo DejavuMoe/romi
```

以下のベリファイアは、いずれも対応するタグのソースチェックアウトで実行する必要があります。すべてのアセット（ディレクトリにはリリースのすべてのアセットがちょうど含まれている必要があります）：

```sh
python3 scripts/release_matrix.py verify --directory ./release --commit <完全なSHA>
```

単一のターゲット（ディレクトリにはそのターゲットのファイルだけを置きます）：

```sh
ROMI_RELEASE_TARGET=<target> python3 scripts/release.py verify <ディレクトリ> --tag vX.Y.Z --commit <完全なSHA>
```

単一ターゲットの検証では、パス、メンバー、規模、バージョン/コミット、ダイジェスト、Hub 内の Agent 一覧を検査し、`--run-binaries` を追加できます。
Hub 内の各 Agent と Agent アーカイブがバイト単位で一致すること、Docker の検証記録とイメージダイジェストが一致することは、全体検証でのみ検査されます。
SHA-256 は完全性を証明します。GitHub attestation はリポジトリとワークフローの ID を結び付けるものであり、ソフトウェアが絶対に安全であることの保証ではありません。

## ローカルの入口

| コマンド | 用途 |
| --- | --- |
| `make package` | 開発スナップショット。[ローカル開発スナップショット](local-release.md)を参照 |
| `make release-candidate` | ローカルで公開形状の候補を作る：正確な `VERSION`、HEAD、クリーンな作業ツリーが必要で、タグは作成しない |
| `make release-package TAG=vX.Y.Z` | HEAD を指す既存のタグをパッケージ化する。プッシュはしない |
| `make release-rehearsal` | リモートにそのタグがない場合に、このチェックアウトで一時的にタグを付けてパッケージ化し、完了後に削除する |
| `make systemd-rehearsal` | 実際の systemd によるリハーサル。`/opt/romi`、`/var/lib/romi`、`/etc/romi` のない使い捨てのホストで、root として実行する場合に限る |

これらの入口はいずれも正式なリリースではありません。サードパーティのライセンス一覧はロックされた依存関係と一致している必要があります（`make check-licenses`）。詳しいインストールは[デプロイ](deployment.md)を参照してください。
