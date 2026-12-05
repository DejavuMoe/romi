// The fleet: the globe band, the node cards and the list. The status page shows
// them for public nodes; the panel links into the same detail page.
import { type CSSProperties, type MouseEvent, type ReactNode } from "react"

import { place } from "../../../shared/geo.ts"
import { T } from "../../../shared/i18n.ts"
import { CONNECTION, connection, nodeMatches, STATUS_ORDER, statusCounts, type Connection } from "../../../shared/nodes.ts"
import { spark, usePolling, type Node } from "../lib/api"
import { bytes, clock, continuousUptime, expiry, monthUsage, osName, pair, percent, price, quotaPair, rateParts, tone, uptime } from "../lib/format"
import { cx, plainClick, useKept } from "../lib/hooks"
import { QuotaBar, Sparkline } from "./charts"
import { FleetGlobe } from "./Globe"
import { SearchField, Segmented } from "./ui/controls"
import { Empty, Notice } from "./ui/feedback"
import { Icon } from "./ui/icon"
import { AnimatedNumber, DirValue, FlowCells, FlowValue, LiveBadge, LocalSky, Meter, MeterCell, Region, StatusBadge, StatusDot } from "./ui/status"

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
// CPU, the last three minutes in the bar's place.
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

// The rate now, its share of the configured link where one is set, and the total.
// The bar keeps its place without a link speed, so the totals of cards in a
// row stay level; `total` is null for a node that has never reported.
function RateCell({ dir, value, bandwidth, total }: { dir: "down" | "up"; value: number | null; bandwidth?: number; total: number | null }) {
  const mbps = value != null ? (value * 8) / 1e6 : null
  const share = mbps != null && bandwidth ? Math.min(100, (mbps / bandwidth) * 100) : null
  const parts = value != null ? rateParts(value) : null
  return (
    <div className="rate" data-dir={dir}>
      <DirValue dir={dir} value={parts ? Number(parts.value) : null} unit={parts?.unit} digits={parts?.value.includes(".") ? 1 : 0} />
      <span className="rate-bar" data-empty={bandwidth && bandwidth > 0 ? undefined : ""} aria-hidden="true"><i style={{ width: `${share ?? 0}%` }}></i></span>
      <span className="rate-sub num">{T("累计 {size}", { size: total == null ? "—" : bytes(total) })}</span>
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

export function NodeCard({ node, beat, onOpen, index = 0, href, ghost }: { node: Node; beat?: number; onOpen: (node: Node) => void; index?: number; href?: string; ghost?: boolean }) {
  const f = nodeFacts(node)
  const down = outage(node)
  const exp = expiry(node)
  const pending = T("待上报")
  return (
    <article className={cx("node-card", ghost && "is-ghost")} aria-hidden={ghost || undefined} data-status={ghost ? undefined : f.status} data-tone={ghost ? undefined : f.tone} style={{ "--i": index } as CSSProperties}>
      <header className="nc-head">
        <div className="nc-title">
          <h3>
            <Region code={node.country} />
            <a className="nc-link" href={ghost ? undefined : href || `/node/${node.id}`} onClick={(e) => openNode(e, node, onOpen)}>{node.name}</a>
            <LocalSky code={node.country} />
          </h3>
          <p className="nc-meta">{systemLine(node)}</p>
        </div>
        <StatusBadge node={node} beat={beat} />
      </header>
      {down && (
        <p className="nc-alert" data-tone={down.tone}>
          <Icon name={down.tone === "bad" ? "wifi-off" : "loader-circle"} size={14} className={down.tone === "warn" ? "spin" : ""} />
          <span>{down.text}</span>
        </p>
      )}
      <div className="nc-meters">
        <MeterRow
          label="CPU"
          pct={f.cpu}
          detail={f.m ? T("负载 {load}", { load: f.m.load[0].toFixed(2) }) : node.cpu_cores ? `${node.cpu_cores} vCPU` : pending}
          trend={<Sparkline points={spark(node.id)} get={(p) => p.cpu} max={100} fixed beat={beat} height={28} color="var(--trend)" />}
        />
        <MeterRow label={T("内存")} pct={f.mem} detail={f.m ? pair(f.m.mem_used, f.m.mem_total) : node.mem_total ? bytes(node.mem_total) : pending} />
        <MeterRow label={T("磁盘")} pct={f.disk} detail={f.m ? pair(f.m.disk_used, f.m.disk_total) : node.disk_total ? bytes(node.disk_total) : pending} />
      </div>
      <div className="nc-net">
        <RateCell dir="down" value={f.m ? f.m.net_rx : null} bandwidth={node.bandwidth_down} total={f.status === "never" ? null : node.total_rx} />
        <RateCell dir="up" value={f.m ? f.m.net_tx : null} bandwidth={node.bandwidth_up} total={f.status === "never" ? null : node.total_tx} />
      </div>
      <QuotaBar node={node} />
      <footer className="nc-foot">
        <span className="nc-price">{price(node)}</span>
        <span className={`ink-${exp.tone}`}>{exp.text}</span>
        <span>{T("连续在线")} <b>{continuousUptime(node)}</b></span>
        <span className="nc-boot">{T("本次启动")} <b>{f.m ? uptime(f.m.uptime) : "—"}</b></span>
      </footer>
    </article>
  )
}

export function NodeRows({ nodes, beat, onOpen, labelledBy, stale, ghost }: { nodes: Node[]; beat?: number; onOpen: (node: Node) => void; labelledBy?: string; stale?: boolean; ghost?: boolean }) {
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
          {nodes.map((node) => {
            const f = nodeFacts(node)
            const used = f.status === "never" ? null : monthUsage(node)
            const quota = node.traffic_limit > 0 && used != null ? (used / node.traffic_limit) * 100 : null
            return (
              <tr key={node.id} data-status={f.status} data-tone={f.tone}>
                <th scope="row" className="nl-node">
                  <span className="nl-name">
                    <Region code={node.country} />
                    <a href={ghost ? undefined : `/node/${node.id}`} onClick={(e) => openNode(e, node, onOpen)}>{node.name}</a>
                  </span>
                  <span className="nl-sub">
                    <StatusBadge node={node} beat={beat} compact />
                    <span className="nl-meta">{systemLine(node)}</span>
                  </span>
                </th>
                <td className="nl-cpu">
                  <span className="nl-label">CPU</span>
                  <MeterCell value={f.cpu} trend={<Sparkline points={spark(node.id).slice(-40)} get={(p) => p.cpu} max={100} fixed beat={beat} height={24} color="var(--trend)" />} />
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
                  <span>{continuousUptime(node)}</span>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// The cards or rows before the nodes arrive, drawn by the real card and row.
export function CardSkeleton({ view = "cards" }: { view?: "cards" | "list" }) {
  const ghosts = Array.from({ length: 6 }, (_, i) => ghostNode(i))
  const none = () => {}
  if (view === "list") return <NodeRows nodes={ghosts} onOpen={none} ghost />
  return (
    <div className="card-grid" role="status" aria-label={T("正在加载节点")}>
      {ghosts.map((node, i) => <NodeCard key={node.id} node={node} onOpen={none} index={i} ghost />)}
    </div>
  )
}

// The whole fleet's download and upload over the last three minutes.
function FleetFlow({ nodes, beat }: { nodes: Node[]; beat?: number }) {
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
      <Sparkline points={rx} get={(p) => p.v} max={max} beat={beat} height={48} color="var(--flow-down)" className="flow-rx" fixed />
      <Sparkline points={tx} get={(p) => p.v} max={max} beat={beat} height={48} color="var(--flow-up)" className="flow-tx" fixed />
    </div>
  )
}

// The band above the fleet, balanced on the globe: the nodes on the left, the
// traffic on the right. Each side opens with one large figure (how many are
// up; the rate now), then what makes it up (the states; the last three
// minutes), then, under the rule, a table of three rows. Both tables share
// their columns, download then upload, so the figures line up down each table
// and across the band.

const NO_COUNTS: Record<Connection, number> = { online: 0, reconnecting: 0, offline: 0, never: 0 }

// The states as one bar, each part as long as its count, over a key of four.
// A key entry is the filter for its state; one with no nodes cannot be pressed.
function StatusKey({ counts, filter, setFilter, ghost }: { counts: Record<Connection, number>; filter?: Connection | null; setFilter?: (next: Connection | null) => void; ghost?: boolean }) {
  const total = STATUS_ORDER.reduce((t, k) => t + counts[k], 0)
  return (
    <div className="status-key">
      <div className="status-bar" aria-hidden="true">
        {STATUS_ORDER.map((key) => (ghost || counts[key] > 0) && (
          <i key={key} data-status={ghost ? undefined : key} style={{ flexGrow: ghost ? 1 : counts[key] / (total || 1) }}></i>
        ))}
      </div>
      <div className="status-keys" role={ghost ? undefined : "group"} aria-label={ghost ? undefined : T("按状态筛选")}>
        {STATUS_ORDER.map((key) => (
          <button
            key={key}
            type="button"
            className="status-entry"
            data-status={key}
            aria-pressed={ghost ? undefined : filter === key}
            disabled={ghost || (!counts[key] && filter !== key)}
            onClick={() => setFilter?.(filter === key ? null : key)}
          >
            <StatusDot status={key} />
            <span className="status-entry-label">{T(CONNECTION[key])}</span>
            <b className="status-entry-count num">{ghost ? "0" : counts[key]}</b>
          </button>
        ))}
      </div>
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
  const counts = statusCounts(nodes)
  const live = nodes.filter((n) => n.online && n.metrics)
  const sum = (k: "net_rx" | "net_tx") => live.reduce((t, n) => t + n.metrics![k], 0)
  const located = nodes.some((n) => place(n.country))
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
          <span className="hero-count-rest">{T("/ {total} 台在线", { total: nodes.length })}</span>
        </p>
        <StatusKey counts={counts} filter={filter} setFilter={setFilter} />
      </div>
      {located && <FleetGlobe nodes={nodes} beat={beat} theme={theme} connected={connected} onOpen={onOpen} />}
      <div className={cx("hero-traffic", !connected && "is-stale")}>
        <div className="hero-top">
          <h2 className="hero-title">{connected ? T("实时速率") : T("最后速率")}</h2>
        </div>
        <p className="hero-figure hero-rates">
          <DirValue dir="down" value={rx.value} unit={rx.unit} digits={rx.digits} />
          <DirValue dir="up" value={tx.value} unit={tx.unit} digits={tx.digits} />
        </p>
        <FleetFlow nodes={nodes} beat={beat} />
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
        <StatusKey counts={NO_COUNTS} ghost />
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
  const [filter, setFilter] = useKept<Connection | null>("fleet-filter", null)
  const [query, setQuery] = useKept("fleet-query", "")
  const polling = usePolling()
  const q = query.trim().toLowerCase()
  const shown = nodes.filter((n) => nodeMatches(n, filter, q))
  const clear = () => {
    setFilter(null)
    setQuery("")
  }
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
            {(filter || q) && <button type="button" className="link-button" onClick={clear}>{T("清除筛选")}</button>}
          </div>
          <div className="fleet-tools">
            <SearchField label={T("搜索节点")} placeholder={T("搜索名称、地区或系统")} value={query} onChange={setQuery} />
            <Segmented
              label={T("显示方式")}
              value={view}
              onChange={setView}
              options={[
                { value: "cards", label: T("卡片"), icon: "layout-grid" },
                { value: "list", label: T("列表"), icon: "list" },
              ]}
            />
          </div>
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
          <NodeRows nodes={shown} beat={beat} onOpen={onOpen} labelledBy="fleet-list-title" stale={!connected} />
        ) : (
          <div className={cx("card-grid", !connected && "is-stale")}>
            {shown.map((n, i) => <NodeCard key={n.id} node={n} beat={beat} onOpen={onOpen} index={i} />)}
          </div>
        )}
        </div>
      </section>
    </>
  )
}
