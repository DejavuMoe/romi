# romi

<img src="docs/public/logo.svg" alt="romi ロゴ" width="56" height="56">

[![CI](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/DejavuMoe/romi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · [简体中文](README.zh-CN.md) · [繁體中文](README.zh-TW.md) · **日本語**

セルフホスト型の Linux ホスト監視ツールです。1 つの Hub が複数ホストの CPU、ロードアベレージ、RAM/ZRAM/Swap、ディスク、
ネットワーク、コネクション、プロセスを集約し、分単位・時間単位の履歴を保存し、TCP 監視を行い、Telegram または Webhook で通知します。

- **Hub**：Rust 製の単一バイナリ。DuckDB、管理画面、公開ステータスページを内蔵し、外部データベースは不要です。
- **Agent**：ホストごとに 1 つ。収集と監視のみを行い、リモートコマンドは実行しません。Hub が配布する正確なバージョンをインストールします。
- **プラットフォーム**：Linux x86_64 / ARM64。

`docs/` 以下の詳しい[ドキュメント](docs/ja/README.md)は英語、簡体字中国語、繁体字中国語、日本語で提供しており、原文は簡体字中国語です。バージョンごとの検証記録は簡体字中国語のみです。管理画面は簡体字中国語と英語に対応しており、
以下では英語 UI の名称を使います。

## 仕組み

```mermaid
flowchart LR
    Browser["ブラウザ<br/>/admin/ とステータスページ"] -->|HTTPS| Proxy["リバースプロキシ<br/>Nginx / Caddy"]
    Proxy -->|"127.0.0.1:28080"| Hub["romi Hub<br/>+ DuckDB"]
    A1["romi Agent<br/>（systemd）"] -->|"WSS（送信のみ）"| Proxy
    A2["romi Agent<br/>（OpenRC / Alpine）"] -->|"WSS（送信のみ）"| Proxy
    A3["romi Agent<br/>（Docker）"] -->|"WSS（送信のみ）"| Proxy
    Hub -->|通知| Notify["Telegram / Webhook"]
```

- Hub はループバックアドレスでのみ待ち受け、HTTPS は前段のリバースプロキシで終端します。
- 接続は Agent 側から開始するため、監視対象ホストで受信ポートを開ける必要はありません。
- Agent は公開 CA のみを信頼します。Hub のドメインには公開 CA の証明書（Let's Encrypt など）が必要です。

## 動作要件

| コンポーネント | 要件 |
| --- | --- |
| Hub | **systemd** と **glibc 2.36 以上**の x86_64 / ARM64 Linux（Debian 12+、Ubuntu 24.04+）。メモリは 1 GiB から。Alpine/musl や OpenRC には非対応。 |
| ドメイン | Hub ホストを指すドメインと公開 CA の証明書。ノードの追加には HTTPS ドメインが必要で、IP や `localhost` は拒否されます。 |
| リバースプロキシ | Nginx、Caddy など。`Host` を保持し、`X-Forwarded-Proto` / `X-Forwarded-For` を渡し、WebSocket に対応し、8 MiB 以上のリクエストボディを許可すること。 |
| Agent | systemd または OpenRC の Linux x86_64 / ARM64（Debian、Ubuntu、Alpine など）、または Docker。glibc が古いホストには静的リンクの musl 版が自動で入ります。 |
| ツール | `curl`、`sha256sum`。リリースの出所検証には [GitHub CLI](https://cli.github.com/)。 |

## デプロイ

```mermaid
flowchart TD
    S1["1. Hub のリリースをダウンロードして検証"] --> S2["2. Hub インストーラを実行"]
    S2 --> S3["3. HTTPS リバースプロキシを設定"]
    S3 --> S4["4. /admin/ にログインしパスワードを変更"]
    S4 --> S5{"5. ホストを接続"}
    S5 --> M1["1 台ずつ：Add node<br/>インストールコマンド + トークン"]
    S5 --> M2["まとめて：Bulk registration<br/>1 つのキー、1 時間の受付期間"]
    S5 --> M3["Docker：compose.yml<br/>+ agent.env"]
```

### 1. Hub のダウンロードと検証

[Releases](https://github.com/DejavuMoe/romi/releases) でバージョンを選び、`vX.Y.Z` を置き換えてください。ARM64 では
`x86_64-unknown-linux-gnu` を `aarch64-unknown-linux-gnu` にします。

```sh
gh release download vX.Y.Z --repo DejavuMoe/romi \
  --pattern 'romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz' \
  --pattern 'SHA256SUMS-x86_64-unknown-linux-gnu'
gh attestation verify romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz --repo DejavuMoe/romi
sha256sum --check --ignore-missing SHA256SUMS-x86_64-unknown-linux-gnu
```

### 2. Hub のインストール

```sh
mkdir romi-hub
tar -xzf romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz -C romi-hub
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

- `--site` はユーザーが開くアドレスです。`https://` とドメインのみで、パスは付けません。
- Hub は `127.0.0.1:28080` で待ち受けます。`--port` で変更できます。
- インストーラは `romi` サービスアカウントと `romi-hub` systemd サービスを作成し、`/healthz` が正常を返すまで待ってから終了します。

### 3. HTTPS の設定

ドメインを `127.0.0.1:28080` へプロキシします。Nginx の場合：

```nginx
server {
    listen 443 ssl http2;
    server_name hub.example.com;
    ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;
    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:28080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
}
```

Caddy なら証明書の取得とこれらのヘッダー設定が既定で行われます。

```caddyfile
hub.example.com {
    reverse_proxy 127.0.0.1:28080
}
```

ポート 28080 をインターネットに公開しないでください。CDN や多数のノードを扱う場合の設定は[デプロイ · リバースプロキシ](docs/ja/deployment.md#reverse-proxy)を参照してください。

### 4. ログイン

`https://hub.example.com/admin/` を開きます。ユーザー名は `admin`、初期パスワードは Hub ホストで確認します。

```sh
sudo cat /var/lib/romi/bootstrap-password
```

**Security** ページでパスワードを変更すると、Hub はこのファイルを削除します。

### 5. ホストの接続

ホストごとにいずれかの方法を選びます。

| 方法 | 用途 | 手順 |
| --- | --- | --- |
| **Add node** | 1 台ずつ追加 | **Nodes → Add node**。表示されたコマンドをホストで実行し、求められたらトークンを貼り付けます。トークンは一度しか表示されません。 |
| **Bulk registration** | まとめて追加 | **Nodes → Bulk registration** で 1 時間の受付期間を開きます。全ホストが同じコマンドを実行し、それぞれ個別のトークンを受け取ります。 |
| **Docker** | コンテナで運用したいホスト | ノードを作成し、下記のとおり Docker Compose で Agent イメージを起動します。 |

管理画面に表示されるコマンドは次のような形です。トークンは対話的に読み取られるため、シェル履歴には残りません。

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' --interval 5
```

インストーラは systemd / OpenRC と glibc / musl を自動で判別します。数秒後にノードがオンラインになります。

**Docker**：対応するリリースタグの [`deploy/agent/compose.yml`](deploy/agent/compose.yml) を専用ディレクトリに置き、同じ場所に
パーミッション 0600 の `agent.env` を作成します。

```dotenv
ROMI_SERVER=https://hub.example.com
ROMI_TOKEN=<ノードのトークン>
ROMI_INTERVAL=5
```

```sh
docker compose up -d
```

コンテナは読み取り専用のホストビューを通じてホストのメトリクスを読み取り、非特権ユーザーで動作し、Docker ソケットは不要です。

## アップグレードとバックアップ

1. **Data** ページでバックアップをダウンロードし、Hub ホスト以外の場所に保存します。
2. 新しいリリースを検証・展開し、前回と同じオプションでそのインストーラを実行します。

   ```sh
   sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
   ```

3. Agent をアップグレードするには、そのノードのトークンを用意して管理画面のコマンドを再実行します。Agent は自動更新しません。

ロールバックは、旧リリースを再インストールしてアップグレード前のバックアップを復元する方法のみです。`current` シンボリックリンクを
手で戻しても動きません。稼働中のデータベースファイルを直接コピーせず、**Data** ページのバックアップを使ってください。

## トラブルシューティング

| 症状 | 確認事項 |
| --- | --- |
| ドメインが 502 を返す | Hub ホストで `curl -fsS http://127.0.0.1:28080/healthz` |
| 管理画面は開くがノードを追加できない | HTTPS ドメイン経由で開いているか。プロキシが `Host` を保持し `X-Forwarded-Proto` を渡しているか |
| Agent が接続しない | 名前解決、公開 CA の証明書、トークン、プロキシの WebSocket アップグレード |
| ログ | `sudo journalctl -u romi-hub -n 100` · `sudo journalctl -u romi-agent -n 100` |

アンインストール、Alpine/OpenRC の詳細、ファイル配置は[デプロイ](docs/ja/deployment.md)を参照してください。

## ドキュメント（簡体字中国語）

| トピック | ドキュメント |
| --- | --- |
| インストール、初回ログイン、最初のホスト | [クイックスタート](docs/ja/quick-start.md) |
| ノード、監視、通知、ステータスページ | [利用ガイド](docs/ja/guide.md) |
| プロキシ、サービス、Docker、アップグレード、アンインストール | [デプロイ](docs/ja/deployment.md) |
| すべてのオプション、既定値、上限 | [設定リファレンス](docs/ja/configuration.md) |
| ポート、ログ、インターフェース、CDN、多数のノード | [高度な設定](docs/ja/advanced.md) |
| メトリクス、プラットフォーム、制限 | [機能範囲](docs/ja/requirements.md) |
| 履歴の保持、バックアップと復元 | [ストレージ](docs/ja/storage.md) |
| 認証と資格情報 | [セキュリティ](docs/ja/security-baseline.md) |
| すべてのドキュメント | [ドキュメント一覧](docs/ja/README.md) |

## 開発

ビルドには Linux と C/C++ コンパイラが必要です（DuckDB をソースからビルドします）。Node.js、pnpm、Python のバージョンは
`mise.toml`、Rust は `rust-toolchain.toml` で固定されており、[mise](https://mise.jdx.dev/) でインストールできます。

```sh
make setup        # ロックされたフロントエンド依存と Rust クレートを取得
make check-linux  # ビルド、lint、ユニットテスト、fmt、Clippy、Rust テスト、スクリプト自己テスト
make e2e          # デスクトップ/モバイル Chromium の E2E テスト（事前に pnpm exec playwright install --with-deps chromium）
```

`make dev-server`、`make dev-admin`、`make dev-web` はそれぞれループバックの 9911、5173、5174 番ポートで待ち受けます。

| ディレクトリ | 役割 |
| --- | --- |
| `server/` | Hub：認証、HTTP/WebSocket、DuckDB、通知、Agent 配布 |
| `agent/` | Linux のメトリクス収集、再接続、TCP 監視 |
| `admin/` / `web/` | 管理画面 / 公開ステータスページ |
| `shared/` / `styles/` | 共有コントラクト、フォーマット、ビジュアルルール |
| `deploy/` / `scripts/` / `e2e/` | インストーラ、ビルド検証、リリース、ブラウザテスト |
| `docs/` | 製品・開発ドキュメント（VitePress サイトのソース） |

[開発ガイド](docs/ja/engineering.md)と[テスト](docs/ja/testing.md)を参照してください。

## フィードバックと貢献

- 不具合や要望：[GitHub Issues](https://github.com/DejavuMoe/romi/issues)（テンプレートを使用してください）。
- セキュリティ上の問題：[SECURITY.md](SECURITY.md) に従って非公開で報告してください。
- コードの変更は先に Issue を立ててください。UI の変更にはプロトタイプの確認が必要です。[開発ガイド](docs/ja/engineering.md)を参照してください。

## ライセンス

romi は Dejavu Moe がメンテナンスし、[MIT](LICENSE) ライセンスで公開しています。バイナリに含まれるサードパーティ
コンポーネントとそのライセンスは [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)、概要は
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) にあります。
