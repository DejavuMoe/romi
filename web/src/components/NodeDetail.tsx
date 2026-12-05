import { useEffect, useRef, useState, type ReactNode } from "react"

import { place } from "../../../shared/geo.ts"
import { T } from "../../../shared/i18n.ts"
import { api, spark, type Node, type Spark } from "../lib/api"
import { bandwidth, bytes, continuousUptime, date, dateTime, expiry, MODES, osName, pair, price, probeStep, rateParts, tone, uptime } from "../lib/format"
import { cx, plainClick, useNow } from "../lib/hooks"
import { HistoryChart, HistoryTable, QuotaBar, Ring, Sparkline, type ChartKind, type ChartSeries, type ColumnKind } from "./charts"
import { nodeFacts, outage } from "./Fleet"
import { Globe } from "./Globe"
import { Button, Segmented, Switch, Tabs } from "./ui/controls"
import { CopyValue, Empty, Notice, Skeleton } from "./ui/feedback"
import { Icon, type IconName } from "./ui/icon"
import { AnimatedNumber, Fact, LocalSky, Meter, Region, StatusBadge } from "./ui/status"

type Point = {
  ts: number
  step?: number
  cpu: number | null
  mem_used: number | null
  disk_used: number | null
  net_rx: number | null
  net_tx: number | null
  procs?: number | null
  tcp?: number | null
  udp?: number | null
  zram_used?: number | null
  swap_disk_used?: number | null
}
// `latency` is the bucket's median round trip, null when every probe in it timed
// out. `band` is the range its answers spanned, absent when they spanned nothing.
// `loss` is the percentage that timed out, absent when none did.
type PingPoint = {
  task_id: number
  ts: number
  latency: number | null
  band?: [number, number]
  loss?: number
}
type History = {
  metrics: Point[]
  ping: PingPoint[]
  /** Probe names by id, sent alongside the samples they label. */
  probes: Record<string, string>
  /** How often each probe runs, in seconds, by id. */
  intervals?: Record<string, number>
  /**
   * Proportion of the whole window each probe lost, by id, absent for probes
   * that lost nothing. Sent because it cannot be derived here: every bucket's
   * `loss` is already a percentage of that bucket, so the sample counts it was
   * divided by are unavailable. Averaging them would weight a bucket holding one
   * sample equally with one holding twelve.
   */
  loss?: Record<string, number>
}

const RANGES = [
  { hours: 1, label: "1 小时" },
  { hours: 6, label: "6 小时" },
  { hours: 24, label: "24 小时" },
  { hours: 168, label: "7 天" },
]
const ADMIN_RANGES = [...RANGES, { hours: 720, label: "30 天" }, { hours: 2160, label: "90 天" }, { hours: 8760, label: "1 年" }]
// Latency stops at a day: these are the windows in which every ping remains on
// the chart, and a week of probe history is outside this page's purpose.
const LATENCY_RANGES = RANGES.filter((r) => r.hours <= 24)

type Tab = "resources" | "traffic" | "latency"

/**
 * Hampel filter (Hampel 1974). A point more than `sigmas` robust deviations
 * from its window's median is replaced by that median, while everything else
 * passes through unchanged, which is what distinguishes it from a rolling
 * median or a moving average. 1.4826 rescales the median absolute deviation to
 * a standard deviation for normally distributed data.
 */
function despike(values: (number | null)[], window = 7, sigmas = 3): (number | null)[] {
  const half = window >> 1
  const med = (xs: number[]) => {
    const s = xs.slice().sort((a, b) => a - b)
    return s.length ? (s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null
  }
  return values.map((v, i) => {
    // A timeout is a gap rather than a high reading: neither smoothed, nor
    // counted towards what its neighbours are compared against.
    if (v == null) return v
    const near = values.slice(Math.max(0, i - half), i + half + 1).filter((x): x is number => x != null)
    const mid = med(near) ?? v
    const mad = med(near.map((x) => Math.abs(x - mid))) ?? 0
    return mad > 0 && Math.abs(v - mid) > sigmas * 1.4826 * mad ? mid : v
  })
}

/** The smallest spacing between samples, which is the bucket width. */
function stepOf(ts: number[], fallback = 60) {
  let step = Infinity
  for (let i = 1; i < ts.length; i++) if (ts[i] > ts[i - 1]) step = Math.min(step, ts[i] - ts[i - 1])
  return Number.isFinite(step) ? step : fallback
}

/**
 * The node's history for one window. The first answer replaces nothing, or
 * another range of the same series; a
 * later refresh keeps what is on screen until it lands, and a failed one keeps
 * it too, with the error beside it. The next refresh is scheduled a minute
 * after the previous one completes, so a slow query never overlaps itself.
 */
function useHistory(id: number, hours: number, series: "metrics" | "ping") {
  const key = `${id}/${hours}/${series}`
  const [state, setState] = useState<{ key: string; data: History | null; error: string; busy: boolean }>({ key: "", data: null, error: "", busy: false })
  const again = useRef<() => Promise<void>>(() => Promise.resolve())
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false
    // What this screen can resolve, in device pixels, which is the unit the line
    // is drawn in. The hub only thins further, so an approximate figure suffices.
    const points = Math.round(innerWidth * (devicePixelRatio || 1))
    const load = async (refresh: boolean) => {
      if (inFlight || controller.signal.aborted) return
      clearTimeout(timer)
      inFlight = true
      if (refresh) setState((s) => ({ ...s, busy: true }))
      try {
        const data = await api<History>(`/nodes/${id}/metrics?hours=${hours}&points=${points}&series=${series}`, { signal: controller.signal })
        if (!controller.signal.aborted) setState({ key, data, error: "", busy: false })
      } catch (e) {
        // Kept apart from an empty answer: a refused request and an empty window
        // are different, and the hub has reason to refuse this one -- it caps
        // concurrent history queries over its reader pool.
        if (!controller.signal.aborted) setState((s) => ({ key, data: s.key === key ? s.data : null, error: T((e as Error).message) || T("网络错误"), busy: false }))
      } finally {
        inFlight = false
        if (!controller.signal.aborted) timer = setTimeout(() => void load(true), 60_000)
      }
    }
    again.current = () => load(true)
    void load(false)
    return () => {
      controller.abort()
      clearTimeout(timer)
      again.current = () => Promise.resolve()
    }
  }, [id, hours, series, key])
  // Another node's answer, or another series', is none of this one's. Another
  // range of the same series is the same charts over a different span, so it
  // stays on screen, dimmed, until the range asked for arrives.
  const current = state.key === key
  const [shownId, , shownSeries] = state.key.split("/")
  const related = shownId === String(id) && shownSeries === series
  return { data: current || related ? state.data : null, error: current ? state.error : "", busy: !current || state.busy, retry: () => again.current() }
}

const CYCLE_DAYS: Record<string, number> = { monthly: 30, quarterly: 91, semiannual: 182, yearly: 365, biennial: 730, triennial: 1095 }

/**
 * Swap on disk, apart from ZRAM. The kernel's swap total counts ZRAM devices
 * too; an Agent that reports the disk part on its own is read for that, an
 * older one for the whole.
 */
function diskSwap(node: Node) {
  const m = node.online ? node.metrics : null
  const total = m ? (m.swap_disk_total ?? m.swap_total) : node.swap_total
  const used = m ? (m.swap_disk_used ?? m.swap_used) : null
  return { total, used, pct: used != null && total > 0 ? (used / total) * 100 : null }
}

/**
 * One reading on one line: what it is, its value now, how it stands (a meter
 * for a share of a whole, the last three minutes for what moves) and what it
 * is made of. The rows of a group share their columns, so values, graphs and
 * details line up. `off` names a value that does not exist on this node; it
 * reads as a dash.
 */
function Reading({ label, dir, value, unit, digits = 0, tone: t, detail, meter, trend, get, beat, color, off }: {
  label: ReactNode
  dir?: "down" | "up"
  value: number | null
  unit?: string
  digits?: number
  tone?: string
  detail: ReactNode | (string | false | null | undefined)[]
  meter?: number | null
  trend?: Spark[]
  get?: (p: Spark) => number | null | undefined
  beat?: number
  color?: string
  off?: string | null
}) {
  const parts = Array.isArray(detail) ? detail.filter(Boolean).join(" · ") : detail
  return (
    <div className="reading" data-tone={t}>
      <span className="reading-label">
        {dir && <span className="band-arrow" data-dir={dir} aria-hidden="true">{dir === "down" ? "↓" : "↑"}</span>}
        {label}
      </span>
      <span className="reading-value num">
        {value == null ? (
          <>—{off && <span className="sr-only">{off}</span>}</>
        ) : (
          <>
            <AnimatedNumber key={unit} value={value} format={(v) => v.toFixed(digits)} />
            {unit && <span className="unit">{unit}</span>}
          </>
        )}
      </span>
      <span className="reading-graph">
        {trend && get ? <Sparkline points={trend} get={get} beat={beat} height={28} color={color} /> : <Meter value={meter ?? null} />}
      </span>
      <span className="reading-detail num">{parts}</span>
    </div>
  )
}

/**
 * What the node is doing now. Levels on the left, each a share of its whole;
 * what moves on the right, each with its last three minutes. Swap is on disk:
 * a row of its own, not part of the memory.
 */
function ReadingsPanel({ node, beat }: { node: Node; beat?: number }) {
  const f = nodeFacts(node)
  const m = f.m
  const never = f.status === "never"
  const pending = T("待上报")
  const trend = spark(node.id)
  const swap = diskSwap(node)
  const swapOn = swap.total > 0
  const rate = (v: number | null) => {
    if (v == null) return { value: null }
    const p = rateParts(v)
    return { value: Number(p.value), unit: p.unit, digits: p.value.includes(".") ? 1 : 0 }
  }
  const rx = rate(m ? m.net_rx : null), tx = rate(m ? m.net_tx : null)
  // The highest value in the live buffer, which holds the last three minutes.
  const high = (key: "procs") => {
    const values = trend.map((p) => p[key]).filter((v): v is number => v != null)
    return values.length ? T("3 分钟最高 {n}", { n: Math.max(...values) }) : never ? pending : "—"
  }
  return (
    <section className="panel readings" aria-label={T("实时读数")}>
      <div className="readings-group">
        <Reading label="CPU" value={f.cpu} unit="%" tone={tone(f.cpu)} meter={f.cpu} detail={m ? T("负载 {load}", { load: m.load.map((v) => v.toFixed(2)).join(" · ") }) : never ? pending : "—"} />
        <Reading label={T("内存")} value={f.mem} unit="%" tone={tone(f.mem)} meter={f.mem} detail={m ? [pair(m.mem_used, m.mem_total), (m.zram_total ?? 0) > 0 && `ZRAM ${bytes(m.zram_used ?? 0)}`] : node.mem_total ? bytes(node.mem_total) : pending} />
        <Reading label="Swap" value={swapOn ? swap.pct : null} unit="%" tone={swapOn ? tone(swap.pct) : "muted"} meter={swap.pct} off={!swapOn && !never ? T("未启用") : null} detail={swapOn ? (swap.used != null ? pair(swap.used, swap.total) : bytes(swap.total)) : never ? pending : ""} />
        <Reading label={T("磁盘")} value={f.disk} unit="%" tone={tone(f.disk)} meter={f.disk} detail={m ? pair(m.disk_used, m.disk_total) : node.disk_total ? bytes(node.disk_total) : pending} />
      </div>
      <div className="readings-group">
        <Reading dir="down" label={T("下载")} value={rx.value} unit={rx.unit} digits={rx.digits} trend={trend} get={(p) => p.rx} beat={beat} color="var(--flow-down)" detail={never ? pending : T("今日 {size}", { size: bytes(node.day_rx) })} />
        <Reading dir="up" label={T("上传")} value={tx.value} unit={tx.unit} digits={tx.digits} trend={trend} get={(p) => p.tx} beat={beat} color="var(--flow-up)" detail={never ? pending : T("今日 {size}", { size: bytes(node.day_tx) })} />
        <Reading label={T("连接")} value={m ? m.tcp + m.udp : null} trend={trend} get={(p) => p.tcp} beat={beat} color="var(--trend)" detail={m ? `TCP ${m.tcp} · UDP ${m.udp}` : never ? pending : "—"} />
        <Reading label={T("进程")} value={m ? m.procs : null} trend={trend} get={(p) => p.procs} beat={beat} color="var(--trend)" detail={high("procs")} />
      </div>
    </section>
  )
}

/** What the machine is, by kind. Sizes are read with their use in the readings. */
function NodeSpecs({ node }: { node: Node }) {
  const pending = T("待上报")
  const join = (...xs: (string | false | 0 | undefined)[]) => xs.filter(Boolean).join(" · ")
  return (
    <dl className="detail-specs">
      <div className="spec">
        <dt>{T("系统")}</dt>
        <dd>{node.os ? osName(node.os) : pending}</dd>
        <dd className="spec-sub">{join(node.kernel, node.virt && node.virt.toUpperCase()) || "—"}</dd>
      </div>
      <div className="spec">
        <dt>{T("处理器")}</dt>
        <dd>{node.cpu_name || pending}</dd>
        <dd className="spec-sub num">{join(node.cpu_cores && `${node.cpu_cores} vCPU`, node.arch) || "—"}</dd>
      </div>
      <div className="spec">
        <dt>{T("带宽")}</dt>
        <dd className="num">↓ {bandwidth(node.bandwidth_down)}</dd>
        <dd className="num">↑ {bandwidth(node.bandwidth_up)}</dd>
      </div>
    </dl>
  )
}

/**
 * What the node costs and what it has moved this period, across one row: the
 * bill, the period's allowance, then how traffic is counted and its total.
 * Today's traffic is with the rates; the reset day is under the allowance.
 */
function BillingTrafficPanel({ node, threshold }: { node: Node; threshold: number }) {
  const exp = expiry(node)
  const days = CYCLE_DAYS[node.billing_cycle] || 30
  const left = exp.days == null ? null : Math.max(0, exp.days)
  return (
    <section className="panel billing-panel" aria-labelledby="billing-title">
      <h2 id="billing-title" className="panel-title"><Icon name="wallet" size={16} />{T("账单与流量")}</h2>
      <div className="billing-grid">
        <div className="billing-main">
          <Ring value={left ?? days} max={days} size={56} stroke={5} tone={exp.tone === "bad" ? "bad" : exp.tone === "warn" ? "warn" : exp.days == null ? "muted" : "accent"}>
            {exp.days == null ? "∞" : exp.days < 0 ? "!" : <>{exp.days}<span className="ring-unit">{T("天")}</span></>}
          </Ring>
          <div className="billing-text">
            <strong className="num">{price(node)}</strong>
            <span className={`ink-${exp.tone}`}>{exp.text}</span>
            {node.expires_at && <span className="muted num">{T("{date} 到期", { date: date(node.expires_at) })}</span>}
          </div>
        </div>
        <div className="billing-quota"><QuotaBar node={node} threshold={threshold} /></div>
        <dl className="facts billing-facts">
          <Fact label={T("流量计算方式")}>{T(MODES[node.traffic_mode] ?? MODES.sum)}</Fact>
          <Fact label={T("累计")}><span className="num">↓ {bytes(node.total_rx)} · ↑ {bytes(node.total_tx)}</span></Fact>
        </dl>
      </div>
    </section>
  )
}

/** Addresses, the Agent's release, the access id and the note: the panel's alone. */
function AccessPanel({ node }: { node: Node }) {
  // The address the Agent connected from stands in for a family it did not report.
  const v6 = node.ip?.includes(":")
  return (
    <section className="panel" aria-labelledby="access-title">
      <h2 id="access-title" className="panel-title"><Icon name="key-round" size={16} />{T("接入")}</h2>
      <dl className="facts facts-4">
        <Fact label="IPv4"><CopyValue value={node.ipv4 || (v6 ? undefined : node.ip)} label=" IPv4" /></Fact>
        <Fact label="IPv6"><CopyValue value={node.ipv6 || (v6 ? node.ip : undefined)} label=" IPv6" /></Fact>
        <Fact label={T("接入标识")}><CopyValue value={`node-${node.id}`} label={T("接入标识")} /></Fact>
        <Fact label={T("Agent 版本")} mono>{node.agent_version || T("未上报")}</Fact>
        {node.remark && <Fact wide label={T("备注")}>{node.remark}</Fact>}
      </dl>
    </section>
  )
}

function HistorySection({ node, admin }: { node: Node; admin: boolean }) {
  const [tab, setTab] = useState<Tab>("resources")
  // Each tab keeps its own range: a 7-day trend and a 1-hour trace answer
  // different questions.
  const [ranges, setRanges] = useState<Record<Tab, number>>({ resources: 24, traffic: 24, latency: 6 })
  const [hover, setHover] = useState<number | null>(null)
  const [asTable, setAsTable] = useState(false)
  const [smooth, setSmooth] = useState(false)
  const hours = ranges[tab]
  const { data, error, busy, retry } = useHistory(node.id, hours, tab === "latency" ? "ping" : "metrics")
  // Held as times rather than sample positions, so the minute refresh leaves it
  // on the same moments. It belongs to one tab and range.
  const view = `${tab}/${hours}`
  const [zoomAt, setZoomAt] = useState<{ view: string; range: [number, number] } | null>(null)
  const zoom = zoomAt?.view === view ? zoomAt.range : null
  const setZoom = (range: [number, number] | null) => setZoomAt(range ? { view, range } : null)
  const available = tab === "latency" ? LATENCY_RANGES : admin ? ADMIN_RANGES : RANGES

  const metrics = data?.metrics ?? []
  const ping = data?.ping ?? []
  const now = useNow(60_000)
  const last = Math.max(0, ...(tab === "latency" ? ping : metrics).map((p) => p.ts))
  const end = Math.max(Math.floor(now / 60_000) * 60, last)
  const domain: [number, number] = zoom || [end - hours * 3600, end]

  const ts = metrics.map((p) => p.ts)
  const step = metrics[0]?.step ?? stepOf(ts)
  const m = node.online ? node.metrics : null
  const off = (enabled: boolean | undefined) => (enabled === false ? "—" : null)
  const swap = diskSwap(node)
  const charts: { title: string; kind: ChartKind; wide?: boolean; max?: number; summary?: string; series: ChartSeries[] }[] =
    tab === "resources"
      ? [
          { title: "CPU", kind: "percent", series: [{ key: "cpu", label: "CPU", color: "var(--trend)", values: metrics.map((p) => p.cpu) }] },
          {
            title: T("内存"),
            kind: "bytes",
            max: node.mem_total || undefined,
            summary: T("物理内存 {size}", { size: bytes(node.mem_total) }),
            series: [
              { key: "ram", label: "RAM", color: "var(--trend)", values: metrics.map((p) => p.mem_used) },
              { key: "zram", label: "ZRAM", color: "var(--series-3)", dash: "5 3", area: false, values: metrics.map((p) => p.zram_used), status: off(m ? m.zram_devices !== 0 : undefined) },
            ],
          },
          // Swap lives on disk, not in memory: its own chart, against its own
          // size, and none on a node without swap space.
          ...(swap.total > 0
            ? [{
                title: "Swap",
                kind: "bytes" as ChartKind,
                max: swap.total,
                summary: T("总量 {size}", { size: bytes(swap.total) }),
                series: [{ key: "swap", label: "Swap", color: "var(--trend)", values: metrics.map((p) => p.swap_disk_used) }],
              }]
            : []),
          { title: T("磁盘"), kind: "percent", series: [{ key: "disk", label: T("磁盘"), color: "var(--trend)", values: metrics.map((p) => (p.disk_used == null || !node.disk_total ? null : (p.disk_used / node.disk_total) * 100)) }] },
          { title: T("进程数"), kind: "count", series: [{ key: "procs", label: T("进程"), color: "var(--trend)", values: metrics.map((p) => p.procs) }] },
          {
            title: T("TCP / UDP 连接"),
            kind: "count",
            series: [
              { key: "tcp", label: "TCP", color: "var(--trend)", values: metrics.map((p) => p.tcp) },
              { key: "udp", label: "UDP", color: "var(--series-3)", area: false, values: metrics.map((p) => p.udp) },
            ],
          },
        ]
      : tab === "traffic"
        ? [
            {
              title: T("网络速率"),
              kind: "rate",
              wide: true,
              series: [
                { key: "rx", label: T("下载"), color: "var(--flow-down)", values: metrics.map((p) => p.net_rx) },
                { key: "tx", label: T("上传"), color: "var(--flow-up)", area: false, values: metrics.map((p) => p.net_tx) },
              ],
            },
          ]
        : []

  // One chart per probe that reported, labelled from the names the samples
  // arrived with. Timeouts are kept: dropping them would draw a probe losing
  // half its packets as an unbroken line.
  const probes = [...new Set(ping.map((p) => p.task_id))].map((id) => {
    const rows = ping.filter((p) => p.task_id === id)
    return { id, name: data?.probes?.[id] ?? T("探测 {id}", { id }), rows, loss: data?.loss?.[id] ?? 0, interval: data?.intervals?.[id] }
  })

  const inWindow = (t: number) => t >= domain[0] && t <= domain[1]
  // Transfer inside the visible window, from the bucket rates. A bucket counts
  // for the part of it the window covers: the one still being filled has not
  // lasted a whole step, and the one the window opens in started before it.
  const moved = (k: "net_rx" | "net_tx") => metrics.reduce((t, p) => {
    const covered = Math.min(p.ts + (p.step ?? step), domain[1]) - Math.max(p.ts, domain[0])
    return covered > 0 ? t + (p[k] ?? 0) * covered : t
  }, 0)
  const peak = (values: (number | null | undefined)[]) => Math.max(0, ...values.filter((v, i): v is number => v != null && inWindow(ts[i])))
  // An odd count would leave the last row half empty, so the first chart takes
  // the whole row and the rest pair up.
  const lead = (count: number, i: number) => count % 2 === 1 && i === 0
  const summary = (c: (typeof charts)[number]) =>
    c.summary ?? (c.kind === "percent"
      ? T("峰值 {pct}%", { pct: peak(c.series[0].values).toFixed(0) })
      : c.kind === "rate"
        ? T("此时段 ↓ {down} · ↑ {up}", { down: bytes(moved("net_rx")), up: bytes(moved("net_tx")) })
        : T("峰值 {value}", { value: peak(c.series[0].values) }))

  const nothing = tab === "latency" ? !probes.length : !metrics.length
  const tabs: { value: Tab; label: string; icon: IconName }[] = [
    { value: "resources", label: T("资源"), icon: "cpu" },
    { value: "traffic", label: T("流量"), icon: "arrow-down-up" },
    { value: "latency", label: T("监测"), icon: "radar" },
  ]
  const skeletons = tab === "resources" ? (swap.total > 0 ? 6 : 5) : 1
  // Probes report at their own times, so the latency table lists every time any
  // of them has and looks each one up by time, never by position. It reads the
  // same figures the charts draw, smoothed when they are.
  const latencyRows = () => {
    const times = [...new Set(ping.map((p) => p.ts))].sort((a, b) => a - b)
    const columns = probes.flatMap((p) => {
      const raw = p.rows.map((r) => r.latency)
      const values = smooth ? despike(raw) : raw
      const index = new Map(p.rows.map((r, i) => [r.ts, i]))
      const column = (get: (i: number) => number | null) => times.map((t) => {
        const i = index.get(t)
        return i === undefined ? null : get(i)
      })
      return [
        { title: p.name, kind: "ms" as ColumnKind, series: [{ key: "latency", label: T("延迟"), values: column((i) => values[i]) }] },
        { title: p.name, kind: "loss" as ColumnKind, series: [{ key: "loss", label: T("丢包"), values: column((i) => p.rows[i].loss ?? 0) }] },
      ]
    })
    return { ts: times, charts: columns, step: stepOf(times) }
  }
  const tableLabel = T("{tab}历史 · {range}", {
    tab: tabs.find((t) => t.value === tab)!.label,
    range: zoom ? `${dateTime(zoom[0] * 1000)} – ${dateTime(zoom[1] * 1000)}` : T((available.find((r) => r.hours === hours) ?? available[0]).label),
  })
  const coarse = matchMedia("(pointer: coarse)").matches

  let body: ReactNode
  if (!data)
    body = error ? (
      <Empty error title={T("历史加载失败")} detail={error} action={T("重试")} onAction={retry} />
    ) : (
      <div className="chart-grid" role="status" aria-label={T("正在加载")}>
        {Array.from({ length: skeletons }, (_, i) => <Skeleton key={i} className={cx("chart-skeleton", lead(skeletons, i) && "is-lead")} />)}
      </div>
    )
  else if (nothing)
    body = <Empty icon="history" title={T("暂无历史数据")} detail={tab === "latency" ? T("此节点没有分配监测任务，或还没有结果。") : T("收到采样后，历史会显示在这里。")} />
  else if (asTable) {
    const table = tab === "latency" ? latencyRows() : { ts, charts, step }
    body = <HistoryTable key={`${tab}-${hours}-${zoom ? zoom.join("-") : "all"}`} ts={table.ts} charts={table.charts} step={table.step} domain={domain} label={tableLabel} median={tab === "latency"} />
  }
  else if (tab === "latency")
    body = (
      <div className="chart-grid">
        {probes.map((p, i) => {
          const rowTs = p.rows.map((r) => r.ts)
          const raw = p.rows.map((r) => r.latency)
          // The band stays raw: it exists to show what the smoothed line omits.
          const values = smooth ? despike(raw) : raw
          const answered = values.filter((v): v is number => v != null).sort((a, b) => a - b)
          const med = answered[Math.floor(answered.length / 2)]
          return (
            <HistoryChart
              key={p.id}
              lead={lead(probes.length, i)}
              height={lead(probes.length, i) ? 208 : 176}
              title={p.name}
              // Unrounded below 1%, since rounding would render 0.28% and 0.00%
              // as the same figure.
              summary={T("中位 {ms} ms · 丢包 {loss}%", { ms: med ? Math.round(med) : "—", loss: p.loss.toFixed(p.loss < 1 ? 2 : 1) })}
              ts={rowTs}
              kind="ms"
              step={probeStep(stepOf(rowTs), p.interval)}
              domain={domain}
              hover={hover}
              onHover={setHover}
              onZoom={setZoom}
              loss={p.rows.map((r) => r.loss ?? 0)}
              series={[{ key: "latency", label: T("延迟"), color: "var(--trend)", values, band: p.rows.map((r) => r.band ?? null), area: false }]}
            />
          )
        })}
      </div>
    )
  else
    body = (
      <div className="chart-grid">
        {charts.map((c, i) => (
          <HistoryChart
            key={c.title}
            lead={lead(charts.length, i)}
            title={c.title}
            summary={summary(c)}
            ts={ts}
            kind={c.kind}
            step={step}
            domain={domain}
            hover={hover}
            onHover={setHover}
            onZoom={setZoom}
            height={c.wide ? 260 : lead(charts.length, i) ? 208 : 192}
            max={c.max}
            series={c.series}
          />
        ))}
      </div>
    )

  return (
    <section className="history" aria-labelledby="history-title">
      <div className="history-bar">
        <h2 id="history-title" className="section-title">{T("历史")}</h2>
        <Tabs tabs={tabs} value={tab} onChange={setTab} label={T("历史类型")} idPrefix="history" />
        <div className="history-tools">
          <Segmented
            size="sm"
            label={T("时间范围")}
            value={String(hours)}
            onChange={(v) => setRanges({ ...ranges, [tab]: Number(v) })}
            options={available.map((r) => ({ value: String(r.hours), label: T(r.label) }))}
          />
          {tab === "latency" && <Switch checked={smooth} onChange={setSmooth} label={T("平滑")} />}
          <Segmented
            size="sm"
            className="history-view"
            label={T("历史显示方式")}
            value={asTable ? "table" : "chart"}
            onChange={(v) => setAsTable(v === "table")}
            options={[{ value: "chart", label: T("图表"), icon: "activity" }, { value: "table", label: T("表格"), icon: "list" }]}
          />
        </div>
      </div>
      {zoom && (
        <div className="zoom-note">
          <Icon name="search" size={14} />
          <span className="num">{dateTime(zoom[0] * 1000)} – {dateTime(zoom[1] * 1000)}</span>
          <button type="button" className="link-button" onClick={() => setZoom(null)}>{T("恢复完整范围")}</button>
        </div>
      )}
      {data && error && (
        <Notice tone="bad" action={<Button size="sm" icon="refresh-cw" busy={busy} onClick={retry}>{T("重试")}</Button>}>
          {T("历史刷新失败：{error}。当前显示上次成功读取的数据。", { error })}
        </Notice>
      )}
      <div id={`history-panel-${tab}`} role="tabpanel" aria-labelledby={`history-${tab}`} className={cx("history-body hold-view", data && busy && "is-loading")}>
        {body}
        {!asTable && (data ? !nothing : !error) && <p className="history-hint">{coarse ? T("按住滑动读数 · 用上方范围切换时段") : T("拖动放大 · 双击恢复")}</p>}
      </div>
    </section>
  )
}

/**
 * One node: what it is, what it is doing now, the billing period and its
 * history. The panel passes `admin` for the long ranges and the fields only it
 * receives.
 */
export function NodeDetail({ node, beat, theme, admin = false, onBack, backLabel, backHref = "/", onManage, threshold = 80 }: {
  node: Node
  beat?: number
  theme?: string
  admin?: boolean
  onBack: () => void
  backLabel?: string
  backHref?: string
  onManage?: (node: Node) => void
  threshold?: number
}) {
  const f = nodeFacts(node)
  const at = place(node.country)
  const down = outage(node)
  const m = f.m
  return (
    <article className="detail" data-status={f.status}>
      <a className="back-link" href={backHref} onClick={(e) => { if (!plainClick(e)) return; e.preventDefault(); onBack() }}>
        <Icon name="arrow-left" size={16} />
        {backLabel ?? T("全部节点")}
      </a>
      <header className="detail-head">
        <div className="detail-id">
          <div className="detail-where">
            {node.country ? <Region code={node.country} full /> : <span className="muted">{T("未定位")}</span>}
            <LocalSky code={node.country} text />
            {admin && !node.public && <span className="tag"><Icon name="lock" size={12} />{T("私有")}</span>}
          </div>
          <h1 className="detail-name">{node.name}</h1>
          <p className="detail-line num">
            <StatusBadge node={node} beat={beat} />
            <span>{T("连续在线")} <b>{continuousUptime(node)}</b></span>
            <span>{T("本次启动")} <b>{m ? uptime(m.uptime) : "—"}</b></span>
            {!node.online && node.last_seen > 0 && <span>{T("最后上报")} <b>{dateTime(node.last_seen * 1000)}</b></span>}
          </p>
          {onManage && (
            <div className="detail-actions">
              <Button kind="primary" icon="sliders-horizontal" onClick={() => onManage(node)}>{T("管理节点")}</Button>
            </div>
          )}
        </div>
        <NodeSpecs node={node} />
        {at && <Globe variant="detail" nodes={[node]} lon={at[0]} lat={at[1]} size={136} theme={theme} beat={beat} />}
      </header>
      {down && <Notice tone={down.tone} icon={down.tone === "bad" ? "wifi-off" : "loader-circle"}>{T("{text}。历史数据仍可查看。", { text: down.text })}</Notice>}
      {f.status === "never" && <Notice icon="clock">{T("此节点还没有上报。安装 Agent 后，实时数据和历史会显示在这里。")}</Notice>}
      <ReadingsPanel node={node} beat={beat} />
      <BillingTrafficPanel node={node} threshold={threshold} />
      {admin && <AccessPanel node={node} />}
      <HistorySection key={node.id} node={node} admin={admin} />
    </article>
  )
}
