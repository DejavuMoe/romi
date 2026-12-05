export type HomeMessages = {
  eyebrow: string
  title: string[]
  copy: string
  start: string
  read: string
  meta: string[]
  topologyTitle: string
  topologyNodes: string
  hubSub: string
  caption: string[]
  usage: { eyebrow: string, title: string }
  features: { title: string, text: string, link: string, anchor: string }[]
  docs: { eyebrow: string, title: string[], text: string }
  links: { title: string, text: string, href: string, root?: boolean }[]
  scope: { text: string, link: string }
}

// Anchors use the explicit ids set on the translated headings; the Simplified
// Chinese page keeps its own heading slugs.
export const homeMessages: Record<string, HomeMessages> = {
  root: {
    eyebrow: '自托管的 Linux 主机监测',
    title: ['多台主机，', '在一处查看。'],
    copy: '查看服务器的资源、流量与在线状态，回看历史，接收离线提醒。一个 Hub、一份数据库，部署在你自己的服务器上。',
    start: '开始安装',
    read: '阅读使用指南',
    meta: ['开源 / MIT', 'Rust · DuckDB', 'Linux x86_64 / ARM64'],
    topologyTitle: 'romi 的工作方式',
    topologyNodes: '多台 Linux 主机运行 Agent',
    hubSub: '实时状态 · 历史 · 通知',
    caption: ['Agent 采集并上报，Hub 保存数据。', '通过浏览器查看状态、管理节点。'],
    usage: { eyebrow: '日常使用', title: '从当前状态，看到历史变化。' },
    features: [
      { title: '资源与流量', text: 'CPU、内存、磁盘和网络速率集中查看。按节点记录累计流量、账期用量与到期日期。', link: '查看节点', anchor: '查看节点与流量' },
      { title: '监测与提醒', text: '从指定主机探测 TCP 延迟与丢包，通过 Telegram 或 Webhook 接收离线、恢复和到期提醒。', link: '配置监测', anchor: '配置监测与通知' },
      { title: '公开状态页', text: '选择需要展示的节点，用卡片或列表分享状态。匿名访客看不到 IP、主机名、备注和凭据。', link: '设置公开范围', anchor: '开放状态页' }
    ],
    docs: { eyebrow: '文档', title: ['按你要做的事，', '找到下一步。'], text: '第一次安装从快速开始读起。已有实例可以直接查看运维与开发参考。' },
    links: [
      { title: '部署与升级', text: 'HTTPS、系统服务、Agent Docker 与升级步骤', href: '/deployment.html' },
      { title: '存储与备份', text: '历史保留、备份格式、恢复与数据库维护', href: '/storage.html' },
      { title: '参与开发', text: '搭建环境、运行检查、提交改动', href: '/engineering.html', root: true }
    ],
    scope: { text: 'romi 专注 Linux 主机监测。Agent 只采集指标和执行 TCP 探测，不提供远程终端或命令执行。', link: '了解功能范围 →' }
  },
  en: {
    eyebrow: 'Self-hosted Linux host monitoring',
    title: ['Many hosts,', 'one place.'],
    copy: 'See server resources, traffic and online status, look back through history, and get notified when a host goes offline. One Hub, one database, on your own server.',
    start: 'Start installing',
    read: 'Read the guide',
    meta: ['Open source / MIT', 'Rust · DuckDB', 'Linux x86_64 / ARM64'],
    topologyTitle: 'How romi works',
    topologyNodes: 'Several Linux hosts running the Agent',
    hubSub: 'Live status · history · notifications',
    caption: ['Agents collect and report; the Hub stores the data.', 'Check status and manage nodes in the browser.'],
    usage: { eyebrow: 'Daily use', title: 'From the current state to the history behind it.' },
    features: [
      { title: 'Resources and traffic', text: 'CPU, memory, disk and network rates in one view. Cumulative traffic, billing-cycle usage and expiry dates are recorded per node.', link: 'View nodes', anchor: 'nodes-and-traffic' },
      { title: 'Checks and alerts', text: 'Probe TCP latency and loss from chosen hosts, and receive offline, recovery and expiry alerts through Telegram or a webhook.', link: 'Set up checks', anchor: 'monitoring-and-notifications' },
      { title: 'Public status page', text: 'Pick the nodes to show and share their status as cards or a list. Anonymous visitors never see IPs, hostnames, notes or credentials.', link: 'Choose what is public', anchor: 'status-page' }
    ],
    docs: { eyebrow: 'Documentation', title: ['Find the next step', 'for what you are doing.'], text: 'Start with the quick start for a first install. If you already run an instance, go straight to the operations and development references.' },
    links: [
      { title: 'Deployment and upgrade', text: 'HTTPS, system services, Agent Docker and upgrade steps', href: '/deployment.html' },
      { title: 'Storage and backup', text: 'History retention, backup format, restore and database maintenance', href: '/storage.html' },
      { title: 'Contributing', text: 'Set up the environment, run checks, submit changes (Simplified Chinese)', href: '/engineering.html', root: true }
    ],
    scope: { text: 'romi focuses on Linux host monitoring. The Agent only collects metrics and runs TCP probes; it offers no remote terminal or command execution.', link: 'Read the scope (Simplified Chinese) →' }
  },
  'zh-TW': {
    eyebrow: '自架的 Linux 主機監控',
    title: ['多台主機，', '一處檢視。'],
    copy: '檢視伺服器的資源、流量與連線狀態，回顧歷史，接收離線通知。一個 Hub、一份資料庫，部署在你自己的伺服器上。',
    start: '開始安裝',
    read: '閱讀使用指南',
    meta: ['開源 / MIT', 'Rust · DuckDB', 'Linux x86_64 / ARM64'],
    topologyTitle: 'romi 的運作方式',
    topologyNodes: '多台 Linux 主機執行 Agent',
    hubSub: '即時狀態 · 歷史 · 通知',
    caption: ['Agent 採集並回報，Hub 儲存資料。', '透過瀏覽器檢視狀態、管理節點。'],
    usage: { eyebrow: '日常使用', title: '從目前狀態，看到歷史變化。' },
    features: [
      { title: '資源與流量', text: 'CPU、記憶體、磁碟與網路速率集中檢視。依節點記錄累計流量、帳期用量與到期日期。', link: '檢視節點', anchor: 'nodes-and-traffic' },
      { title: '監測與通知', text: '從指定主機探測 TCP 延遲與封包遺失，透過 Telegram 或 Webhook 接收離線、恢復與到期通知。', link: '設定監測', anchor: 'monitoring-and-notifications' },
      { title: '公開狀態頁', text: '選擇要顯示的節點，以卡片或清單分享狀態。匿名訪客看不到 IP、主機名稱、備註與憑證。', link: '設定公開範圍', anchor: 'status-page' }
    ],
    docs: { eyebrow: '文件', title: ['依你要做的事，', '找到下一步。'], text: '第一次安裝請從快速開始讀起。已有執行個體可以直接查看維運與開發參考。' },
    links: [
      { title: '部署與升級', text: 'HTTPS、系統服務、Agent Docker 與升級步驟', href: '/deployment.html' },
      { title: '儲存與備份', text: '歷史保留、備份格式、還原與資料庫維護', href: '/storage.html' },
      { title: '參與開發', text: '建置環境、執行檢查、提交變更（簡體中文）', href: '/engineering.html', root: true }
    ],
    scope: { text: 'romi 專注於 Linux 主機監控。Agent 只採集指標並執行 TCP 探測，不提供遠端終端機或指令執行。', link: '了解功能範圍（簡體中文）→' }
  },
  ja: {
    eyebrow: 'セルフホストの Linux ホスト監視',
    title: ['複数のホストを、', '一か所で。'],
    copy: 'サーバーのリソース、トラフィック、オンライン状態を確認し、履歴を振り返り、オフライン通知を受け取れます。Hub とデータベースを 1 つずつ、自分のサーバーに置くだけです。',
    start: 'インストールを始める',
    read: '利用ガイドを読む',
    meta: ['オープンソース / MIT', 'Rust · DuckDB', 'Linux x86_64 / ARM64'],
    topologyTitle: 'romi のしくみ',
    topologyNodes: 'Agent を実行する複数の Linux ホスト',
    hubSub: 'リアルタイム状態 · 履歴 · 通知',
    caption: ['Agent が収集して送信し、Hub がデータを保存します。', 'ブラウザーで状態を確認し、ノードを管理できます。'],
    usage: { eyebrow: '日常の使い方', title: '現在の状態から、履歴の変化まで。' },
    features: [
      { title: 'リソースとトラフィック', text: 'CPU、メモリ、ディスク、ネットワーク速度をまとめて確認できます。ノードごとに累計トラフィック、課金サイクルの使用量、期限日を記録します。', link: 'ノードを見る', anchor: 'nodes-and-traffic' },
      { title: '監視と通知', text: '指定したホストから TCP の遅延とパケットロスを測定し、オフライン、復旧、期限の通知を Telegram または Webhook で受け取れます。', link: '監視を設定する', anchor: 'monitoring-and-notifications' },
      { title: '公開ステータスページ', text: '表示するノードを選び、カードまたは一覧で状態を共有します。匿名の訪問者には IP、ホスト名、メモ、認証情報は表示されません。', link: '公開範囲を設定する', anchor: 'status-page' }
    ],
    docs: { eyebrow: 'ドキュメント', title: ['やりたいことから、', '次の手順を探せます。'], text: '初めてのインストールはクイックスタートから読んでください。すでにインスタンスがある場合は、運用と開発のリファレンスへ進めます。' },
    links: [
      { title: 'デプロイとアップグレード', text: 'HTTPS、システムサービス、Agent Docker、アップグレード手順', href: '/deployment.html' },
      { title: 'ストレージとバックアップ', text: '履歴の保持、バックアップ形式、復元、データベースのメンテナンス', href: '/storage.html' },
      { title: '開発に参加する', text: '環境構築、チェックの実行、変更の提出（簡体字中国語）', href: '/engineering.html', root: true }
    ],
    scope: { text: 'romi は Linux ホスト監視に特化しています。Agent はメトリクスの収集と TCP プローブだけを行い、リモートターミナルやコマンド実行は提供しません。', link: '機能の範囲を見る（簡体字中国語）→' }
  }
}
