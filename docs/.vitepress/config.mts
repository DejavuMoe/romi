import { defineConfig, type DefaultTheme } from 'vitepress'

type Messages = {
  lang: string
  label: string
  description: string
  nav: { guide: string, reference: string, development: string, project: string }
  groups: { guide: string, reference: string, development: string, project: string }
  pages: Record<string, string>
  // Appended to links that lead to a page only available in Simplified Chinese.
  zhOnly: string
  footer: string
  ui: Partial<DefaultTheme.Config> & { editLinkText: string, searchButton: string, searchModal: DefaultTheme.ModalTranslations }
}

// Simplified Chinese is the source language and lives at the site root. English,
// Traditional Chinese and Japanese translate only the operator and legal pages,
// under /en/, /zh-TW/ and /ja/ with the same paths; theme/index.ts keeps the
// language switcher off pages that have no translation.
const locales: Record<string, Messages> = {
  root: {
    lang: 'zh-CN',
    label: '简体中文',
    description: 'romi：自托管的 Linux 主机监测。安装、运维与开发文档。',
    nav: { guide: '指南', reference: '参考', development: '开发', project: '项目' },
    groups: { guide: '使用指南', reference: '运行参考', development: '参与开发', project: '项目' },
    pages: {
      intro: '介绍', quickStart: '快速开始', guide: '日常使用', deployment: '部署与升级',
      configuration: '配置参考', requirements: '功能范围', domain: '节点、流量与告警', storage: '存储、备份与恢复', security: '安全',
      engineering: '开发指南', testing: '测试', architecture: '运行架构', bench: '性能测试',
      uiCapabilities: '界面能力', constraints: '界面约束',
      release: '发布流程', readiness: '验证记录', legal: '许可与标志'
    },
    zhOnly: '',
    footer: 'romi · Linux 主机监测 · MIT License',
    ui: {
      editLinkText: '在 GitHub 上编辑此页',
      searchButton: '搜索文档',
      searchModal: {
        displayDetails: '显示详细列表', resetButtonTitle: '重置搜索', backButtonTitle: '关闭搜索', noResultsText: '没有匹配文档',
        footer: {
          selectText: '选择', selectKeyAriaLabel: '回车', navigateText: '导航', navigateUpKeyAriaLabel: '上箭头',
          navigateDownKeyAriaLabel: '下箭头', closeText: '关闭', closeKeyAriaLabel: 'Esc'
        }
      },
      outline: { level: [2, 3], label: '本页内容' },
      navMenuLabel: '主导航', mobileMenuLabel: '打开导航', extraMenuLabel: '更多选项', sidebarMenuLabel: '目录',
      darkModeSwitchLabel: '外观', lightModeSwitchTitle: '切换浅色主题', darkModeSwitchTitle: '切换深色主题',
      returnToTopLabel: '返回顶部', skipToContentLabel: '跳到正文', langMenuLabel: '切换语言',
      notFound: { title: '页面不存在', quote: '链接可能已过期，或地址输入有误。可以回到首页，或搜索文档。', linkLabel: '回到首页', linkText: '回到首页' },
      docFooter: { prev: '上一页', next: '下一页' }
    }
  },
  en: {
    lang: 'en',
    label: 'English',
    description: 'romi: self-hosted monitoring for Linux hosts. Installation, operations and development documentation.',
    nav: { guide: 'Guide', reference: 'Reference', development: 'Development', project: 'Project' },
    groups: { guide: 'Guide', reference: 'Reference', development: 'Development', project: 'Project' },
    pages: {
      intro: 'Introduction', quickStart: 'Quick start', guide: 'Daily use', deployment: 'Deployment and upgrades',
      configuration: 'Configuration reference', requirements: 'Scope', domain: 'Nodes, traffic and alerts', storage: 'Storage, backup and restore', security: 'Security',
      engineering: 'Engineering guide', testing: 'Testing', architecture: 'Runtime architecture', bench: 'Benchmarks',
      uiCapabilities: 'UI capabilities', constraints: 'UI constraints',
      release: 'Release process', readiness: 'Verification record', legal: 'License and marks'
    },
    zhOnly: ' (zh-CN)',
    footer: 'romi · Linux host monitoring · MIT License',
    ui: {
      editLinkText: 'Edit this page on GitHub',
      searchButton: 'Search docs',
      searchModal: {
        displayDetails: 'Display detailed list', resetButtonTitle: 'Reset search', backButtonTitle: 'Close search', noResultsText: 'No matching documents',
        footer: {
          selectText: 'to select', selectKeyAriaLabel: 'enter', navigateText: 'to navigate', navigateUpKeyAriaLabel: 'up arrow',
          navigateDownKeyAriaLabel: 'down arrow', closeText: 'to close', closeKeyAriaLabel: 'escape'
        }
      },
      outline: { level: [2, 3], label: 'On this page' },
      langMenuLabel: 'Change language',
      notFound: { title: 'Page not found', quote: 'The link may be out of date or mistyped. Go back to the home page or search the docs.', linkLabel: 'Go to the home page', linkText: 'Go to the home page' },
      docFooter: { prev: 'Previous page', next: 'Next page' }
    }
  },
  'zh-TW': {
    lang: 'zh-TW',
    label: '繁體中文',
    description: 'romi：自架的 Linux 主機監控。安裝、維運與開發文件。',
    nav: { guide: '指南', reference: '參考', development: '開發', project: '專案' },
    groups: { guide: '使用指南', reference: '運作參考', development: '參與開發', project: '專案' },
    pages: {
      intro: '介紹', quickStart: '快速開始', guide: '日常使用', deployment: '部署與升級',
      configuration: '配置參考', requirements: '功能範圍', domain: '節點、流量與警示', storage: '儲存、備份與還原', security: '安全',
      engineering: '開發指南', testing: '測試', architecture: '執行架構', bench: '效能測試',
      uiCapabilities: '介面功能', constraints: '介面限制',
      release: '發布流程', readiness: '驗證紀錄', legal: '授權與標誌'
    },
    zhOnly: '（簡體中文）',
    footer: 'romi · Linux 主機監控 · MIT License',
    ui: {
      editLinkText: '在 GitHub 上編輯此頁',
      searchButton: '搜尋文件',
      searchModal: {
        displayDetails: '顯示詳細列表', resetButtonTitle: '重設搜尋', backButtonTitle: '關閉搜尋', noResultsText: '沒有符合的文件',
        footer: {
          selectText: '選擇', selectKeyAriaLabel: '輸入', navigateText: '切換', navigateUpKeyAriaLabel: '向上箭頭',
          navigateDownKeyAriaLabel: '向下箭頭', closeText: '關閉', closeKeyAriaLabel: 'Esc'
        }
      },
      outline: { level: [2, 3], label: '本頁內容' },
      navMenuLabel: '主導覽', mobileMenuLabel: '開啟導覽', extraMenuLabel: '更多選項', sidebarMenuLabel: '目錄',
      darkModeSwitchLabel: '外觀', lightModeSwitchTitle: '切換淺色主題', darkModeSwitchTitle: '切換深色主題',
      returnToTopLabel: '回到頂端', skipToContentLabel: '跳到正文', langMenuLabel: '切換語言',
      notFound: { title: '頁面不存在', quote: '連結可能已過期，或網址輸入有誤。可以回到首頁，或搜尋文件。', linkLabel: '回到首頁', linkText: '回到首頁' },
      docFooter: { prev: '上一頁', next: '下一頁' }
    }
  },
  ja: {
    lang: 'ja',
    label: '日本語',
    description: 'romi：セルフホストの Linux ホスト監視。インストール、運用、開発のドキュメント。',
    nav: { guide: 'ガイド', reference: 'リファレンス', development: '開発', project: 'プロジェクト' },
    groups: { guide: '利用ガイド', reference: '運用リファレンス', development: '開発に参加する', project: 'プロジェクト' },
    pages: {
      intro: 'はじめに', quickStart: 'クイックスタート', guide: '日常の使い方', deployment: 'デプロイとアップグレード',
      configuration: '設定リファレンス', requirements: '機能範囲', domain: 'ノード、トラフィック、アラート', storage: 'ストレージ、バックアップ、復元', security: 'セキュリティ',
      engineering: '開発ガイド', testing: 'テスト', architecture: '実行アーキテクチャ', bench: 'ベンチマーク',
      uiCapabilities: 'UI の機能', constraints: 'UI の制約',
      release: 'リリース手順', readiness: '検証記録', legal: 'ライセンスとロゴ'
    },
    zhOnly: '（簡体字中国語）',
    footer: 'romi · Linux ホスト監視 · MIT License',
    ui: {
      editLinkText: 'GitHub でこのページを編集',
      searchButton: 'ドキュメントを検索',
      searchModal: {
        displayDetails: '詳細リストを表示', resetButtonTitle: '検索をリセット', backButtonTitle: '検索を閉じる', noResultsText: '一致するドキュメントがありません',
        footer: {
          selectText: '選択', selectKeyAriaLabel: 'Enter', navigateText: '移動', navigateUpKeyAriaLabel: '上矢印',
          navigateDownKeyAriaLabel: '下矢印', closeText: '閉じる', closeKeyAriaLabel: 'Esc'
        }
      },
      outline: { level: [2, 3], label: 'このページの内容' },
      navMenuLabel: 'メインナビゲーション', mobileMenuLabel: 'ナビゲーションを開く', extraMenuLabel: 'その他', sidebarMenuLabel: '目次',
      darkModeSwitchLabel: '外観', lightModeSwitchTitle: 'ライトテーマに切り替え', darkModeSwitchTitle: 'ダークテーマに切り替え',
      returnToTopLabel: 'ページの先頭へ', skipToContentLabel: '本文へ移動', langMenuLabel: '言語を切り替え',
      notFound: { title: 'ページが見つかりません', quote: 'リンクの期限が切れているか、アドレスが間違っている可能性があります。ホームに戻るか、ドキュメントを検索してください。', linkLabel: 'ホームに戻る', linkText: 'ホームに戻る' },
      docFooter: { prev: '前のページ', next: '次のページ' }
    }
  }
}

function themeFor(key: string, m: Messages): DefaultTheme.Config {
  const prefix = key === 'root' ? '' : `/${key}`
  // Operator and legal pages are translated; the rest exist once, in Simplified
  // Chinese at the site root, and every language links to that copy.
  const to = (path: string) => `${prefix}${path}`
  const zh = (page: string, path: string) => ({ text: m.pages[page] + m.zhOnly, link: path })
  const { editLinkText, searchButton, searchModal, ...ui } = m.ui
  return {
    ...ui,
    nav: [
      { text: m.nav.guide, link: to('/quick-start'), activeMatch: `^${prefix}/(quick-start|guide|deployment)` },
      { text: m.nav.reference, link: to('/configuration'), activeMatch: `^${prefix}/(configuration|storage|security-baseline)|^/(requirements|domain)` },
      { text: m.nav.development, link: '/engineering', activeMatch: '^/(engineering|testing|architecture|ui/|product/|bench)' },
      { text: m.nav.project, items: [
        zh('release', '/release'),
        zh('readiness', '/readiness'),
        { text: m.pages.legal, link: to('/legal') }
      ] }
    ],
    sidebar: [
      { text: m.groups.guide, items: [
        { text: m.pages.intro, link: to('/') },
        { text: m.pages.quickStart, link: to('/quick-start') },
        { text: m.pages.guide, link: to('/guide') },
        { text: m.pages.deployment, link: to('/deployment') }
      ] },
      { text: m.groups.reference, items: [
        { text: m.pages.configuration, link: to('/configuration') },
        { text: m.pages.storage, link: to('/storage') },
        { text: m.pages.security, link: to('/security-baseline') },
        zh('requirements', '/requirements'),
        zh('domain', '/domain')
      ] },
      { text: m.groups.development, items: [
        zh('engineering', '/engineering'),
        zh('testing', '/testing'),
        zh('architecture', '/architecture'),
        zh('uiCapabilities', '/ui/capabilities'),
        zh('constraints', '/product/constraints'),
        zh('bench', '/bench')
      ] },
      { text: m.groups.project, items: [
        zh('release', '/release'),
        zh('readiness', '/readiness'),
        { text: m.pages.legal, link: to('/legal') }
      ] }
    ],
    editLink: { pattern: `https://github.com/DejavuMoe/romi/edit/master/docs/${key === 'root' ? '' : `${key}/`}:path`, text: editLinkText },
    footer: { message: m.footer, copyright: '© 2026 Dejavu Moe' }
  }
}

const entries = Object.entries(locales)

export default defineConfig({
  lang: 'zh-CN',
  // Repository navigation and per-tag release notes are not site pages.
  srcExclude: ['**/README.md', 'release-v*.md'],
  title: 'romi',
  description: locales.root.description,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/logo.svg' }],
    ['meta', { name: 'theme-color', media: '(prefers-color-scheme: light)', content: '#fcfcfb' }],
    ['meta', { name: 'theme-color', media: '(prefers-color-scheme: dark)', content: '#141413' }]
  ],
  locales: Object.fromEntries(entries.map(([key, m]) => [key, {
    label: m.label,
    lang: m.lang,
    description: m.description,
    themeConfig: themeFor(key, m)
  }])),
  themeConfig: {
    logo: { src: '/logo.svg', alt: '' },
    siteTitle: 'romi',
    search: {
      provider: 'local',
      options: {
        locales: Object.fromEntries(entries.map(([key, m]) => [key, {
          translations: { button: { buttonText: m.ui.searchButton, buttonAriaLabel: m.ui.searchButton }, modal: m.ui.searchModal }
        }]))
      }
    },
    externalLinkIcon: true,
    socialLinks: [{ icon: 'github', link: 'https://github.com/DejavuMoe/romi' }]
  }
})
