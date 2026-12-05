# クイックスタート

このページでは、リリースパッケージから Hub をインストールし、最初の Linux ホストを接続します。既存のインスタンスのアップグレードやその他のインストール方法は[デプロイとアップグレード](deployment.md)を参照してください。

## 準備

- Hub を動かす x86_64 または ARM64 の Linux ホスト。systemd を使い、glibc 2.36 以上（Debian 12+、Ubuntu 24.04+ など）で、メモリは 1 GiB から始めることをお勧めします。
  Hub は Alpine などの musl 系や OpenRC 系のシステムでは動作しません。監視対象の Alpine ホストには Agent だけをインストールします。
- そのホストに名前解決されるドメインと、公開 CA が発行した証明書（Let's Encrypt など）。Agent は公開 CA のみを信頼します。管理画面も HTTPS ドメインでしかノードの追加を許可しません。
- リバースプロキシ。以下では Nginx を例にします。Hub はループバックアドレスでのみ待ち受けるため、そのポートをインターネットに直接公開しないでください。
- `curl` と `sha256sum`。出所を検証する場合は [GitHub CLI](https://cli.github.com/) も必要です。

## 1. ダウンロードと検証

[Releases](https://github.com/DejavuMoe/romi/releases) でバージョンと CPU を選びます。Hub には GNU アーカイブしかありません。x86_64 を例に、`vX.Y.Z` を実際のバージョンに置き換えてください。

```sh
gh release download vX.Y.Z --repo DejavuMoe/romi \
  --pattern 'romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz' \
  --pattern 'SHA256SUMS-x86_64-unknown-linux-gnu'
gh attestation verify romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz --repo DejavuMoe/romi
sha256sum --check --ignore-missing SHA256SUMS-x86_64-unknown-linux-gnu
```

ARM64 では `aarch64-unknown-linux-gnu` を選びます。

## 2. Hub のインストール

```sh
mkdir romi-hub
tar -xzf romi-hub-vX.Y.Z-x86_64-unknown-linux-gnu.tar.gz -C romi-hub
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com
```

`--site` はユーザーが管理画面を開くアドレスで、`https://` とドメインです。IP、localhost、パスは使えません。インストーラは `romi` サービスアカウントを作成して systemd サービスをインストールし、`/healthz` が正常を返すまで待ってから終了します。

## 3. HTTPS リバースプロキシの設定

ドメインの 443 番ポートを `127.0.0.1:28080` にプロキシし、`Host` を保持し、`X-Forwarded-Proto` と `X-Forwarded-For` を渡し、WebSocket のアップグレードと 8 MiB 以上のリクエストボディを許可します。
Nginx の完全な設定と要件は[デプロイ · リバースプロキシ](deployment.md#reverse-proxy)を参照してください。

## 4. ログイン

`https://hub.example.com/admin/` を開きます。アカウントは `admin` で、最初のパスワードは Hub ホストで読み取ります。

```sh
sudo cat /var/lib/romi/bootstrap-password
```

ログイン後、**Security** ページでパスワードを変更すると、Hub はこのファイルをただちに削除します。

## 5. 最初のホストを接続する

**Nodes** ページで **Add node** を選びます。作成するとインストールダイアログが表示され、インストールコマンドと、一度しか表示されないノードのトークンが示されます。
監視したいホストでそのコマンドを実行し、プロンプトに従ってトークンを入力します。数秒後にノードがオンラインと表示されます。

複数のホストを一度に接続する場合は、**Bulk registration** で 1 時間の登録受付期間を開き、各ホストが同じコマンドでそれぞれのトークンを取得します。

## 次のステップ

[日常の使い方](guide.md)に従って、監視、通知、公開範囲を設定します。

- 公開ステータスページは既定で無効です。**Settings** で公開し、既定のカードビューまたはリストビューを選びます。
- **Alerts** で Telegram または Webhook を設定し、ノードごとにオフライン通知を有効にします。
- **Data** でバックアップを 1 回ダウンロードします。アップグレード前にも先にバックアップを取ってください。[デプロイ · アップグレードとバックアップ](deployment.md#upgrade-and-backup)を参照してください。
- ポートの変更、トラフィックインターフェースの選択、レポート間隔の調整、CDN の利用が必要な場合は[よくある調整](deployment.md#common-adjustments)を、全オプションは[設定リファレンス](configuration.md)を参照してください。
- 問題が起きたら、まず[デプロイ](deployment.md)を確認し、そのうえで [Issues](https://github.com/DejavuMoe/romi/issues) に報告してください。セキュリティ上の問題は[セキュリティポリシー](https://github.com/DejavuMoe/romi/blob/master/SECURITY.md)を参照してください。
