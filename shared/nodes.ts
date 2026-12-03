import { countryName } from "./geo.ts"
import { T } from "./i18n.ts"

export type Metrics = {
  uptime: number
  cpu: number
  load: [number, number, number]
  mem_total: number
  mem_used: number
  swap_total: number
  zram_used?: number | null
  zram_total?: number | null
  zram_devices?: number | null
  swap_disk_used?: number | null
  swap_disk_total?: number | null
  swapfile_used?: number | null
  swap_partition_used?: number | null
  swap_used: number
  disk_total: number
  disk_used: number
  net_rx: number
  net_tx: number
  total_rx: number
  total_tx: number
  month_rx: number
  month_tx: number
  tcp: number
  udp: number
  procs: number
}

export type Node = {
  priority?: number
  bandwidth_up?: number
  bandwidth_down?: number
  has_ipv4?: boolean
  has_ipv6?: boolean
  online_grace_minutes?: number
  online_since?: number
  traffic_unit?: string
  id: number
  name: string
  sort: number
  public: boolean
  online: boolean
  /** ISO 3166-1 alpha-2, or empty when the hub could not locate the address. */
  country: string
  last_seen: number
  metrics: Metrics | null
  os: string
  kernel: string
  arch: string
  virt: string
  cpu_name: string
  cpu_cores: number
  mem_total: number
  swap_total: number
  disk_total: number
  agent_version: string
  price: number
  currency: string
  billing_cycle: string
  expires_at: string | null
  traffic_limit: number
  traffic_mode: string
  traffic_reset_day: number
  total_rx: number
  total_tx: number
  month_rx: number
  month_tx: number
  month_start: string
  day_rx: number
  day_tx: number
  /** Panel only. */
  hostname?: string
  created_at?: number
  ip?: string
  ipv4?: string
  ipv6?: string
  notify?: boolean
  remark?: string
}


export type Connection = "online" | "reconnecting" | "offline" | "never"

/** Where a node's link stands: reporting, just gone quiet, gone, or never seen. */
export function connection(node: Pick<Node, "online" | "last_seen" | "online_grace_minutes">, now = Date.now() / 1000): Connection {
  if (node.online) return "online"
  if (!node.last_seen) return "never"
  return now - node.last_seen <= (node.online_grace_minutes ?? 5) * 60 ? "reconnecting" : "offline"
}

export const CONNECTION: Record<Connection, string> = { online: "在线", reconnecting: "重连中", offline: "离线", never: "未连接" }

/** The states in the order every filter and summary lists them. */
export const STATUS_ORDER: Connection[] = ["online", "reconnecting", "offline", "never"]

/** How many nodes are in each state, for every status filter. */
export function statusCounts(nodes: Pick<Node, "online" | "last_seen" | "online_grace_minutes">[]): Record<Connection, number> {
  const counts: Record<Connection, number> = { online: 0, reconnecting: 0, offline: 0, never: 0 }
  nodes.forEach((n) => counts[connection(n)]++)
  return counts
}

/**
 * Whether a node passes the status filter and the search. Name, region and
 * system are searched everywhere; `more` adds what only the panel may match.
 * `q` is already trimmed and lower-cased.
 */
export function nodeMatches(node: Node, filter: Connection | null | "", q: string, more: unknown[] = []): boolean {
  if (filter && connection(node) !== filter) return false
  return !q || [node.name, node.country, countryName(node.country), node.os, ...more].some((v) => String(v || "").toLowerCase().includes(q))
}

export function connectionLabel(node: Pick<Node, "online" | "last_seen" | "online_grace_minutes">, now = Date.now() / 1000): string {
  return T(CONNECTION[connection(node, now)])
}
