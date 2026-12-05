import { useEffect, useRef, useState, type ReactNode } from "react"

import { T } from "../../../shared/i18n.ts"
import { api, spark, type Node } from "../lib/api"
import { bandwidth, bytes, continuousUptime, date, dateTime, expiry, MODES, osName, pair, price, probeStep, rateParts, tone, uptime } from "../lib/format"
import { cx, plainClick, useNow } from "../lib/hooks"
import { HistoryChart, HistoryTable, QuotaBar, Sparkline, type ChartKind, type ChartSeries, type ColumnKind } from "./charts"
import { nodeFacts, outage } from "./Fleet"
import { Button, Segmented, Select, Switch, Tabs } from "./ui/controls"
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

function useNarrow() {
  const query = "(max-width: 767px)"
  const [narrow, setNarrow] = useState(() => matchMedia(query).matches)
  useEffect(() => {
    const mq = matchMedia(query)
    const sync = () => setNarrow(mq.matches)
    sync()
    mq.addEventListener("change", sync)
    return () => mq.removeEventListener("change", sync)
  }, [])
  return narrow
}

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
 * One live figure in its own tile: what it is, its value now, how it stands and
 * what it is made of. `off` names a value that does not exist on this node; it
 * reads as a dash.
 */
function Reading({ label, value, unit = "%", digits = 0, tone: t, detail, graph, off }: {
  label: ReactNode
  value: ReactNode | number | null
  unit?: string
  digits?: number
  tone?: string
  detail: ReactNode | (string | false | null | undefined)[]
  graph: ReactNode
  off?: string | null
}) {
  const parts = Array.isArray(detail) ? detail.filter(Boolean).join(" · ") : detail
  return (
    <div className="reading" data-tone={t}>
      <span className="reading-label">{label}</span>
      <span className="reading-value num">
        {value == null ? (
          <>—{off && <span className="sr-only">{off}</span>}</>
        ) : typeof value === "number" ? (
          <>
            <AnimatedNumber value={value} format={(v) => v.toFixed(digits)} />
            <span className="unit">{unit}</span>
          </>
        ) : value}
      </span>
      <span className="reading-graph">{graph}</span>
      <span className="reading-detail num">{parts}</span>
    </div>
  )
}

/** A rate with its arrow, its figure and its unit, as a tile shows it. */
function Rate({ dir, value }: { dir: "down" | "up"; value: number | null }) {
  const p = value == null ? null : rateParts(value)
  return (
    <span className="reading-rate" data-dir={dir}>
      <span className="band-arrow" data-dir={dir} aria-hidden="true">{dir === "down" ? "↓" : "↑"}</span>
      <span className="sr-only">{dir === "down" ? T("下载") : T("上传")} </span>
      {p ? <>{p.value}<span className="unit">{p.unit}</span></> : "—"}
    </span>
  )
}

/**
 * What the node is doing now: three levels, each a share of its whole, and the
 * network with its last three minutes. Connections and processes are counts
 * without a whole, so they are one quiet line under the tiles.
 */
function ReadingsPanel({ node }: { node: Node }) {
  const f = nodeFacts(node)
  const m = f.m
  const never = f.status === "never"
  const pending = T("待上报")
  const trend = spark(node.id)
  const swap = diskSwap(node)
  // Download and upload share one scale, so the two traces compare.
  const top = Math.max(10, ...trend.flatMap((p) => [p.rx, p.tx]).filter((v): v is number => v != null).map((v) => v * 1.35))
  const procs = trend.map((p) => p.procs).filter((v): v is number => v != null)
  return (
    <section className="detail-live" aria-label={T("实时读数")}>
      <div className="readings">
        <Reading label="CPU" value={f.cpu} tone={tone(f.cpu)} graph={<Meter value={f.cpu} />} detail={m ? T("负载 {load}", { load: m.load.map((v) => v.toFixed(2)).join(" · ") }) : never ? pending : "—"} />
        <Reading
          label={T("内存")}
          value={f.mem}
          tone={tone(f.mem)}
          graph={<Meter value={f.mem} />}
          detail={m
            ? [pair(m.mem_used, m.mem_total), (m.zram_total ?? 0) > 0 && `ZRAM ${bytes(m.zram_used ?? 0)}`, swap.total > 0 && swap.pct != null && `Swap ${swap.pct.toFixed(0)}%`]
            : node.mem_total ? bytes(node.mem_total) : pending}
        />
        <Reading label={T("磁盘")} value={f.disk} tone={tone(f.disk)} graph={<Meter value={f.disk} />} detail={m ? pair(m.disk_used, m.disk_total) : node.disk_total ? bytes(node.disk_total) : pending} />
        <Reading
          label={T("网络")}
          value={m ? <span className="reading-rates"><Rate dir="down" value={m.net_rx} /><Rate dir="up" value={m.net_tx} /></span> : null}
          graph={
            <span className="reading-flow">
              <Sparkline points={trend} get={(p) => p.rx} max={top} fixed height={32} color="var(--flow-down)" />
              <Sparkline points={trend} get={(p) => p.tx} max={top} fixed height={32} color="var(--flow-up)" />
            </span>
          }
          detail={never ? pending : `${T("今日")} ↓ ${bytes(node.day_rx)} · ↑ ${bytes(node.day_tx)}`}
        />
      </div>
      {m && (
        <p className="readings-strip num">
          <span>TCP <b>{m.tcp}</b></span>
          <span className="strip-sep" aria-hidden="true">·</span>
          <span>UDP <b>{m.udp}</b></span>
          <span className="strip-sep" aria-hidden="true">·</span>
          <span>{T("进程")} <b>{m.procs}</b></span>
          {procs.length > 0 && (
            <>
              <span className="strip-sep" aria-hidden="true">·</span>
              <span>{T("3 分钟最高 {n}", { n: Math.max(...procs) })}</span>
            </>
          )}
        </p>
      )}
    </section>
  )
}

/** What the machine is, on one line: system, processor, shape and link. */
function specLine(node: Node) {
  const bw = node.bandwidth_down && node.bandwidth_up
    ? `↓ ${bandwidth(node.bandwidth_down)} / ↑ ${bandwidth(node.bandwidth_up)}`
    : node.bandwidth_down
      ? `↓ ${bandwidth(node.bandwidth_down)}`
      : node.bandwidth_up
        ? `↑ ${bandwidth(node.bandwidth_up)}`
        : ""
  const machine = [node.os && osName(node.os), node.cpu_name, node.cpu_cores && `${node.cpu_cores} vCPU`, node.arch, node.virt && node.virt.toUpperCase()].filter(Boolean)
  return [...(machine.length ? machine : [T("等待首次上报")]), bw].filter(Boolean).join(" · ")
}

/**
 * What the node costs and what it has moved, as three equal cells: the bill,
 * this period's allowance, and the total with how it is counted.
 */
function BillingTrafficPanel({ node }: { node: Node }) {
  const exp = expiry(node)
  return (
    <section className="panel billing" aria-labelledby="billing-title">
      <h2 id="billing-title" className="panel-title"><Icon name="wallet" size={16} />{T("账单与流量")}</h2>
      <div className="billing-grid">
        <div className="billing-cell">
          <span className="billing-label">{T("账单")}</span>
          <strong className="billing-value num">{price(node)}</strong>
          <span className="billing-sub num">
            <span className="tag" data-tone={exp.tone === "muted" ? undefined : exp.tone}>{exp.text}</span>
            {node.expires_at && <span>{T("{date} 到期", { date: date(node.expires_at) })}</span>}
          </span>
        </div>
        <div className="billing-cell billing-quota"><QuotaBar node={node} /></div>
        <div className="billing-cell">
          <span className="billing-label">{T("累计")}</span>
          <strong className="billing-value billing-totals num">
            <span className="billing-flow">
              <span className="band-arrow" data-dir="down" aria-hidden="true">↓</span>
              <span className="sr-only">{T("下载")} </span>
              {bytes(node.total_rx)}
            </span>
            <span className="billing-sep" aria-hidden="true">·</span>
            <span className="billing-flow">
              <span className="band-arrow" data-dir="up" aria-hidden="true">↑</span>
              <span className="sr-only">{T("上传")} </span>
              {bytes(node.total_tx)}
            </span>
          </strong>
          <span className="billing-sub">{T("流量计算方式")} · {T(MODES[node.traffic_mode] ?? MODES.sum)}</span>
        </div>
      </div>
    </section>
  )
}

/**
 * Addresses, the access id, the Agent's release and the note, for the signed-in
 * only. A reference, not a reading: folded away on a phone.
 */
function AccessDisclosure({ node }: { node: Node }) {
  // The address the Agent connected from stands in for a family it did not report.
  const v6 = node.ip?.includes(":")
  const [open, setOpen] = useState(() => matchMedia("(min-width: 768px)").matches)
  return (
    <details className="access" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="access-summary">
        <Icon name="key-round" size={14} />
        <span>{T("接入信息")}</span>
        <Icon name="chevron-down" size={14} className="access-chevron" />
      </summary>
      <dl className="access-list">
        <Fact label="IPv4"><CopyValue value={node.ipv4 || (v6 ? undefined : node.ip)} label=" IPv4" /></Fact>
        <Fact label="IPv6"><CopyValue value={node.ipv6 || (v6 ? node.ip : undefined)} label=" IPv6" /></Fact>
        <Fact label={T("接入标识")}><CopyValue value={`node-${node.id}`} label={T("接入标识")} /></Fact>
        <Fact label={T("Agent 版本")} mono>{node.agent_version || T("未上报")}</Fact>
        {node.remark && <Fact wide label={T("备注")}>{node.remark}</Fact>}
      </dl>
    </details>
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
  const available = tab === "latency" ? LATENCY_RANGES : admin ? ADMIN_RANGES : RANGES
  const hours = available.some((r) => r.hours === ranges[tab]) ? ranges[tab] : available[Math.min(2, available.length - 1)].hours
  const narrow = useNarrow()
  const { data, error, busy, retry } = useHistory(node.id, hours, tab === "latency" ? "ping" : "metrics")
  // Held as times rather than sample positions, so the minute refresh leaves it
  // on the same moments. It belongs to one tab and range.
  const view = `${tab}/${hours}`
  const [zoomAt, setZoomAt] = useState<{ view: string; range: [number, number] } | null>(null)
  const zoom = zoomAt?.view === view ? zoomAt.range : null
  const setZoom = (range: [number, number] | null) => setZoomAt(range ? { view, range } : null)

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
          {narrow ? (
            <Select
              className="history-range-select"
              aria-label={T("时间范围")}
              value={String(hours)}
              onChange={(e) => setRanges({ ...ranges, [tab]: Number(e.target.value) })}
            >
              {available.map((r) => <option key={r.hours} value={String(r.hours)}>{T(r.label)}</option>)}
            </Select>
          ) : (
            <Segmented
              size="sm"
              scroll={available.length > 4}
              label={T("时间范围")}
              value={String(hours)}
              onChange={(v) => setRanges({ ...ranges, [tab]: Number(v) })}
              options={available.map((r) => ({ value: String(r.hours), label: T(r.label) }))}
            />
          )}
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
 * history. `admin` enables the long ranges and the access disclosure.
 */
export function NodeDetail({ node, admin = false, onBack }: {
  node: Node
  admin?: boolean
  onBack: () => void
}) {
  const f = nodeFacts(node)
  const down = outage(node)
  const m = f.m
  return (
    <article className="detail" data-status={f.status}>
      <a className="back-link" href="/" onClick={(e) => { if (!plainClick(e)) return; e.preventDefault(); onBack() }}>
        <Icon name="arrow-left" size={16} />
        {T("全部节点")}
      </a>
      <header className="detail-head">
        <div className="detail-id">
          <div className="detail-title-row">
            {node.country ? <Region code={node.country} full /> : <span className="muted">{T("未定位")}</span>}
            <h1 className="detail-name">{node.name}</h1>
            <StatusBadge node={node} />
            <LocalSky code={node.country} text />
            {admin && !node.public && <span className="tag"><Icon name="lock" size={12} />{T("私有")}</span>}
          </div>
          <p className="detail-specs num">{specLine(node)}</p>
        </div>
        <dl className="detail-kpis num">
          <div className="detail-kpi">
            <dt>{T("连续在线")}</dt>
            <dd>{continuousUptime(node)}</dd>
          </div>
          <div className="detail-kpi">
            <dt>{T("本次启动")}</dt>
            <dd>{m ? uptime(m.uptime) : "—"}</dd>
          </div>
          {!node.online && node.last_seen > 0 && (
            <div className="detail-kpi">
              <dt>{T("最后上报")}</dt>
              <dd>{dateTime(node.last_seen * 1000)}</dd>
            </div>
          )}
        </dl>
      </header>
      {down && <Notice tone={down.tone} icon={down.tone === "bad" ? "wifi-off" : "loader-circle"}>{T("{text}。历史数据仍可查看。", { text: down.text })}</Notice>}
      {f.status === "never" && <Notice icon="clock">{T("此节点还没有上报。安装 Agent 后，实时数据和历史会显示在这里。")}</Notice>}
      <ReadingsPanel node={node} />
      <BillingTrafficPanel node={node} />
      {admin && <AccessDisclosure node={node} />}
      <HistorySection key={node.id} node={node} admin={admin} />
    </article>
  )
}
