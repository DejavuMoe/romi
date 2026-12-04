import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react"
import { T } from "../../shared/i18n.ts"
import { Sidebar, MobileNavigation, SECTIONS } from "@/components/Navigation"
import { Admin } from "@/components/Admin"
import { Login, takeNotice, type LoginNotice } from "@/components/Login"
import { Nodes, NodesSkeleton } from "@/components/sections/nodes"
import { CreateNode, NodeInspector, RegisterDialog, useRegisterWindow, type InspectTab } from "@/components/sections/node-forms"
import { api, provisioningSite, SETTINGS_SAVED, useNodes, type Node } from "@/lib/api"
import { nodeItems, Palette, type PaletteItem } from "../../web/src/components/Palette"
import { LangButton, ThemeButton } from "../../web/src/components/Shell"
import { fleetTone, useFavicon } from "../../web/src/components/ui/brand"
import { Kbd } from "../../web/src/components/ui/controls"
import { Empty, Notice, Skeleton, Toasts } from "../../web/src/components/ui/feedback"
import { Icon } from "../../web/src/components/ui/icon"
import { transition, useHotkey, useLocale, useTheme } from "../../web/src/lib/hooks"

const NodeDetail = lazy(() => import("../../web/src/components/NodeDetail").then(m => ({ default: m.NodeDetail })))
type Me = { authed: boolean; site_name: string; public_page: boolean; site: string; can_provision: boolean; distribution: { version: string; architecture: string } | null }

function normalise(path: string) {
  return path === "/admin" || path === "/admin/" ? "/admin/nodes" : path.replace(/\/$/, "") || "/admin/nodes"
}
function usePath() {
  const [path, setPath] = useState(() => {
    const start = normalise(location.pathname)
    if (start !== location.pathname) history.replaceState({}, "", start + location.search)
    return start
  })
  useEffect(() => {
    const sync = () => setPath(normalise(location.pathname))
    addEventListener("popstate", sync)
    return () => removeEventListener("popstate", sync)
  }, [])
  // Moving between pages cross-fades the whole page; a jump from the command
  // palette swaps it.
  const go = useCallback((next: string, animate = true) => {
    const to = normalise(next)
    const apply = () => {
      if (to !== location.pathname) history.pushState({}, "", to)
      setPath(to)
      scrollTo({ top: 0 })
    }
    if (animate) transition(apply)
    else apply()
  }, [])
  return [path, go] as const
}

export default function App() {
  const [path, go] = usePath()
  const [theme, toggleTheme] = useTheme()
  const locale = useLocale()
  const [me, setMe] = useState<Me | null>(null)
  const [meError, setMeError] = useState("")
  const [notice, setNotice] = useState<LoginNotice>(takeNotice)
  const signedIn = useRef(false)
  const [palette, setPalette] = useState(false)
  const [inspect, setInspect] = useState<{ id: number; tab: InspectTab } | null>(null)
  const [adding, setAdding] = useState(false)
  const [registering, setRegistering] = useState(false)
  const { nodes, admin, error, tick, updated, connected, refresh } = useNodes()
  const reg = useRegisterWindow(!!me?.authed && admin !== false)
  const siteName = me?.site_name?.trim() || "romi"
  const sorted = [...(nodes ?? [])].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.sort - b.sort || a.id - b.id)
  const tone = fleetTone(nodes && sorted, connected)
  useFavicon(tone)
  const loadMe = useCallback(() => api<Me>("/me")
    .then(next => {
      // A tab that was signed in and no longer is has lost its session.
      if (signedIn.current && !next.authed) setNotice("expired")
      signedIn.current = next.authed
      setMe(next); setMeError("")
    })
    .catch((e: Error) => setMeError(e.message || T("网络错误"))), [])
  useEffect(() => { void loadMe() }, [loadMe])
  const reloadSettings = reg.retry
  useEffect(() => {
    const reload = () => { void loadMe(); reloadSettings() }
    addEventListener(SETTINGS_SAVED, reload)
    return () => removeEventListener(SETTINGS_SAVED, reload)
  }, [loadMe, reloadSettings])
  useEffect(() => { document.title = siteName + " · " + T("管理") }, [siteName, locale])
  useEffect(() => {
    if (me?.authed && admin === false) {
      void loadMe()
    }
  }, [admin, me?.authed, loadMe])
  useHotkey((e, typing) => !!me?.authed && !typing && !document.querySelector('[role="dialog"]') &&
    (e.key === "/" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")), () => setPalette(true))

  if (!me) return <div className="closed-page">
    {meError ? <Empty error title={T("加载失败")} detail={T(meError)} action={T("重试")} onAction={loadMe} /> : <Skeleton label={T("正在加载")} className="hero-skeleton" />}
  </div>
  if (!me.authed || admin === false) return <>
    <Login notice={notice} onDone={() => { setNotice(""); setInspect(null); setAdding(false); setRegistering(false); setPalette(false); void loadMe(); refresh() }} siteName={siteName} theme={theme} onTheme={toggleTheme} publicOpen={me.public_page} />
    <Toasts />
  </>

  const site = me.site || location.origin
  const canProvision = me.can_provision && !!provisioningSite(location.origin) && !!provisioningSite(site)
  const distributionAvailable = !!me.distribution
  const access = { site, canProvision, distributionAvailable }
  const detailId = Number(path.match(/^\/admin\/node\/(\d+)$/)?.[1] || 0)
  const detail = sorted.find(n => n.id === detailId)
  const section = SECTIONS.find(item => item.path === path) ?? SECTIONS[0]
  const managed = sorted.find(n => n.id === inspect?.id)
  const open = (node: Node) => { setInspect(null); go("/admin/node/" + node.id) }
  const manage = (node: Node) => setInspect({ id: node.id, tab: "overview" })
  const navigate = (next: string, animate = true) => { setInspect(null); setAdding(false); setRegistering(false); go(next, animate) }
  async function signOut() {
    await api("/auth/logout", { method: "POST" }).catch(() => {})
    location.assign("/admin/")
  }
  const navigation = { path, go: navigate, siteName, account: String(reg.settings?.admin_username || T("管理员")),
    count: sorted.length, connected, updated, tone, beat: tick, onLogout: signOut }
  const items: PaletteItem[] = [
    ...nodeItems(sorted, open),
    ...SECTIONS.map(item => ({ id: item.path, group: T("页面"), label: T(item.label), icon: item.icon, run: () => navigate(item.path, false) })),
    ...(canProvision ? [{ id: "add", group: T("操作"), label: T("添加节点"), icon: "plus" as const, run: () => setAdding(true) }] : []),
    ...(canProvision && distributionAvailable ? [{ id: "register", group: T("操作"), label: T("批量注册"), icon: "ticket" as const, run: () => setRegistering(true) }] : []),
    { id: "theme", group: T("操作"), label: theme === "dark" ? T("切换浅色主题") : T("切换深色主题"), icon: theme === "dark" ? "sun" : "moon", run: toggleTheme },
    { id: "logout", group: T("操作"), label: T("退出登录"), icon: "log-out", run: signOut },
  ]
  // The bar names the section on every route. A node's page carries its own
  // h1, so there the section name is not a second one.
  const Title = detail ? "p" : "h1"
  return <>
    <a className="skip" href="#main" onClick={e => { e.preventDefault(); document.getElementById("main")?.focus() }}>{T("跳到主要内容")}</a>
    <div className="admin">
      <aside className="sidebar"><Sidebar {...navigation} /></aside>
      <div className="admin-main">
        <header className="admin-top">
          <MobileNavigation {...navigation} />
          <div className="admin-title"><Title className="admin-title-text">{T(section.title)}</Title>
            {section.path === "/admin/nodes" && <span className="count-badge num">{nodes ? sorted.length : "—"}</span>}
          </div>
          <div className="topbar-actions">
            <button type="button" className="search-trigger" onClick={() => setPalette(true)} aria-label={T("搜索或跳转")}>
              <Icon name="search" /><span>{T("搜索或跳转")}</span><Kbd>⌘K</Kbd>
            </button>
            <LangButton /><ThemeButton theme={theme} onToggle={toggleTheme} />
          </div>
        </header>
        <main id="main" tabIndex={-1} className="admin-content">
          {error && nodes && <Notice tone="warn">{T(error)}</Notice>}
          {!nodes ? (error ? <Empty error title={T("暂时无法加载节点")} detail={T(error)} action={T("重试")} onAction={refresh} /> :
            !detailId && section.path === "/admin/nodes" ? <NodesSkeleton /> : <Skeleton label={T("正在加载")} className="hero-skeleton" />) :
            detailId ? (detail ? <Suspense fallback={<Skeleton label={T("正在加载")} className="hero-skeleton" />}>
              <NodeDetail node={detail} beat={tick} admin theme={theme} backHref="/admin/nodes" onBack={() => navigate("/admin/nodes")} onManage={manage} threshold={Number(reg.settings?.notify_traffic) || 80} />
            </Suspense> : <Empty title={T("节点不存在")} action={T("返回全部节点")} onAction={() => navigate("/admin/nodes")} />) :
            section.path === "/admin/nodes" ? <Nodes nodes={sorted} beat={tick} updated={updated} connected={connected} settings={reg.settings} settingsError={reg.error} onRetrySettings={reg.retry} onInspect={manage} onOpen={open} onAdd={() => setAdding(true)} onRegister={() => setRegistering(true)} {...access} /> :
            <Admin path={path} nodes={sorted} refresh={refresh} />}
        </main>
      </div>
    </div>
    {managed && inspect && <NodeInspector key={managed.id} threshold={Number(reg.settings?.notify_traffic) || 80} node={managed} beat={tick} initialTab={inspect.tab} onClose={() => setInspect(null)} onOpen={open} onSaved={refresh} onDeleted={() => { setInspect(null); if (detailId === managed.id) navigate("/admin/nodes"); refresh() }} {...access} />}
    {adding && <CreateNode nodes={sorted} beat={tick} onClose={() => setAdding(false)} onOpen={open} onSaved={refresh} {...access} />}
    {registering && <RegisterDialog nodes={sorted} beat={tick} reg={reg} onClose={() => setRegistering(false)} {...access} />}
    {palette && <Palette items={items} placeholder={T("搜索节点、页面或操作")} onClose={() => setPalette(false)} />}
    <Toasts />
  </>
}
