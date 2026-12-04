import { bytes, CYCLES, money, monthUsage, significant, UNITS, unitOf } from "../../../shared/format.ts"
import { getLocale, intl, T } from "../../../shared/i18n.ts"
import type { Node } from "../../../shared/nodes.ts"
export { continuousUptime, bytes, uptime, CYCLES, monthUsage } from "../../../shared/format.ts"
export { usageTone as tone } from "../../../shared/usage.ts"

/**
 * A "used / total" pair. Sharing a unit means writing it once, and those four
 * characters are what allow the two decimals: 111px against the 122px a card in
 * the four-column grid provides, where separate units require 132px. A pair
 * spanning two units has nothing to save and falls back to bytes().
 */
export function pair(used: number, total: number): string {
  if (used > 0 && total > 0 && unitOf(used) === unitOf(total)) {
    let i = unitOf(total)
    const f = (n: number) => (n / 1024 ** i).toFixed(i === 0 ? 0 : 2)
    // A side that rounds up to a whole next unit takes the pair there with it.
    if (i < UNITS.length - 1 && Math.max(Number(f(used)), Number(f(total))) >= 1024) i++
    return `${f(used)} / ${f(total)} ${UNITS[i]}`
  }
  return `${bytes(used)} / ${bytes(total)}`
}

/**
 * Period usage against its quota, both in the unit the quota was set in: three
 * significant digits used, the limit without padding. A null `used` is a node
 * that has never reported.
 */
export function quotaPair(used: number | null | undefined, limit: number, unit?: string): string {
  const i = unit === "TB" ? 4 : 3
  const v = (used || 0) / 1024 ** i
  const u = used == null ? "—" : !v ? "0" : significant(v)
  return `${u} / ${Number((limit / 1024 ** i).toFixed(2))} ${UNITS[i]}`
}

/** The number and its unit apart, for layouts that set the unit smaller. */
export function bytesParts(n: number, digits?: number) {
  const [value, unit] = bytes(n, digits).split(" ")
  return { value, unit }
}

/**
 * Axis ticks. Whole units are too coarse for a narrow band -- a disk at 3.2 GB
 * would draw 3 GB, 2 GB, 2 GB, 811 MB, 0 B, repeating a label -- so ticks under
 * three digits keep one decimal. Above that the next tick is a whole unit away
 * and the label must stay within the axis.
 */
export function axisBytes(v: number): string {
  if (!v || v < 0) return "0 B"
  const unit = unitOf(v)
  return bytes(v, v / 1024 ** unit >= 100 ? 0 : 1).replace(".0 ", " ")
}

export function rate(n: number): string {
  return `${bytes(n, 1)}/s`
}

export function rateParts(n: number) {
  const { value, unit } = bytesParts(n, 1)
  return { value, unit: `${unit}/s` }
}

export function percent(used: number, total: number): number {
  return total > 0 ? Math.min(100, (used / total) * 100) : 0
}

/** Whole days until a date, negative once it has passed. */
export function daysUntil(date?: string | null): number | null {
  if (!date) return null
  const target = new Date(`${date}T00:00:00`).getTime()
  if (Number.isNaN(target)) return null
  return Math.ceil((target - Date.now()) / 86400000)
}

/** When the plan runs out, in words, and how urgently to show it. */
export function expiry(node: Pick<Node, "expires_at">): { text: string; tone: "muted" | "warn" | "bad"; days: number | null } {
  const days = daysUntil(node.expires_at)
  if (days === null) return { text: T("永不到期"), tone: "muted", days }
  if (days < 0) return { text: T("已过期 {n} 天", { n: -days }), tone: "bad", days }
  if (days === 0) return { text: T("今日到期"), tone: "warn", days }
  return { text: T("{n} 天后到期", { n: days }), tone: days <= 7 ? "warn" : "muted", days }
}

/** The date and how far off it is, for a row that is already labelled "到期日期". */
export function expiryLine(node: Pick<Node, "expires_at">): string {
  const { days, text } = expiry(node)
  if (days === null) return text
  return `${date(node.expires_at)} · ${days > 0 ? T("{n} 天后", { n: days }) : text}`
}

/**
 * The widest spacing two consecutive results of one probe can have with none
 * missing, given the bucket width they were grouped into and how often the
 * probe runs. A probe every 90 seconds fills minute buckets alternately one and
 * two apart, and one every 61 seconds skips a bucket once an hour: neither is a
 * gap. Without the interval, the bucket width is all there is to go on.
 */
export function probeStep(bucket: number, interval?: number): number {
  return interval && interval > bucket ? Math.ceil(interval / bucket) * bucket : bucket
}

/** The length of one history bucket. */
export function bucket(seconds: number): string {
  return seconds < 60 ? T("{n} 秒", { n: Math.round(seconds) })
    : seconds < 3600 ? T("{m} 分钟", { m: Math.round(seconds / 60) })
    : seconds < 86400 ? T("{n} 小时", { n: Math.round(seconds / 3600) })
    : T("{n} 天", { n: Math.round(seconds / 86400) })
}

/** Remove the distribution codename while keeping its version. */
export function osName(name: string): string {
  return (name || "").replace("GNU/Linux ", "").replace(/\s*\([^)]*\)\s*$/, "")
}

/** Configured link capacity, in decimal megabits as the operator entered it. */
export function bandwidth(value?: number): string {
  return !value ? T("未设置") : value >= 1000 ? `${value / 1000} Gbps` : `${value} Mbps`
}

export const cycle = (key: string) => (CYCLES[key] ? T(CYCLES[key]) : key)

// The period after a price, in its short form: "$5.00 / 月", "€36.00 /yr".
const PERIODS: Record<string, () => string> = {
  monthly: () => T("/ 月"),
  quarterly: () => T("/ 季"),
  semiannual: () => T("/ 半年"),
  yearly: () => T("/ 年"),
  biennial: () => T("/ 两年"),
  triennial: () => T("/ 三年"),
}
const period = (key: string) => PERIODS[key]?.() ?? `/ ${cycle(key)}`

export function price(node: Pick<Node, "price" | "currency" | "billing_cycle">): string {
  return node.price > 0 ? `${money(node.price, node.currency)} ${period(node.billing_cycle)}` : T("免费")
}

export const MODES: Record<string, string> = { sum: "下载 + 上传", max: "取较大值", up: "仅上传", down: "仅下载" }

/** The next reset of the billing period, from its day of the month. */
export function nextReset(day: number, now = new Date()): Date {
  const y = now.getFullYear(), m = now.getMonth()
  const clamp = (yy: number, mm: number) => Math.min(day, new Date(yy, mm + 1, 0).getDate())
  let at = new Date(y, m, clamp(y, m))
  if (at <= now) at = new Date(y, m + 1, clamp(y, m + 1))
  return at
}

export function periodStart(day: number, now = new Date()): Date {
  const next = nextReset(day, now)
  const y = next.getFullYear(), m = next.getMonth() - 1
  return new Date(y, m, Math.min(day, new Date(y, m + 1, 0).getDate()))
}

/**
 * Usage at the end of the period if the pace so far continues; null in the
 * first days, when there is too little of the period to extrapolate from.
 */
export function projection(node: Pick<Node, "traffic_reset_day" | "month_rx" | "month_tx" | "traffic_mode">, now = new Date()) {
  const start = periodStart(node.traffic_reset_day || 1, now)
  const end = nextReset(node.traffic_reset_day || 1, now)
  const elapsed = (now.getTime() - start.getTime()) / (end.getTime() - start.getTime())
  const used = monthUsage(node)
  if (elapsed < 0.08 || !used) return null
  return { value: used / elapsed, end }
}

// One formatter per language and shape, made on first use; chart layout formats
// many epoch-millisecond values.
const SHAPES: Record<string, Intl.DateTimeFormatOptions> = {
  clock: { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false },
  hhmm: { hour: "2-digit", minute: "2-digit", hour12: false },
  mdhhmm: { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false },
  stamp: { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
  day: { month: "short", day: "numeric" },
}
const formatters: Record<string, Intl.DateTimeFormat> = {}
const dt = (shape: string) => (formatters[`${intl()}/${shape}`] ||= new Intl.DateTimeFormat(intl(), SHAPES[shape]))

export const clock = (ms: number) => dt("clock").format(ms)

// The one date and the one date-time of the product: 2026-12-03 and
// 2026-12-03 20:33 in local time, the same in every language. A stored
// YYYY-MM-DD is a calendar day and is shown as it is.
type Moment = number | string | Date | null | undefined
const stamp = (value: number | string | Date) =>
  Object.fromEntries(dt("stamp").formatToParts(new Date(value)).map((p) => [p.type, p.value]))
const known = (value: Moment): value is number | string | Date =>
  value != null && value !== "" && !Number.isNaN(new Date(value).getTime())

export function date(value: Moment): string {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  if (!known(value)) return "—"
  const p = stamp(value)
  return `${p.year}-${p.month}-${p.day}`
}

export function dateTime(value: Moment): string {
  if (!known(value)) return "—"
  const p = stamp(value)
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

export const shortDate = (d: Date) => (getLocale() === "zh-CN" ? T("{m} 月 {d} 日", { m: d.getMonth() + 1, d: d.getDate() }) : dt("day").format(d))

/**
 * Axis ticks for a window `hours` wide. Beyond a day a bare "14:00" recurs each
 * midnight and the axis no longer indicates which day it refers to.
 */
export function clockFor(hours: number): (ms: number) => string {
  const shape = hours <= 24 ? "hhmm" : "mdhhmm"
  return (ms) => dt(shape).format(ms)
}

// Ticks on round clock values across `[from, to]`, in epoch milliseconds.
//
// A "nice number" step on the raw value yields 05:14 and 10:22 on a timestamp
// where a chart requires 06:00 and 12:00. The axis is therefore given the list
// explicitly: the smallest step from the ladder keeping the count under
// `count`, phased on local midnight so a daily tick lands on the day even in a
// zone offset by 30 or 45 minutes.
const TICK_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080, 20160, 43200, 86400].map((m) => m * 60_000)

export function timeTicks(from: number, to: number, count = 8): number[] {
  const step = TICK_STEPS.find((s) => (to - from) / s <= count) ?? TICK_STEPS[TICK_STEPS.length - 1]
  const zone = new Date(from).getTimezoneOffset() * 60_000
  const ticks: number[] = []
  for (let t = Math.ceil((from - zone) / step) * step + zone; t <= to; t += step) ticks.push(t)
  return ticks
}

/** A clean top for a value axis that starts at zero. */
export function niceMax(v: number, kind?: "bytes"): number {
  if (!(v > 0)) return 1
  if (kind === "bytes") {
    const i = unitOf(v), u = 1024 ** i, s = v / u
    const m = [1, 2, 4, 5, 8, 10, 16, 20, 25, 32, 40, 50, 64, 80, 100, 128, 160, 200, 256, 400, 500, 512, 800, 1000, 1024].find((x) => x >= s) || 1024
    return m * u
  }
  const p = 10 ** Math.floor(Math.log10(v)), s = v / p
  return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((x) => x >= s) || 10) * p
}

export function withHistoryGaps<P extends { ts: number; step?: number }>(points: P[]): (P | { ts: number })[] {
  return points.flatMap((point, index) => {
    const previous = points[index - 1], step = point.step ?? 60
    return previous && point.ts - previous.ts > step ? [{ ts: previous.ts + step }, point] : [point]
  })
}

/** The viewer's offset from UTC, which every time on the page is shown in. */
export function zoneLabel(date = new Date()): string {
  const off = -date.getTimezoneOffset()
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")
  const mm = String(Math.abs(off) % 60).padStart(2, "0")
  return `UTC${off < 0 ? "−" : "+"}${hh}:${mm}`
}
