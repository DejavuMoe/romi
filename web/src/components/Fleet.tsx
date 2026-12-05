// The fleet: the globe band, the node cards and the list. The status page shows
// them for public nodes; the panel links into the same detail page.
import { memo, useMemo, type CSSProperties, type MouseEvent, type ReactNode } from "react"

import { T } from "../../../shared/i18n.ts"
import { CONNECTION, connection, STATUS_ORDER, statusCounts, type Connection } from "../../../shared/nodes.ts"
import { spark, usePolling, type Node } from "../lib/api"
import { bytes, clock, continuousUptime, expiry, monthUsage, osName, percent, price, quotaPair, rateParts, tone, uptime } from "../lib/format"
import { placeGroups } from "../lib/globe"
import { cx, plainClick, useKept } from "../lib/hooks"
import { QuotaBar, Sparkline } from "./charts"
import { FleetGlobe } from "./Globe"
import { Segmented } from "./ui/controls"
import { Empty, Notice } from "./ui/feedback"
import { Icon } from "./ui/icon"
import { AnimatedNumber, DirValue, FlowCells, FlowValue, LiveBadge, Meter, MeterCell, Region, StatusBadge, StatusDot } from "./ui/status"

export function nodeFacts(node: Node) {
  const m = node.online ? node.metrics : null
  const mem = m && m.mem_total > 0 ? percent(m.mem_used, m.mem_total) : null
  const disk = m && m.disk_total > 0 ? percent(m.disk_used, m.disk_total) : null
  const cpu = m ? m.cpu : null
  const worst = m ? Math.max(m.cpu, mem ?? 0, disk ?? 0) : null
  return { m, mem, disk, cpu, worst, status: connection(node), tone: tone(worst) }
}

export function systemLine(node: Node) {
  if (!node.os) return T("等待首次上报")
  return [osName(node.os), node.arch, node.cpu_cores ? `${node.cpu_cores} vCPU` : ""].filter(Boolean).join(" · ")
}

export function outage(node: Node): { tone: "bad" | "warn"; text: string } | null {
  const status = connection(node)
  const gap = Math.max(0, Date.now() / 1000 - node.last_seen)
  if (status === "offline") return { tone: "bad", text: T("已离线 {time}", { time: gap < 60 ? T("{m} 分钟", { m: 1 }) : uptime(gap) }) }
  if (status === "reconnecting") return { tone: "warn", text: T("已断开 {n} 分钟", { n: Math.max(1, Math.round(gap / 60)) }) }
  return null
}

/** A plain click opens the page in place; a modified one is left to the browser. */
export function openNode(e: MouseEvent, node: Node, onOpen: (node: Node) => void) {
  if (!plainClick(e)) return
  e.preventDefault()
  onOpen(node)
}

// A resource line: name, used of total, the percentage and its bar -- or, for
// CPU, the last three minutes in the bar's place. The panel's inspector uses it.
export function MeterRow({ label, pct, detail, trend }: { label: ReactNode; pct: number | null; detail: ReactNode; trend?: ReactNode }) {
  return (
    <div className={cx("meter-row", trend && "has-trend")} data-tone={tone(pct)}>
      <span className="meter-row-label">{label}</span>
      <span className="meter-row-detail num">{detail}</span>
      <span className="meter-row-pct num">{pct == null ? "—" : `${Math.round(pct)}%`}</span>
      {trend}
      <Meter value={pct} />
    </div>
  )
}

// One gauge of a card's strip: the name, the level as one large figure, its
// bar, and one quiet line of context under it.
function Gauge({ label, pct, sub }: { label: string; pct: number | null; sub: ReactNode }) {
  return (
    <div className="nc-gauge" data-tone={tone(pct)}>
      <span className="nc-gauge-label">{label}</span>
      <span className="nc-gauge-pct num">{pct == null ? "—" : Math.round(pct)}{pct != null && <span className="unit">%</span>}</span>
      <Meter value={pct} thin />
      <span className="nc-gauge-sub num">{sub}</span>
    </div>
  )
}

// A node that has not arrived yet, for the placeholders: drawn by the same
// card and row as a real one, so a placeholder is exactly as tall.
export function ghostNode(i: number): Node {
  return {
    id: -1 - i, name: "\u2007".repeat(14 - (i % 3) * 4), sort: 0, country: "", public: true, online: false, last_seen: 0, metrics: null,
    os: "", kernel: "", arch: "", virt: "", cpu_name: "", cpu_cores: 2, mem_total: 0, swap_total: 0, disk_total: 0, agent_version: "",
    price: 0, currency: "USD", billing_cycle: "monthly", expires_at: null, traffic_limit: 1, traffic_mode: "sum", traffic_reset_day: 1,
    total_rx: 0, total_tx: 0, month_rx: 0, month_tx: 0, month_start: "", day_rx: 0, day_tx: 0,
  }
}

type CardProps = { node: Node; onOpen: (node: Node) => void; index?: number; href?: string; ghost?: boolean }

// A card reads top to bottom: who and where, the three levels side by side,
// the traffic now and this period, then the bill on one quiet line. Every
// figure is plain text: a push replaces it, nothing counts its way there.
export const NodeCard = memo(function NodeCard({ node, onOpen, index = 0, href, ghost }: CardProps) {
  const f = nodeFacts(node)
  const down = outage(node)
  const exp = expiry(node)
  const pending = T("待上报")
  const total = (size: number) => (size ? bytes(size) : pending)
  return (
    <article className={cx("node-card", ghost && "is-ghost")} aria-hidden={ghost || undefined} data-status={ghost ? undefined : f.status} data-tone={ghost ? undefined : f.tone} style={{ "--i": index } as CSSProperties}>
      <header className="nc-head">
        <div className="nc-title">
          <h3>
            <Region code={node.country} />
            <a className="nc-link" href={ghost ? undefined : href || `/node/${node.id}`} onClick={(e) => openNode(e, node, onOpen)}>{node.name}</a>
          </h3>
          <p className="nc-meta">{systemLine(node)}</p>
        </div>
        <StatusBadge node={node} />
      </header>
      {down && (
        <p className="nc-alert" data-tone={down.tone}>
          <Icon name={down.tone === "bad" ? "wifi-off" : "loader-circle"} size={14} className={down.tone === "warn" ? "spin" : ""} />
          <span>{down.text}</span>
        </p>
      )}
      <div className="nc-meters">
        <Gauge label="CPU" pct={f.cpu} sub={f.m ? T("负载 {load}", { load: f.m.load[0].toFixed(2) }) : node.cpu_cores ? `${node.cpu_cores} vCPU` : pending} />
        <Gauge label={T("内存")} pct={f.mem} sub={total(f.m ? f.m.mem_total : node.mem_total)} />
        <Gauge label={T("磁盘")} pct={f.disk} sub={total(f.m ? f.m.disk_total : node.disk_total)} />
      </div>
      <div className="nc-traffic">
        <div className="nc-net">
          <FlowValue dir="down" value={f.m ? f.m.net_rx : null} />
          <FlowValue dir="up" value={f.m ? f.m.net_tx : null} />
        </div>
        <QuotaBar node={node} compact />
      </div>
      <footer className="nc-foot">
        <span className="nc-price">{price(node)}</span>
        <span className={`ink-${exp.tone}`}>{exp.text}</span>
        <span className="nc-uptime">{T("连续在线")} <b className="num">{continuousUptime(node)}</b></span>
      </footer>
    </article>
  )
})

const NodeRow = memo(function NodeRow({ node, onOpen, ghost }: { node: Node; onOpen: (node: Node) => void; ghost?: boolean }) {
  const f = nodeFacts(node)
  const used = f.status === "never" ? null : monthUsage(node)
  const quota = node.traffic_limit > 0 && used != null ? (used / node.traffic_limit) * 100 : null
  return (
    <tr data-status={f.status} data-tone={f.tone}>
      <th scope="row" className="nl-node">
        <span className="nl-name">
          <Region code={node.country} />
          <a href={ghost ? undefined : `/node/${node.id}`} onClick={(e) => openNode(e, node, onOpen)}>{node.name}</a>
        </span>
        <span className="nl-sub">
          <StatusBadge node={node} compact />
          <span className="nl-meta">{systemLine(node)}</span>
        </span>
      </th>
      <td className="nl-meter">
        <span className="nl-label">CPU</span>
        <MeterCell value={f.cpu} />
      </td>
      <td className="nl-meter">
        <span className="nl-label">{T("内存")}</span>
        <MeterCell value={f.mem} />
      </td>
      <td className="nl-meter">
        <span className="nl-label">{T("磁盘")}</span>
        <MeterCell value={f.disk} />
      </td>
      <td className="nl-net">
        <span className="nl-label">{T("网络")}</span>
        <span className="nl-net-cell">
          <FlowValue dir="down" value={f.m ? f.m.net_rx : null} />
          <FlowValue dir="up" value={f.m ? f.m.net_tx : null} />
        </span>
      </td>
      <td className="nl-quota">
        <span className="nl-label">{T("本期流量")}</span>
        <MeterCell
          value={quota}
          text={node.traffic_limit > 0 ? quotaPair(used, node.traffic_limit, node.traffic_unit) : T("{size} · 不限", { size: used == null ? "—" : bytes(used) })}
          tone={quota == null ? "unknown" : quota >= 100 ? "critical" : quota >= 80 ? "warning" : "normal"}
        />
      </td>
      <td className="nl-uptime">
        <span className="nl-label">{T("连续在线")}</span>
        <span className="num">{continuousUptime(node)}</span>
      </td>
    </tr>
  )
})

export function NodeRows({ nodes, onOpen, labelledBy, stale, ghost }: { nodes: Node[]; onOpen: (node: Node) => void; labelledBy?: string; stale?: boolean; ghost?: boolean }) {
  return (
    <div className={cx("node-list-wrap", stale && "is-stale", ghost && "is-ghost")} role={ghost ? "status" : undefined} aria-label={ghost ? T("正在加载节点") : undefined}>
      <table className="node-list" aria-labelledby={ghost ? undefined : labelledBy} aria-hidden={ghost || undefined}>
        <thead>
          <tr>
            <th scope="col">{T("节点")}</th>
            <th scope="col">CPU</th>
            <th scope="col">{T("内存")}</th>
            <th scope="col">{T("磁盘")}</th>
            <th scope="col">{T("网络")}</th>
            <th scope="col">{T("本期流量")}</th>
            <th scope="col">{T("连续在线")}</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => <NodeRow key={node.id} node={node} onOpen={onOpen} ghost={ghost} />)}
        </tbody>
      </table>
    </div>
  )
}

// The cards or rows before the nodes arrive, drawn by the real card and row.
const GHOSTS = Array.from({ length: 6 }, (_, i) => ghostNode(i))
const none = () => {}
export function CardSkeleton({ view = "cards" }: { view?: "cards" | "list" }) {
  if (view === "list") return <NodeRows nodes={GHOSTS} onOpen={none} ghost />
  return (
    <div className="card-grid" role="status" aria-label={T("正在加载节点")}>
      {GHOSTS.map((node, i) => <NodeCard key={node.id} node={node} onOpen={none} index={i} ghost />)}
    </div>
  )
}

// The whole fleet's download and upload over the last three minutes, drawn as
// still paths: a push redraws them once.
function FleetFlow({ nodes }: { nodes: Node[] }) {
  const buffers = nodes.map((n) => spark(n.id))
  const len = buffers.length ? Math.min(...buffers.map((b) => b.length)) : 0
  if (!len) return <div className="flow" aria-hidden="true"></div>
  const total = (key: "rx" | "tx") => Array.from({ length: len }, (_, i) => {
    const present = buffers.map((b) => b[b.length - len + i][key]).filter((v): v is number => v != null)
    return { v: present.length ? present.reduce((t, v) => t + v, 0) : null }
  })
  const rx = total("rx"), tx = total("tx")
  const max = Math.max(1, ...rx.map((p) => p.v ?? 0), ...tx.map((p) => p.v ?? 0)) * 1.2
  return (
    <div className="flow" aria-hidden="true">
      <Sparkline points={rx} get={(p) => p.v} max={max} height={48} color="var(--flow-down)" className="flow-rx" fixed />
      <Sparkline points={tx} get={(p) => p.v} max={max} height={48} color="var(--flow-up)" className="flow-tx" fixed />
    </div>
  )
}

// The band above the fleet, balanced on the globe: the nodes on the left, the
// traffic on the right. Each side opens with one large figure (how many are
// up; the rate now), then what needs a look (the exceptions; the last three
// minutes), then, under the rule, a table: the places, and today, this period
// and in all.

// The states that need a look, worst first. Online is the count itself.
const EXCEPTIONS: Connection[] = ["offline", "reconnecting", "never"]

// The mix of states as one bar, only when there is a mix, then a filter chip
// for each exception that has nodes -- or, with none, one calm word.
function StatusSummary({ counts, filter, setFilter }: { counts: Record<Connection, number>; filter: Connection | null; setFilter: (next: Connection | null) => void }) {
  const total = STATUS_ORDER.reduce((t, k) => t + counts[k], 0)
  const present = STATUS_ORDER.filter((k) => counts[k] > 0)
  const issues = EXCEPTIONS.filter((k) => counts[k] > 0 || filter === k)
  return (
    <div className="status-sum">
      {present.length > 1 && (
        <div className="status-bar" aria-hidden="true">
          {present.map((key) => <i key={key} data-status={key} style={{ flexGrow: counts[key] / (total || 1) }}></i>)}
        </div>
      )}
      {issues.length ? (
        <div className="status-chips" role="group" aria-label={T("按状态筛选")}>
          {issues.map((key) => (
            <button key={key} type="button" className="status-chip" data-status={key} aria-pressed={filter === key} onClick={() => setFilter(filter === key ? null : key)}>
              <StatusDot status={key} />
              <span>{T(CONNECTION[key])}</span>
              <b className="num">{counts[key]}</b>
            </button>
          ))}
        </div>
      ) : (
        <p className="status-chip status-calm" data-status="online">
          <StatusDot status="online" />
          <span>{T("全部在线")}</span>
        </p>
      )}
    </div>
  )
}

// Today, this period and in all. A node counts its period from its own reset
// day, so the period row is the sum of every node's own period.
function TrafficTotals({ nodes }: { nodes: Node[] }) {
  const sum = (k: "day_rx" | "day_tx" | "month_rx" | "month_tx" | "total_rx" | "total_tx") => nodes.reduce((t, n) => t + (n[k] || 0), 0)
  const rows = [
    [T("今日"), "day_rx", "day_tx"],
    [T("本期"), "month_rx", "month_tx"],
    [T("累计"), "total_rx", "total_tx"],
  ] as const
  return (
    <ul className="band-table" aria-labelledby="totals-title">
      {rows.map(([label, rx, tx]) => (
        <li key={rx} className="band-row">
          <span className="band-name">{label}</span>
          <FlowCells rx={sum(rx)} tx={sum(tx)} bytes />
        </li>
      ))}
    </ul>
  )
}

function FleetHero({ nodes, beat, theme, onOpen, filter, setFilter, connected, updated }: {
  nodes: Node[]
  beat?: number
  theme?: string
  onOpen: (node: Node) => void
  filter: Connection | null
  setFilter: (next: Connection | null) => void
  connected: boolean
  updated: number
}) {
  // Once per push, for the globe, its list of places and the count alike.
  const groups = useMemo(() => placeGroups(nodes), [nodes])
  const counts = useMemo(() => statusCounts(nodes), [nodes])
  const live = nodes.filter((n) => n.online && n.metrics)
  const sum = (k: "net_rx" | "net_tx") => live.reduce((t, n) => t + n.metrics![k], 0)
  const located = groups.length > 0
  const rate = (v: number) => {
    const p = rateParts(v)
    return { value: Number(p.value), unit: p.unit, digits: p.value.includes(".") ? 1 : 0 }
  }
  const rx = rate(sum("net_rx")), tx = rate(sum("net_tx"))
  return (
    <section className={cx("hero", !located && "hero-flat")} aria-labelledby="fleet-title">
      <div className="hero-nodes">
        <div className="hero-top">
          <h1 id="fleet-title" className="hero-title">{T("节点")}</h1>
          <LiveBadge connected={connected} updated={updated} />
        </div>
        <p className="hero-figure hero-count num">
          <span className="hero-count-big"><AnimatedNumber value={counts.online} /></span>
          <span className="hero-count-of">{T("/ {total} 在线", { total: nodes.length })}</span>
        </p>
        <StatusSummary counts={counts} filter={filter} setFilter={setFilter} />
      </div>
      {located && <FleetGlobe groups={groups} beat={beat} theme={theme} connected={connected} onOpen={onOpen} />}
      <div className={cx("hero-traffic", !connected && "is-stale")}>
        <div className="hero-top">
          <h2 className="hero-title">{connected ? T("实时速率") : T("最后速率")}</h2>
        </div>
        <p className="hero-figure hero-rates">
          <DirValue dir="down" value={rx.value} unit={rx.unit} digits={rx.digits} />
          <DirValue dir="up" value={tx.value} unit={tx.unit} digits={tx.digits} />
        </p>
        <FleetFlow nodes={nodes} />
      </div>
      <div className={cx("hero-totals", !connected && "is-stale")}>
        <h2 className="hero-sub" id="totals-title">{T("流量")}</h2>
        <TrafficTotals nodes={nodes} />
      </div>
    </section>
  )
}

// The band before the nodes arrive: the same parts at the same sizes, with
// words as bars, so nothing moves when the data comes.
function HeroSkeleton() {
  const line = (w: string, cls?: string) => <span className={cx("ghost-line", cls)} style={{ "--w": w } as CSSProperties}></span>
  const rows = (widths: string[]) => (
    <ul className="band-table">
      {widths.map((w, i) => <li key={i} className="band-row"><span className="band-name">{line(w)}</span><span className="band-cell">{line("56px")}</span><span className="band-cell">{line("56px")}</span></li>)}
    </ul>
  )
  return (
    <section className="hero is-ghost" role="status" aria-label={T("正在加载")}>
      <div className="hero-nodes">
        <div className="hero-top">{line("48px")}</div>
        <p className="hero-figure">{line("128px", "ghost-figure")}</p>
        <div className="status-sum">{line("96px", "ghost-chip")}</div>
      </div>
      <div className="globe-frame"><span className="ghost-globe"></span></div>
      <div className="region-block">
        <span className="hero-sub">{line("40px")}</span>
        {rows(["64px", "48px", "56px"])}
      </div>
      <div className="hero-traffic">
        <div className="hero-top">{line("64px")}</div>
        <p className="hero-figure hero-rates">{line("136px", "ghost-rate")}{line("120px", "ghost-rate")}</p>
        <div className="flow ghost-block"></div>
      </div>
      <div className="hero-totals">
        <span className="hero-sub">{line("40px")}</span>
        {rows(["32px", "32px", "32px"])}
      </div>
    </section>
  )
}

export type FleetState = "loading" | "error" | "ready"

export function FleetView({ nodes, beat, theme, onOpen, view, setView, state, onRetry, connected, updated, emptyAction, error }: {
  nodes: Node[]
  beat?: number
  theme?: string
  onOpen: (node: Node) => void
  view: "cards" | "list"
  setView: (next: "cards" | "list") => void
  state: FleetState
  onRetry: () => void | Promise<unknown>
  connected: boolean
  /** When the last push arrived, in milliseconds. */
  updated: number
  emptyAction?: ReactNode
  error?: string | null
}) {
  // Search lives in the header's palette; the list filters by state only.
  const [filter, setFilter] = useKept<Connection | null>("fleet-filter", null)
  const polling = usePolling()
  const shown = useMemo(() => (filter ? nodes.filter((n) => connection(n) === filter) : nodes), [nodes, filter])
  const clear = () => setFilter(null)
  if (state === "error")
    return <Empty error title={T("暂时无法加载节点")} detail={error ? T(error) : T("请求失败，已保留上次的页面位置。")} action={T("重试")} onAction={onRetry} />
  return (
    <>
      {state === "loading" ? <HeroSkeleton /> : nodes.length > 0 && (
        <FleetHero nodes={nodes} beat={beat} theme={theme} onOpen={onOpen} filter={filter} setFilter={setFilter} connected={connected} updated={updated} />
      )}
      <section className="fleet" aria-labelledby="fleet-list-title">
        <div className="fleet-bar">
          <div className="fleet-heading">
            <h2 id="fleet-list-title">{filter ? T("{status}节点", { status: T(CONNECTION[filter]) }) : T("全部节点")}</h2>
            <span className="count-badge num">{state === "loading" ? "—" : shown.length}</span>
            {filter && <button type="button" className="link-button" onClick={clear}>{T("清除筛选")}</button>}
          </div>
          <Segmented
            className="fleet-view"
            label={T("显示方式")}
            value={view}
            onChange={setView}
            options={[
              { value: "cards", label: T("卡片"), icon: "layout-grid" },
              { value: "list", label: T("列表"), icon: "list" },
            ]}
          />
        </div>
        {!connected && updated > 0 && (polling ? <Notice tone="info" icon="refresh-cw">{T("实时连接不可用，页面改为每 5 秒刷新一次，并继续尝试恢复实时连接。")}</Notice> :
          <Notice tone="warn" icon="wifi-off">{T("实时连接已断开，数据停在 {time}，正在重连。", { time: clock(updated) })}</Notice>)}
        <div className="hold-view">
        {state === "loading" ? (
          <CardSkeleton view={view} />
        ) : !nodes.length ? (
          emptyAction || <Empty icon="globe" title={T("还没有公开节点")} detail={T("管理员公开节点后会显示在这里。")} />
        ) : !shown.length ? (
          <Empty icon="search" compact title={T("没有匹配的节点")} action={T("清除筛选")} onAction={clear} />
        ) : view === "list" ? (
          <NodeRows nodes={shown} onOpen={onOpen} labelledBy="fleet-list-title" stale={!connected} />
        ) : (
          <div className={cx("card-grid", !connected && "is-stale")}>
            {shown.map((n, i) => <NodeCard key={n.id} node={n} onOpen={onOpen} index={i} />)}
          </div>
        )}
        </div>
      </section>
    </>
  )
}
