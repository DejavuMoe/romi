import type { Node } from "./nodes.ts"
import { T } from "./i18n.ts"
export const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"]

export const unitOf = (n: number) => Math.min(Math.floor(Math.log(n) / Math.log(1024)), UNITS.length - 1)

/**
 * 1024-based IEC units. Configured link bandwidth uses separate decimal Mbps/Gbps values.
 * Three significant digits by default; shared by both browser applications.
 */
export function bytes(n: number, digits?: number): string {
  // `< 1` rather than `< 0`: a fraction of a byte puts `unitOf` at -1 and prints
  // "512 undefined".
  if (!n || n < 1) return "0 B"
  let i = unitOf(n)
  const text = () => {
    const v = n / 1024 ** i
    return i === 0 ? v.toFixed(0) : digits === undefined ? significant(v) : v.toFixed(digits)
  }
  let shown = text()
  // Rounded up to a whole next unit: "1024 KiB" is written "1.00 MiB".
  if (Number(shown) >= 1024 && i < UNITS.length - 1) {
    i++
    shown = text()
  }
  return `${shown} ${UNITS[i]}`
}

/**
 * Three significant digits, three decimals at most. The decimals follow the
 * rounded value rather than the raw one: 99.96 is "100", not "100.0".
 */
export function significant(v: number): string {
  const decimals = v >= 100 ? 0 : v >= 10 ? 1 : v >= 1 ? 2 : 3
  const text = v.toFixed(decimals)
  return decimals > 0 && Number(text) >= 10 ** (3 - decimals) ? v.toFixed(decimals - 1) : text
}

export function uptime(seconds: number): string {
  if (!seconds) return "—"
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return d > 0 ? T("{d} 天 {h} 小时", { d, h }) : h > 0 ? T("{h} 小时 {m} 分", { h, m }) : T("{m} 分钟", { m })
}

export const FOREVER = "永不到期"

const SYMBOLS: Record<string, string> = { USD: "$", CNY: "¥", EUR: "€", GBP: "£", JPY: "¥" }

export function money(amount: number, currency: string): string {
  return `${SYMBOLS[currency] ?? ""}${amount.toFixed(2)}${SYMBOLS[currency] ? "" : ` ${currency}`}`
}

export const CYCLES: Record<string, string> = {
  monthly: "月付",
  quarterly: "季付",
  semiannual: "半年付",
  yearly: "年付",
  biennial: "两年付",
  triennial: "三年付",
  once: "一次性",
}

/**
 * Usage counted as the plan bills it: summing both directions unconditionally
 * would measure a node billed on upload alone against the wrong figure.
 */
export function monthUsage(node: { month_rx: number; month_tx: number; traffic_mode: string }): number {
  switch (node.traffic_mode) {
    case "up":
      return node.month_tx
    case "down":
      return node.month_rx
    case "max":
      return Math.max(node.month_rx, node.month_tx)
    default:
      return node.month_rx + node.month_tx
  }
}

export function continuousUptime(node: Pick<Node, "online" | "last_seen" | "online_since" | "online_grace_minutes">, now = Date.now() / 1000): string {
  if (!node.last_seen) return "—"
  if (node.online) return node.online_since ? uptime(Math.max(0, now - node.online_since)) : T("待上报")
  return now - node.last_seen <= (node.online_grace_minutes ?? 5) * 60 ? T("等待恢复") : T("已中断")
}
