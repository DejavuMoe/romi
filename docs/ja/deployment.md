# デプロイとアップグレード

このページでは、Hub と Agent のインストール方法、ファイルの配置、リバースプロキシ、アップグレード、アンインストール、トラブルシューティングを説明します。初めてのインストールは[クイックスタート](quick-start.md)から始めてください。
オプションの全一覧は[設定リファレンス](configuration.md)、既定のインストール以外の調整は[よくある調整](#common-adjustments)を参照してください。

## 対応環境

| コンポーネント | システム | 提供形態 |
| --- | --- | --- |
| Hub | glibc 2.36 以上で、init に systemd を使う Linux（Debian 12+ など）。システムの libstdc++ が必要 | GNU ビルドのリリースパッケージのみ。Docker イメージはありません |
| Agent | systemd（Debian など）または OpenRC（Alpine）の Linux | GNU ビルドと静的リンクの musl ビルド。[Docker イメージ](#agent-docker)もあります |

- Alpine などの musl 系や OpenRC 系のシステムでは Hub を実行できません。インストーラは systemd のないホストではエラーで終了します。
- Hub と Agent はそれぞれ独立した非 root アカウントで実行します。Hub はループバックでのみ待ち受け、外部向けの HTTPS はリバースプロキシで終端します。
- ネイティブインストールには shell、curl、sha256sum、システムアカウント管理ツールが必要です。
- Agent インストーラは `--init auto|systemd|openrc` に対応しています。プラットフォームマトリクスと成果物は[リリース](../release.md)を参照してください。
- 可変の master ソースから `curl | sh` を実行するインストール手順は提供していません。

## インストール元と検証

Hub はリリースパッケージからインストールし、Agent は自分の Hub からインストールします。両者では出所の検証方法が異なります。

### Hub のインストール

1. GitHub Release から不変の release アセットをダウンロードします。
2. [リリース](../release.md)に従って attestation と `SHA256SUMS` を検証します。
3. 空のディレクトリで `romi-hub-vX.Y.Z-<target>.tar.gz` を展開します。
4. 展開したディレクトリで、romi 付属の Hub インストーラ `deploy/hub/install.sh --site https://hub.example.com` を実行します。コマンド例は[クイックスタート](quick-start.md)を参照してください。

インストーラはソースやバイナリをダウンロードせず、attestation や `SHA256SUMS` の検証も自分では行いません。`release.json`（Hub コンポーネント、公開リリース、バージョン、target）を確認し、2 つのバイナリの `--version` を実行します。release candidate とローカルスナップショットは拒否されます。
`--site` は `https://` とドメイン（ポート付き可）でなければならず、IP、localhost、パス、クエリ、userinfo は使えません。
Hub は既定で `127.0.0.1:28080` で待ち受けます。`--port` で変更できます（Nginx の `proxy_pass` も合わせて変更してください）。
`--no-start` を付けると Hub を起動しません。すでに稼働中のシステムでは、インストーラはそれでも先に Hub を停止してから `current` を切り替えるため、その後は手動で `systemctl start romi-hub` を実行する必要があります。

### Agent の接続

Hub のインストールに成功し、組み込みの Agent 配布を設定した後は、次の流れになります。

1. 管理者が管理画面でノードを作成するか、短期の登録受付期間を開きます。
2. ノードは**信頼できる Hub の HTTPS ドメイン**から `/install.sh` をダウンロードします。
3. インストーラは同じ Hub から、バージョンが正確に一致する Agent を取得します。
4. ローカルでサイズと SHA-256 を検証し、`/opt/romi/agent/releases/` 以下の一時コピーで `romi-agent --version` を実行して自己チェックします
   （noexec でマウントされていることが多い `/tmp` では実行しません）。失敗した場合はバイナリまたは shell のエラー出力を残し、glibc が古い、noexec や権限拒否、インタプリタがないといった原因を示します。
5. 対象システムに応じて systemd または OpenRC のサービスをインストールし、Agent は同じ Hub に接続します。

この手順で真正性を保証するのは **Hub の HTTPS 証明書とドメイン**です。Hub が返す SHA-256 は、転送とインストールされたものが一致していることを証明しますが、
バイナリと同じ Hub から来るため、独立した第三者の署名ではありません。

## ファイルシステムのレイアウト {#filesystem-layout}

```text
/opt/romi/
    hub/                        # Hub インストーラが管理
        releases/
            <version>/
                romi-hub
                romi-agent
                VERSION
                release.json
        current -> releases/<version>/
    agent/                      # Agent インストーラが管理
        releases/
            <version>/
                romi-agent
                VERSION
                release.json
        current -> releases/<version>/
/var/lib/romi/
    romi.duckdb                 # ほかに romi.duckdb.wal と romi.duckdb.lock があります。ストレージを参照
    GeoLite2-Country.mmdb      # 任意。バックグラウンドでダウンロード
    tmp/                        # 0700。Hub 専用の DuckDB 一時ディレクトリ
    bootstrap-password          # 初回起動時に生成、0600
    distribution/
        <version>/
            romi-agent          # ローカルのターゲット、0640 root:romi
            distribution.json   # 0640 root:romi
            <target>/           # 残りのターゲットごとに 1 ディレクトリ（0750）、ファイルは 0640、すべて root:romi
                romi-agent
                distribution.json
/etc/romi/
    hub.env                     # ROMI_SITE、0640 root:romi
    agent.env                   # Agent のアドレス、トークン、間隔。0600
/etc/systemd/system/romi-hub.service
```

ディレクトリの用途は次のとおりです。

- バイナリとバージョンのメタデータは `/opt/romi/<コンポーネント>/releases/<version>/` にあり、読み取り専用で root が管理します。
- Hub と Agent はそれぞれ独立した `releases/` と `current` を持つため、同じマシンに両方をインストールでき、互いに影響せずにアップグレードできます。
- DuckDB、任意の Country データベース、一時ディレクトリ、配布キャッシュは `/var/lib/romi/` にあり、**`/opt` やバージョンディレクトリの中には決して置きません**。
- インストールやアップグレードでデータベースを移動・上書きすることはありません。
- 配布ディレクトリは root が管理し、Hub プロセスは読み取り専用です。
- `/var/lib/romi` は Hub アカウントの所有です。インストーラは root で実行されるとき、その中の `tmp` と `distribution` がシンボリックリンクであるか、ディレクトリでない場合は拒否し、リンクをたどって権限や所有者を変更することはありません。既存の `tmp` はそのまま残ります。
- Agent のサービスアカウントには、動作に必要な最小限の権限のみを与えます。

## サービスアカウントとサービスファイル

Hub は専用のシステムアカウント `romi` を使い、対話シェルはありません。Agent は専用のシステムアカウント `romi-agent` を使い、
同様に対話シェルはありません。どちらにも Linux capabilities は付与されません。

Hub の systemd unit は、release アーカイブ内の `deploy/hub/romi-hub.service.in` から作られます。
Agent は常に `install.sh` に埋め込まれた unit と OpenRC スクリプトを使い、スクリプトのあるディレクトリのテンプレートファイルは読みません。`deploy/agent/romi-agent.service.in` は、埋め込み unit と一致させたレビュー用のコピーです。
systemd では、インストーラはまず新しいバージョンのディレクトリを指す一時コピーに対して `systemd-analyze verify` を実行し（利用可能な場合）、通過した後でインストールします。
インストールのたびに、そのときの引数に従って `hub.env` とサービスファイルを書き直します。

Hub の unit は `127.0.0.1:<--port>`（既定 28080）で待ち受け、次を要求します。

- `EnvironmentFile=-/etc/romi/hub.env`（`ROMI_SITE` を提供）。
- `--bootstrap-password-file /var/lib/romi/bootstrap-password`。
- `--distribution-dir /var/lib/romi/distribution/<version>`。
- `ReadWritePaths=/var/lib/romi`。
- `LimitNOFILE=65536`：オンラインの Agent 1 台ごとに Hub でソケットを 1 つ使うため、
  既定の 1024 ファイルディスクリプタは約 900 台の Agent で使い切られます。Agent が保持する接続は 1 本と最大 64 本のプローブ接続だけなので、システムの既定値のままです。
- `ProtectSystem=strict`、`ProtectHome=yes`、`PrivateTmp=yes`、`NoNewPrivileges=yes`。
- 空の `CapabilityBoundingSet=` / `AmbientCapabilities=`。
- `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK`：`AF_NETLINK` は
  `getifaddrs` やアドレス検出、一部の名前解決の経路に必要なアドレスファミリーであり、任意のネットワークアクセスを許可するものではありません。

Agent の unit は `EnvironmentFile=/etc/romi/agent.env` を使い、`ExecStart` にはサーバーアドレスやトークンを**含めません**。
systemd が root で 0600 の env ファイルを読み、`ROMI_SERVER`、`ROMI_TOKEN`、
`ROMI_INTERVAL` と任意の `ROMI_IFACE` を非 root の Agent プロセスに渡します。Agent の unit は `/proc` を完全に見える状態に保つため、
`ProtectProc=` / `ProcSubset=` を設定せず、`ProtectHome=yes` ではなく `ProtectHome=read-only` を使います。
別マウントの `/home` ファイルシステムが隠れてディスク合計が誤って表示されるのを避けるためです。

## 最初の管理者資格情報 {#first-admin-credential}

ネイティブインストールの Hub は、データベースが新規で `--bootstrap-password-file` が設定されている場合に、次のように動作します。

- エントロピーの高い管理者パスワードを生成します。
- `O_EXCL` と 0600 のパーミッションで、設定されたパスにアトミックに書き込みます。
- パスワードを stdout や journal に書き出すことはありません。
- ログには、資格情報がどこに書き込まれたかだけを記録します。
- 既存の資格情報ファイルは上書きしません。
- 管理者が管理画面でパスワードまたはユーザー名の変更に成功すると、Hub プロセスはそのファイルをただちに削除します（インストーラが削除するのではなく、再インストールも不要です）。ユーザー名だけを変更した場合、パスワードは bootstrap パスワードのままなので、削除される前に控えておいてください。

最初のログインのアカウントは `admin` で、パスワードは `sudo cat /var/lib/romi/bootstrap-password` で読み取ります（ファイルの所有者は `romi`、パーミッションは 0600）。
データベースが新規なのに古い資格情報ファイルが残っている場合、Hub は起動を拒否します。データベースを作り直す前に、残っているそのファイルを削除してください。

このオプションが設定されていない場合（開発用）、Hub は端末にワンタイムパスワードを一度だけ表示します。ネイティブインストーラは常にこのオプションを設定します。

## ヘルスチェック

Hub は認証不要の軽量なエンドポイントを提供します。

```text
GET /healthz
```

- 正常：`200 {"status":"ok"}`
- ストレージが閉じている／利用不可：`503 {"status":"unavailable"}`

このエンドポイントは `SELECT 1` を 1 回実行し、writer キューが引き続き処理を受け付けていることを確認するだけです。テレメトリのスキャン、設定の読み取り、
ビルド情報や資格情報の返却は行いません。インストーラは `systemctl start` の終了コードを成功とは見なさず、このエンドポイントをポーリングします。

## リバースプロキシ（Nginx） {#reverse-proxy}

Hub はループバックアドレスでのみ待ち受けるため、外部からは TLS リバースプロキシ経由でアクセスする必要があります。Hub のポートを直接インターネットから到達可能にしてはいけません。そうすると
クライアントがプロキシを迂回して `X-Forwarded-Proto` と `Host` を偽装できてしまいます。

Nginx の主要な設定は次のとおりです。

```nginx
server {
    listen 443 ssl http2;
    server_name hub.example.com;

    ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;

    # ブラウザは 1 チャンクあたり 4 MiB をアップロードします。Hub の 1 リクエストの上限は 8 MiB なので、ここでは余裕を持たせます。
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

要件は次のとおりです。

- `Host` を保持する必要があります（`proxy_set_header Host $host`）。そうしないと Hub にはプロキシのアップストリームアドレスが見え、ノードの追加、一括登録、Agent の登録がいずれも拒否されます（403）。
- `X-Forwarded-Proto` を渡す場合、最初の項目は `https` でなければなりません。渡さない場合は `--site` のスキームで判断します。
- `X-Forwarded-For` を渡す必要があります。また、プロキシは自身が観測したクライアントアドレスを末尾に追加するか、ヘッダー全体を上書きしなければなりません（Nginx では `$proxy_add_x_forwarded_for` または `$remote_addr`、Caddy の `reverse_proxy` は既定のままで構いません）。Hub はピアがループバックアドレスのときだけこのヘッダーを信頼し、最後のヘッダー行の最後の項目を採用して、送信元ごと（IPv6 は /64 単位）の匿名リアルタイム接続クォータとログイン・登録のレート制限に使います。クライアントが付けたヘッダーをそのまま転送すると、呼び出し元がレート制限の識別子を自由に選べてしまいます。ヘッダーがない場合は、すべての訪問者が 127.0.0.1 のクォータを共有します。
- オンラインの Agent 1 台ごとに Nginx で 2 本の接続（クライアント側とアップストリーム側）を使います。`worker_processes` と `worker_connections` の積は、ノード数の 2 倍にブラウザ接続を加えた数より大きくする必要があります。
  ノードが多い場合は `worker_rlimit_nofile` も同時に引き上げてください（Debian の既定設定の `worker_connections 768` は worker ごとの上限です）。
- WebSocket のアップグレードに対応し、十分に長いアイドルタイムアウトを設定する必要があります（`proxy_read_timeout 300s` は保守的な出発点です）。
- バックアップのアップロードのため、少なくとも 8 MiB の単一リクエストボディを許可する必要があります。
- `/api/`、`/install.sh`、`/agent/`、WebSocket、通常のページをすべて対象にするため、追加の location ホワイトリストは不要です。
- Agent はバイナリに組み込まれた公開 Web PKI のルート証明書のみを信頼します（[セキュリティ境界](security-baseline.md)を参照）。Hub のドメインには公開 CA が発行した証明書を使う必要があります。

Cloudflare などの CDN を使う場合は、TLS 検証と Host のセマンティクスを変えずに、Nginx の realip（`set_real_ip_from`、`real_ip_header`）でクライアントアドレスを復元してください。そうしないと `X-Forwarded-For` の最後の項目が CDN エッジのアドレスになります。CDN がオリジンへ HTTP でアクセスする場合、`$scheme` は `http` になり、ノードの追加とインストールは拒否されます。CDN は必須ではありません。

## Agent のインストールと更新

永続トークンモード（管理画面の既定コマンド。`--interval` には管理画面に保存されたレポート間隔が入ります）：

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' --interval 5
```

インストーラはトークンを対話的に読み取り、コマンドラインや shell 履歴には残しません。既定のトラフィックインターフェースの判定を上書きしたい場合は、
`--iface 'eth1'`（指定したインターフェースのみ集計）または `--iface '-eth0'`（既定の集合からインターフェースを除外）を追加できます。このポリシーは
`ROMI_IFACE` として保存されます。以後の通常のアップグレードで `--iface` を指定しなかった場合は自動的に保持され、明示的に `--iface ''` を指定したときだけ既定の判定に戻ります。

インストーラはホストの libc に応じて Agent のビルドを選びます。glibc が 2.36 以上（GNU ビルドのリリース基準。[リリース](../release.md)を参照）なら GNU ビルドを、
glibc がそれより古い、glibc が検出できない、またはホストが Alpine の場合は静的リンクの musl ビルドをインストールし、その旨を 1 行表示します。バージョンは `getconf GNU_LIBC_VERSION` から取得し、
使えない場合は `ldd --version` から取得します。`--libc gnu` または `--libc musl` を明示した場合は検出を行いません。

インストール完了後の状態は次のとおりです。

- `/etc/romi/agent.env` は `0600` です。
- `/opt/romi/agent/releases/<version>/romi-agent` は root が管理するバージョン付きバイナリです。
- `/opt/romi/agent/current` は新しいバージョンへアトミックに切り替わり、Hub の `current` とは独立しています。
- service は `EnvironmentFile` を通じてトークンを渡します。
- 古いバージョンのディレクトリは残ります。

サービスの起動後、インストーラは Agent のログから Hub に接続できたかを確認します。接続できた場合は `is active and connected to <Hub>` を出力し、15 秒以内に接続できなかった場合は警告と Agent が記録した理由（トークンの拒否、到達できないアドレスなど）を出力します。Agent は再試行を続け、インストーラは 0 で終了します。

一括登録の受付期間モード：

```sh
tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT \
  && curl -fsSL 'https://hub.example.com/install.sh' -o "$tmp" \
  && sudo sh "$tmp" --server 'https://hub.example.com' \
       --register-key '<short-lived-key>'
```

登録キーは 1 時間の受付期間内に最大 100 台のノードが使用でき、登録のたびにそれぞれ個別の長期トークンと交換されます。短期キーは自動化コマンドや shell 履歴に現れますが、長期トークンは
保護された env ファイルにのみ書き込まれ、表示されません。インストーラは登録時にリクエストとともにホスト名を送信しますが、Hub はそれを名前には使いません。新しいノードは既定で公開、
名前はランダムな `node-` に小文字の英字または数字 6 文字を付けたものです。ホスト名は Agent の接続後に報告され、管理画面でのみ表示されます。

key は、ホスト上のインストール手順がすべて成功した後に交換されます。途中で失敗しても、トークンのないノードが Hub に残ることはありません。`agent.env` に同じ Hub のトークンがすでにある場合、`--register-key` で再実行しても既存のノードが維持されます。key は消費されず、ノードも追加されません。このホストを新しいノードとして登録するには、先に `/etc/romi/agent.env` を削除してください。

更新は明示的な運用操作です。インストーラを再実行し、そのノードの永続トークンをもう一度指定します（対話入力または `--token-stdin`）。インストーラは
`agent.env` にある古いトークンを再利用しません。トークンを紛失した場合は管理画面でトークンをローテーションすると、古い接続は切断されます。`--interval` を指定しない場合、レポート間隔は既定の 5 秒に戻り（範囲は[設定リファレンス · レポート間隔](configuration.md#report-interval)を参照）、`--iface` は保持されます。
romi は自己更新、Hub 起点のリモート更新、リモートコマンド実行を実装していません。

## アップグレードとバックアップ {#upgrade-and-backup}

アップグレードの前に、管理画面の **Data** ページでアプリケーションバックアップを取り、次に**新しい release の展開ディレクトリ**でインストーラを実行します。最初のインストール時の `--port` も繰り返し指定してください。

```sh
sudo sh deploy/hub/install.sh --site https://hub.example.com
```

インストーラは、新しい release の検証、新しいバージョンディレクトリと配布ディレクトリのインストール、`hub.env` とサービスファイルの書き直し（`--distribution-dir` は新しいバージョンを指します）、Hub の停止、`current` のアトミックな切り替えを順に行い、
その後に起動して `/healthz` をポーリングします。起動に失敗しても自動ではロールバックしません。

`current` を旧バージョンに戻すだけではロールバックできません。旧 Hub は、配布ディレクトリのバージョンが自身と一致しないため起動を拒否し、データベースの schema がすでにマイグレーションされている場合もそのデータベースを開けません（[ストレージ](storage.md)を参照）。
旧バージョンに戻すには、旧 release のインストーラで再インストールし、アップグレード前のアプリケーションバックアップを復元する必要があります。

v0.2.0 から v0.3.0 へのアップグレードでは、エンジンが DuckDB 1.5.5 から 2.0.1 に、schema が 3 から 4 に移行します。新しい Hub は元のデータベースをそのまま開いて使い続けます。
アップグレード後のデータベースも、v0.3.0 でエクスポートしたバックアップも、v0.2.0 には渡せません。schema 4 は拒否され、バックアップの復元やメンテナンスによる圧縮の後でもファイルは DuckDB 2.0 形式のままです（[ストレージ](storage.md#engine-upgrade-and-file-format)を参照）。
そのため、アップグレード前に**必ず**管理画面の **Data** ページでバックアップをダウンロードし、Hub ホスト以外の場所に保存してください。ロールバックするときは v0.2.0 のインストーラで再インストールし、v0.2.0 でこのアップグレード前のバックアップを復元します。
アップグレード後に書き込まれたデータは v0.2.0 に持ち帰れません。

Alpine（musl ビルド）や OpenRC で動いていた Hub は、その場でアップグレードできません。glibc 2.36+ の systemd ホストに新しいバージョンをインストールし、旧 Hub のアプリケーションバックアップを復元してください。

バックアップには romi の整合性バックアップインターフェース（管理画面の **Data** ページまたは API）を使う必要があります。
稼働中の DuckDB ファイル、WAL、spill ディレクトリを直接コピーしないでください。release ディレクトリのバージョン管理は、データベースの安全性とは無関係です。

## 配布の状態と設定 {#distribution-state-and-config}

有効になるのは、Hub 起動時に有効な `--distribution-dir` が設定されている場合のみです。

- `GET /install.sh`
- `GET /api/agent/distribution`
- `GET /agent/vX.Y.Z/<target>`

未設定の場合、これらのルートは 503 を返します。バージョン番号のない `/agent/<target>` は、配布が設定されている場合に 404 を返します。起動時にはローカル配布のバージョン、ターゲット、アーキテクチャ、ファイル名、サイズ、
SHA-256、およびターゲット CPU に対応する ELF アーキテクチャ（x86-64/aarch64）を検証します。いずれか 1 つでも一致しなければ、Hub は未検証のファイルを提供せずに起動を拒否します。
Hub が Agent を取得するために GitHub にアクセスすることはありません。

## Alpine / OpenRC {#alpine-openrc}

Hub は Alpine では動作しません。Alpine ホストに curl、ca-certificates、OpenRC をインストールした後、バックグラウンドで生成される Agent のインストール手順を使います。
インストールスクリプトは Alpine と CPU を自動で識別して静的 musl ビルドをインストールします。`--init openrc` を明示的に付けることもできます。
OpenRC サービスは supervise-daemon が管理し、romi-agent アカウントで動作します。トークンはパーミッション 0600 の
設定ファイルからリテラルとして読み取られ、shell スクリプトとして実行されることも、プロセスのコマンドラインに載ることもありません。
ログは `/var/log/romi-agent.log` でパーミッションは 0600 です。運用ではシステムのログローテーションを設定してください。
サービスは default runlevel に追加され、`rc-service romi-agent restart/stop` でライフサイクルを管理します。

## Agent Docker（Linux ホスト） {#agent-docker}

イメージは GHCR で公開されており、同じタグに x86_64 と ARM64 が含まれます。プルする前に出所を検証できます。

```sh
gh attestation verify oci://ghcr.io/dejavumoe/romi-agent:X.Y.Z --repo DejavuMoe/romi
docker pull ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

GHCR にアクセスできない場合は、リリースアセットの `romi-agent-vX.Y.Z-docker-<arch>.tar.gz`（`<arch>` は `x86_64` または `aarch64`）をダウンロードして検証し、
`docker load --input <アーカイブ>` でインポートしてから、`docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z` を実行します。

`compose.yml` は、リリースタグに対応するソースの `deploy/agent/compose.yml` から取得します。専用のディレクトリに置き、同じディレクトリに `agent.env`（パーミッション 0600）を作成します。

```dotenv
ROMI_SERVER=https://hub.example.com
ROMI_TOKEN=<node-token>
ROMI_INTERVAL=5
```

`docker compose up -d` を実行します。`image:` は特定のバージョンタグに固定し、`latest` には追従しません。
アップグレード時はこれを新しいバージョンに変更し、プルしてコンテナを再作成します。

host network/PID/UTS と `/:/host:ro` は、ホストの実際のメトリクスを読み取るために使います。コンテナは UID 65534 で、ルートファイルシステムは読み取り専用、
capabilities はすべて削除され、no-new-privileges は有効で、既定でメモリ制限は 64 MiB、PID 制限は 32 です。
privileged や Docker socket は不要です。これらのホストビューを外すと、収集結果はホスト全体のメトリクスを表さなくなります。
Docker Desktop のホストビューはその Linux VM であり、Windows/macOS の物理ホストを表すものではありません。
コンテナの起動後にホストで追加または解除されたマウントは、コンテナの `/host` には現れないため、ディスクの合計が不正確になります。マウントを変更した後は `docker compose restart` を実行してください。

## アンインストール

romi はアンインストールスクリプトを提供していません。以下のコマンドを root で実行し、インストーラが作成したものを 1 つずつ削除します。同じマシンに Hub と Agent の両方をインストールしている場合、
両者が共用する `/opt/romi` と `/etc/romi` は、最後のコンポーネントをアンインストールするときまで残します。

### Agent のアンインストール

まず管理画面でそのノードを削除します。Hub はそのノードの接続を切断し、ノードのレコード（トークンもこれにより無効になります）と、そのノードのメトリクス、トラフィック、プローブの履歴を削除します。
Agent はノード上にデータを保存せず、データディレクトリもありません。

systemd：

```sh
systemctl disable --now romi-agent.service
rm -f /etc/systemd/system/romi-agent.service
systemctl daemon-reload
```

OpenRC：

```sh
rc-service romi-agent stop
rc-update del romi-agent default
rm -f /etc/init.d/romi-agent /var/log/romi-agent.log
```

続いてファイルとアカウントを削除します。

```sh
rm -rf /opt/romi/agent            # すべてのバージョンディレクトリと current
rm -f /etc/romi/agent.env         # アドレス、トークン、間隔
userdel romi-agent                # Alpine：deluser romi-agent
getent group romi-agent >/dev/null && groupdel romi-agent   # Alpine：delgroup romi-agent
```

アカウントのホームディレクトリ `/var/lib/romi-agent` は登録されている値にすぎず、インストーラは作成しません。Docker デプロイの場合は、compose ディレクトリで `docker compose down` を実行し、
そのディレクトリ（`agent.env` を含む）とイメージを削除するだけです。

### Hub のアンインストール

`/var/lib/romi` には、データベース（`romi.duckdb` とその `.wal`、`.lock`）、任意の Country データベース、DuckDB の一時ディレクトリ `tmp/`、
Agent 配布キャッシュ `distribution/`、まだ削除されていない `bootstrap-password` が入っています。履歴を残したい場合は、先に管理画面の **Data** ページでアプリケーションバックアップをダウンロードしてください。
データベース自体を残すには、Hub を停止した後でディレクトリ全体をコピーするしかありません。

```sh
systemctl disable --now romi-hub.service
rm -f /etc/systemd/system/romi-hub.service
systemctl daemon-reload
rm -rf /opt/romi/hub              # すべてのバージョンディレクトリ（同梱の romi-agent を含む）と current
rm -f /etc/romi/hub.env
rm -rf /var/lib/romi              # データ：残す場合はこの行と以下の 2 行を飛ばす
userdel romi
getent group romi >/dev/null && groupdel romi
```

`/var/lib/romi` を残す場合は、`romi` アカウントとグループも残してください。データベースなどのファイルはこのアカウントの所有物であり、再インストールではディレクトリ自体と新規作成する `tmp` の所有者を `romi` に戻すだけで、
既存ファイルの所有者は変更しません。新しく作った同名のアカウントに置き換えると、Hub がデータベースを開けなくなる可能性があります。
あわせて、リバースプロキシにある Hub 向けのサイト設定も削除してください。

### 共用ディレクトリ

両方のコンポーネントをアンインストールした後、共用ディレクトリを削除します。

```sh
rmdir /opt/romi
rm -rf /etc/romi
```

Hub だけをアンインストールして Agent を残す場合、`/etc/romi` は Hub インストーラが設定した `root:romi`、0750 のままなので、`chown root:root /etc/romi` を実行できます。
Agent は root として `agent.env` を読むため、このグループには依存しません。

## よくある調整 {#common-adjustments}

### Hub のポートを変更する

Hub は既定で `127.0.0.1:28080` で待ち受けます。ポートを変えるときはインストーラを再実行し、リバースプロキシのアップストリームも同じポートに変更します。

```sh
sudo sh romi-hub/deploy/hub/install.sh --site https://hub.example.com --port 28090
```

以後のアップグレードでは毎回同じ `--port` を指定してください。指定しないと 28080 に戻ります。

### ログレベルを調整する

ログは環境変数 `ROMI_LOG` で制御します。既定値は `romi_hub=info,tower_http=warn` です。`hub.env` とサービスファイルはインストーラに書き直されるため、この設定は systemd の drop-in に保存します。

```sh
sudo systemctl edit romi-hub
```

次の内容を書き込んで保存し、`sudo systemctl restart romi-hub` を実行します。

```ini
[Service]
Environment=ROMI_LOG=romi_hub=debug,tower_http=info
```

調査が終わったらこの設定を削除して再起動し、既定のレベルに戻します。

### Agent を無人でインストールする

管理画面が表示するコマンドは、端末でトークンを尋ねます。スクリプト化したデプロイには 2 つの方法があります。

- **一括登録**：**Nodes** ページで 1 時間の登録受付期間を開き、すべてのホストが `--register-key` 付きの同じコマンドを実行して、それぞれトークンを取得します。
- **標準入力からトークンを渡す**：トークンはコマンドラインにも shell 履歴にも残りません。

  ```sh
  printf '%s\n' "$ROMI_TOKEN" | sudo sh "$tmp" --server 'https://hub.example.com' --token-stdin
  ```

### 同じホストに Hub と Agent をインストールする

Hub と Agent はそれぞれ独立したバージョンディレクトリとサービスを持つため、同じホストにインストールでき、互いに影響せずにアップグレードできます。Hub のインストール後は、通常のノードと同じように管理画面でノードを追加し、インストールコマンドを実行してください。

### GHCR にアクセスできない場合の Docker

リリースアセットから `romi-agent-vX.Y.Z-docker-<arch>.tar.gz` をダウンロードして検証し、イメージをインポートします。

```sh
docker load --input romi-agent-vX.Y.Z-docker-x86_64.tar.gz
docker tag romi-agent:X.Y.Z ghcr.io/dejavumoe/romi-agent:X.Y.Z
```

その後は通常どおり `compose.yml` を使います。[Agent Docker](#agent-docker)を参照してください。

### 多数のノードを接続する

- **リバースプロキシの接続数**：オンラインの Agent 1 台につき Nginx の接続を 2 つ使います。調整方法は[リバースプロキシ](#reverse-proxy)を参照してください。
- **Hub のファイルディスクリプタ**：サービスファイルですでに `LimitNOFILE=65536` が設定されているため、調整は不要です。
- **メモリ**：1 GiB から始め、履歴の規模と実測に応じて調整することをお勧めします。データベースのメンテナンスやノードの削除ではメモリが一時的に増えます。[ストレージ · メンテナンス](storage.md#maintenance)を参照してください。

ネイティブインストーラは `--db-memory` と `--db-threads` を提供していません。手動で編集したサービスファイルと `hub.env` は、次回のインストール時に上書きされます。エンジンの既定値は[ストレージ · ファイルと起動](storage.md#files-and-startup)を参照してください。
接続数と同時実行数の上限は[アーキテクチャ](../architecture.md)、容量の測定方法は[キャパシティベンチマーク](../bench.md)を参照してください。

## トラブルシューティング {#troubleshooting}

まず Hub サービス、リバースプロキシ、Agent の 3 か所の接続を切り分け、該当するログを確認します。

| 症状 | 確認事項 |
| --- | --- |
| ドメインが 502 を返す | Hub ホストで `curl -fsS http://127.0.0.1:28080/healthz` を実行します。カスタムポートを使っている場合は、コマンドとプロキシ設定も合わせて変更してください |
| 管理画面は開くがノードを追加できない | ブラウザのアドレスが HTTPS ドメインか、プロキシが `Host` を保持し `X-Forwarded-Proto` を渡しているかを確認します |
| インストールコマンドが使えない、または 503 を返す | Hub の起動引数の `--distribution-dir` を確認します。配布ファイルは Hub のバージョンと一致している必要があります |
| Agent がずっと接続しない | ノードから Hub へのネットワーク、名前解決、公開 CA の証明書、トークン、WebSocket のプロキシ設定を確認します |
| WebSocket が頻繁に切断される | プロキシのアップグレードヘッダーと読み取りタイムアウトを確認し、Hub や Agent のサービスが繰り返し再起動していないことを確かめます |
| 復元が拒否される | エラーに従って、バックアップの形式、バージョン、サイズ、ディスク空き容量を確認します。制限は[ストレージ](storage.md#backup-format-and-limits)を参照してください |

systemd のデプロイでは、最近のサービスログを確認できます。

```sh
sudo journalctl -u romi-hub -n 100 --no-pager
sudo journalctl -u romi-agent -n 100 --no-pager
```

OpenRC 上の Agent は `rc-service romi-agent status` でサービスを確認し、ログの場所は [Alpine / OpenRC](#alpine-openrc) を参照してください。問題を報告する前に、ログからトークン、登録キー、その他の資格情報を取り除いてください。
