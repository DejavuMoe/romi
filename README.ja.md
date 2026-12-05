# romi

<img src="docs/public/logo.svg" alt="romi ロゴ" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · **日本語**

セルフホスト型の Linux ホスト監視ツールです。1 つの Hub が複数ホストの CPU、ロードアベレージ、RAM/ZRAM/Swap、ディスク、
ネットワーク、コネクション、プロセスを集約し、分単位・時間単位の履歴を保存し、TCP 監視を行い、Telegram または Webhook で通知します。

- **Hub**：Rust 製の単一バイナリ。DuckDB、管理画面、公開ステータスページを内蔵し、外部データベースは不要です。
- **Agent**：ホストごとに 1 つ。収集と監視のみを行い、リモートコマンドは実行しません。Hub が配布する正確なバージョンをインストールします。
- **ステータスページ**：既定では非公開です。匿名の訪問者には IP、ホスト名、メモ、認証情報は表示されません。
- **プラットフォーム**：Linux x86_64 / ARM64。Hub には glibc 2.36 以上と systemd、前段の HTTPS リバースプロキシが必要です。Agent は systemd、OpenRC（Alpine）、Docker で動作します。

## スクリーンショット

![ステータスページ概要](docs/public/screenshots/overview.webp)

| カード表示 | リスト表示 |
| --- | --- |
| ![ノードのカード表示](docs/public/screenshots/nodes-cards.webp) | ![ノードのリスト表示](docs/public/screenshots/nodes-list.webp) |

| ノード詳細 | 世界地図 |
| --- | --- |
| ![ノード詳細と履歴グラフ](docs/public/screenshots/node-detail.webp) | ![フッターの世界地図とノード分布](docs/public/screenshots/world-map.webp) |

## インストール

[Releases](https://github.com/DejavuMoe/romi/releases) から CPU に合った Hub のアーカイブをダウンロードして検証し、同梱のインストーラーを実行します。

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

検証、HTTPS プロキシ、初回ログイン、最初のホストの接続は[クイックスタート](docs/ja/quick-start.md)を参照してください。

## ドキュメント

| トピック | ドキュメント |
| --- | --- |
| ノード、監視、通知、ステータスページ | [日常の使い方](docs/ja/guide.md) |
| プロキシ、サービス、Docker、よくある調整、アップグレード、アンインストール | [デプロイとアップグレード](docs/ja/deployment.md) |
| すべてのオプション、既定値、上限 | [設定リファレンス](docs/ja/configuration.md) |
| 履歴の保持、バックアップ、復元、メンテナンス | [ストレージ](docs/ja/storage.md) |
| 認証、匿名アクセス、認証情報 | [セキュリティ](docs/ja/security-baseline.md) |
| その他 | [ドキュメント一覧](docs/ja/README.md) |

[`docs/`](docs/README.md) の簡体字中国語のページが正で、翻訳はリリースごとに同期します。

## 開発とフィードバック

開発者向けドキュメントは簡体字中国語のみです：[開発ガイド](docs/engineering.md)、[チェックコマンド](docs/testing.md)。
バグや提案は [GitHub Issues](https://github.com/DejavuMoe/romi/issues) へ、セキュリティ上の問題は [SECURITY.md](SECURITY.md) に従って非公開で報告してください。

## ライセンス

romi は Dejavu Moe が保守し、[MIT](LICENSE) ライセンスで公開しています。バイナリに含まれるサードパーティーのコンポーネントとそのライセンスは
[THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) に、概要は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。
