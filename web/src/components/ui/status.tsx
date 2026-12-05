import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"

import { countryName, flagPath, sky as skyAt, type Sky } from "../../../../shared/geo.ts"
import { T } from "../../../../shared/i18n.ts"
import { CONNECTION, connection, type Connection } from "../../../../shared/nodes.ts"
import { usePolling, type Node, type Spark } from "../../lib/api"
import { bytesParts, clock, rateParts, tone as toneOf } from "../../lib/format"
import { cx, reduceMotion, useNow } from "../../lib/hooks"
import { Icon, type IconName } from "./icon"
import { Sparkline } from "../charts"

/**
 * A state's mark: its colour and its shape. It holds still on a push; the one
 * pulse with the stream is the brand mark's. `beat` is accepted for callers
 * not yet updated and is ignored.
 */
export function StatusDot({ status, size }: { status: Connection; beat?: number; size?: number }) {
  return (
    <span className="status-dot" data-status={status} style={size ? ({ "--dot": `${size}px` } as CSSProperties) : undefined} aria-hidden="true"></span>
  )
}

/** `beat` is accepted for callers not yet updated and is ignored. */
export function StatusBadge({ node, compact }: { node: Node; beat?: number; compact?: boolean }) {
  const status = connection(node)
  return (
    <span className={cx("status", compact && "status-compact")} data-status={status}>
      <StatusDot status={status} />
      <span>{T(CONNECTION[status])}</span>
    </span>
  )
}

/** Download or upload: a coloured arrow, and the word for screen readers. */
export function DirMark({ dir }: { dir: "down" | "up" }) {
  return (
    <span className="dir" data-dir={dir}>
      <Icon name={dir === "down" ? "arrow-down" : "arrow-up"} size={12} />
      <span className="sr-only">{dir === "down" ? T("下载") : T("上传")}</span>
    </span>
  )
}

/**
 * A figure with its direction; animated when it is a number. Keyed by its unit:
 * 900 KB/s becoming 1.2 MB/s is not a figure falling from 900 to 1.2, and
 * counting through that under the new unit would show 600 MB/s on the way.
 */
/** A download and an upload as two cells of a band table. */
export function FlowCells({ rx, tx, bytes: asBytes }: { rx: number | null; tx: number | null; bytes?: boolean }) {
  const cell = (dir: "down" | "up", v: number | null) => {
    const p = v == null ? null : asBytes ? bytesParts(v) : rateParts(v)
    return (
      <span className="band-cell num" data-dir={dir}>
        <span className="band-arrow" aria-hidden="true">{dir === "down" ? "↓" : "↑"}</span>
        <span className="sr-only">{dir === "down" ? T("下载") : T("上传")} </span>
        {p ? <>{p.value}<span className="unit">{p.unit}</span></> : "—"}
      </span>
    )
  }
  return <>{cell("down", rx)}{cell("up", tx)}</>
}

export function DirValue({ dir, value, unit, digits = 1 }: { dir: "down" | "up"; value: number | string | null | undefined; unit?: string; digits?: number }) {
  return (
    <span className="dir-value" data-dir={dir}>
      <DirMark dir={dir} />
      <span className="num">
        {value == null ? "—" : typeof value === "number" ? <AnimatedNumber key={unit} value={value} format={(v) => v.toFixed(digits)} /> : value}
        {value != null && unit && <span className="unit">{unit}</span>}
      </span>
    </span>
  )
}

/** A rate with its direction mark. */
export function FlowValue({ dir, value }: { dir: "down" | "up"; value: number | null | undefined }) {
  const parts = value != null ? rateParts(value) : null
  return <DirValue dir={dir} value={parts ? parts.value : null} unit={parts?.unit} />
}

export function Region({ code, full }: { code?: string | null; full?: boolean }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  if (!code) return null
  const cc = code.trim().toUpperCase()
  const name = countryName(cc)
  const src = flagPath(cc)
  const showFlag = !!src && failedSrc !== src
  return (
    <span className="region" data-tip-text={name}>
      {showFlag ? (
        <img
          className="region-flag"
          src={src}
          alt={full ? "" : name}
          width={20}
          height={15}
          loading="lazy"
          decoding="async"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <span className="region-code">{cc}</span>
      )}
      {full && <span className="region-name">{name}</span>}
    </span>
  )
}

// Whether it is day or night where the node is, from the sun's position now.
const SKY: Record<Sky, { icon: "sun" | "moon" | "sunrise" | "sunset"; label: string }> = {
  day: { icon: "sun", label: "当地白天" },
  night: { icon: "moon", label: "当地夜间" },
  dawn: { icon: "sunrise", label: "当地黎明" },
  dusk: { icon: "sunset", label: "当地黄昏" },
}

export function LocalSky({ code, text }: { code?: string | null; text?: boolean }) {
  useNow(60000)
  const sky = skyAt(code)
  if (!sky) return null
  const label = T(SKY[sky].label)
  return (
    <span className="sky" data-sky={sky} role={text ? undefined : "img"} aria-label={text ? undefined : label} data-tip-text={label}>
      <Icon name={SKY[sky].icon} size={14} />
      {text && <span>{label}</span>}
    </span>
  )
}

/** A bar whose fill carries the level; the number beside it says it in words. */
export function Meter({ value, tone, thin, marker, label }: { value: number | null | undefined; tone?: string; thin?: boolean; marker?: number | null; label?: string }) {
  const t = tone || toneOf(value)
  const width = value == null ? 0 : Math.max(0, Math.min(100, value))
  return (
    <span
      className={cx("meter", thin && "meter-thin")}
      data-tone={t}
      aria-hidden={label ? undefined : "true"}
      role={label ? "meter" : undefined}
      aria-label={label}
      aria-valuenow={label && value != null ? Math.round(value) : undefined}
      aria-valuemin={label ? 0 : undefined}
      aria-valuemax={label ? 100 : undefined}
    >
      <span className="meter-fill" style={{ "--v": width / 100 } as CSSProperties}></span>
      {marker != null && <span className="meter-marker" style={{ left: `${Math.max(0, Math.min(100, marker))}%` }}></span>}
    </span>
  )
}

/**
 * A level in a table cell: the figure over its thin bar, or beside a trace
 * given in the bar's place. `inline` sets label, bar and figure on one line.
 * A percentage takes its level's colour; a figure given as `text` does not.
 */
export function MeterCell({ label, value, text, tone, trend, inline }: {
  label?: ReactNode
  value: number | null | undefined
  text?: ReactNode
  tone?: string
  trend?: ReactNode
  inline?: boolean
}) {
  const level = toneOf(value)
  const figure = <b className="num">{text ?? (value == null ? "—" : `${Math.round(value)}%`)}</b>
  const bar = trend || <Meter value={value} thin tone={tone || level} />
  return (
    <span className={cx("meter-cell", trend && "meter-cell-trend", inline && "meter-cell-inline")} data-tone={text == null ? level : undefined}>
      {inline && <span className="meter-cell-label">{label}</span>}
      {inline || trend ? <>{bar}{figure}</> : <>{figure}{bar}</>}
    </span>
  )
}

// Seconds without a push before the page says the data is late.
const PUSH_OVERDUE = 10

/**
 * How fresh the page is: the time of the last push while they keep coming, how
 * long one is overdue after ten seconds without, and where the data stopped
 * once the connection is gone. `clock={false}` leaves the time out where the
 * line is short.
 */
// The time shown is that of the last update, so there is none to show before
// the first: `updated` is 0 until then, which as a time is the epoch.
export function LiveBadge({ connected, updated, clock: timed = true }: { connected: boolean; updated: number; clock?: boolean }) {
  const now = useNow(1000)
  const late = Math.floor((now - updated) / 1000)
  const lagging = connected && updated > 0 && late > PUSH_OVERDUE
  // The live stream is down but the list is still being fetched: slower, not
  // stopped, and said as such.
  const polling = usePolling() && !connected
  return (
    <span className="live" data-live={polling ? "poll" : !connected ? "false" : lagging ? "lag" : "true"}>
      <span className="live-dot"></span>
      {polling ? (
        <>
          <span>{T("每 5 秒刷新")}</span>
          {timed && updated > 0 && <span className="live-clock num">· {clock(updated)}</span>}
        </>
      ) : !connected ? (
        <span className="num">{timed && updated > 0 ? T("已断开 · {time}", { time: clock(updated) }) : T("已断开")}</span>
      ) : lagging ? (
        <span className="num">{T("数据延迟 {n} 秒", { n: late })}</span>
      ) : (
        <>
          <span>{T("实时")}</span>
          {timed && updated > 0 && <span className="live-clock num">· {clock(updated)}</span>}
        </>
      )}
    </span>
  )
}

/**
 * Moves from the previous value to the new one; the digits are tabular so the
 * width holds still while they change. The frames write the figure straight
 * into its text node: a figure counting up is not a reason to render the
 * component, its parent or anything beside it again.
 */
export function AnimatedNumber({ value, format = (v) => String(Math.round(v)), duration = 700, className }: {
  value: number | null | undefined
  format?: (v: number) => string
  duration?: number
  className?: string
}) {
  const text = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? "—" : format(v))
  const el = useRef<HTMLSpanElement>(null)
  // The figure React renders once; after that only the frames below set it.
  const [first] = useState(() => text(value))
  const from = useRef(value)
  const frame = useRef(0)
  const running = useRef(false)
  const latest = useRef(text)
  useLayoutEffect(() => {
    latest.current = text
  })
  const show = (v: number | null | undefined) => {
    const box = el.current
    if (!box) return
    if (box.firstChild) box.firstChild.nodeValue = latest.current(v)
    else box.textContent = latest.current(v)
  }
  useEffect(() => {
    cancelAnimationFrame(frame.current)
    const a = from.current
    if (value == null || !Number.isFinite(value) || a == null || !Number.isFinite(a) || a === value || reduceMotion()) {
      running.current = false
      from.current = value
      show(value)
      return
    }
    const start = performance.now()
    running.current = true
    const step = (t: number) => {
      const p = Math.min(1, (t - start) / duration)
      const v = a + (value - a) * (1 - Math.pow(1 - p, 3))
      from.current = v
      show(v)
      if (p < 1) frame.current = requestAnimationFrame(step)
      else running.current = false
    }
    frame.current = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame.current)
  }, [value, duration])
  // A new format (the language, the digits) for a figure standing still.
  useEffect(() => {
    if (!running.current) show(from.current)
  })
  return <span ref={el} className={cx("num", className)}>{first}</span>
}

/**
 * One live figure. Every tile ends in the same 30px slot: the last three
 * minutes, or a meter where the figure is a level. A percentage trace keeps the
 * 0–100% axis, so tiles and nodes compare; a sub-line given as parts breaks
 * only between them.
 */
export function VitalTile({ icon, label, value, unit, sub, tone: level, trend, get, max, beat, color, meter }: {
  icon: IconName
  label: string
  value: number | ReactNode | null
  unit?: string
  sub: ReactNode | (string | false | null | undefined)[]
  tone?: string
  trend?: Spark[]
  get?: (p: Spark) => number | null
  max?: number
  beat?: number
  color?: string
  meter?: number | null
}) {
  const parts = Array.isArray(sub) ? (sub as unknown[]).filter((part): part is string => typeof part === "string" && part !== "") : null
  return (
    <div className="vital" data-tone={level}>
      <div className="vital-head">
        <span className="vital-label"><Icon name={icon} size={14} />{label}</span>
      </div>
      <div className="vital-value num">
        {value == null ? "—" : typeof value === "number" ? <AnimatedNumber value={value} format={(v) => (unit === "%" ? v.toFixed(0) : String(Math.round(v)))} /> : value}
        {value != null && unit && <span className="unit">{unit}</span>}
      </div>
      <div className="vital-sub">
        {parts ? parts.map((part, i) => <Fragment key={i}><span className="vital-seg">{part}{i < parts.length - 1 ? " ·" : ""}</span>{" "}</Fragment>) : (sub as ReactNode)}
      </div>
      <div className="vital-foot">
        {trend && get ? <Sparkline points={trend} get={get} max={max} fixed={max === 100} beat={beat} height={30} color={color} /> : <Meter value={meter} />}
      </div>
    </div>
  )
}

/** Label over value; `wide` spans the row of its list. */
export function Fact({ label, children, mono, wide }: { label: string; children?: ReactNode; mono?: boolean; wide?: boolean }) {
  if (children === null || children === undefined || children === "") return null
  return (
    <div className={cx("fact", wide && "fact-wide")}>
      <dt>{label}</dt>
      <dd className={mono ? "mono" : undefined}>{children}</dd>
    </div>
  )
}
