import { useEffect, useRef, useState, useSyncExternalStore } from "react"

import type { Node } from "../../../shared/nodes.ts"
import { api, ApiError } from "../../../shared/http.ts"
export type { Node, Metrics } from "../../../shared/nodes.ts"
export { api, ApiError } from "../../../shared/http.ts"

/** A malformed report must not remove every other node from the page. */
export function safeNodes(nodes: Node[]): Node[] {
  const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0
  const fields = ["uptime", "cpu", "mem_total", "mem_used", "swap_total", "swap_used", "disk_total", "disk_used",
    "net_rx", "net_tx", "total_rx", "total_tx", "month_rx", "month_tx", "tcp", "udp", "procs"] as const
  return nodes.map((node) => {
    const m = node.metrics
    return !m || (fields.every((key) => number(m[key])) && Array.isArray(m.load) && m.load.length === 3 && m.load.every(number))
      ? node : { ...node, metrics: null }
  })
}

/**
 * A stream frame: the whole list, or the fields that changed since the frame
 * numbered `base`. `ids` is the list's order after the change, and is absent
 * from a frame that only says nothing was built since the last one.
 */
export type Frame =
  | { seq?: number; nodes: Node[]; admin?: boolean }
  | { seq: number; base: number; ids?: number[]; changed: (Partial<Node> & { id: number })[]; admin?: boolean }

/** Where the stream is, asking for changes only after its first frame. */
export const streamUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws?delta=1`

/** How long a tab stays hidden before it lets go of its stream. */
export const PARK_AFTER = 30_000

/**
 * Follows one stream: takes each frame and returns the whole list after it.
 * Null means the frame does not follow the one held; the caller drops the
 * stream, and the next one starts from a whole list.
 */
export function follower() {
  let seq: number | null = null
  let list: Node[] = []
  return (frame: Frame): Node[] | null => {
    if ("nodes" in frame) {
      seq = frame.seq ?? null
      list = frame.nodes
      return list
    }
    if (seq === null || frame.base !== seq) return null
    if (!frame.ids) return list
    const held = new Map(list.map((node) => [node.id, node]))
    for (const patch of frame.changed) held.set(patch.id, { ...held.get(patch.id), ...patch } as Node)
    const next = frame.ids.map((id) => held.get(id))
    if (next.some((node) => !node)) return null
    seq = frame.seq
    list = next as Node[]
    return list
  }
}

/** One live sample of a node, as the hub pushed it. */
export type Spark = { t: number; cpu: number | null; mem: number | null; rx: number | null; tx: number | null; tcp: number | null; procs: number | null }

// The last three minutes of pushes per node, newest last, for the traces on the
// cards and the fleet band. Kept outside React: every render reads the same
// buffers, and a remount does not lose them.
const SPARK = 90
const sparks = new Map<number, Spark[]>()
const EMPTY: Spark[] = Array.from({ length: SPARK }, () => ({ t: 0, cpu: null, mem: null, rx: null, tx: null, tcp: null, procs: null }))

export function record(list: Node[]) {
  const t = Date.now() / 1000
  for (const n of list) {
    const m = n.online ? n.metrics : null
    const buffer = sparks.get(n.id) ?? EMPTY.slice()
    const mem = m && m.mem_total > 0 ? (m.mem_used / m.mem_total) * 100 : null
    buffer.push({ t, cpu: m?.cpu ?? null, mem, rx: m?.net_rx ?? null, tx: m?.net_tx ?? null, tcp: m?.tcp ?? null, procs: m?.procs ?? null })
    sparks.set(n.id, buffer.slice(-SPARK))
  }
}

/** A node's recent samples, always the same length, empty slots first. */
export const spark = (id: number): Spark[] => sparks.get(id) ?? EMPTY

// Whether the node list is arriving by the fallback poll: the live stream is
// down, yet the page is still being refreshed, at a fifth of the rate. Held
// here rather than passed down, since the badge that says so sits in the
// shell, the hero and the toolbar alike. One page has one node list.
const pollingStore = { value: false, listeners: new Set<() => void>() }
export function reportPolling(value: boolean) {
  if (pollingStore.value === value) return
  pollingStore.value = value
  pollingStore.listeners.forEach((fn) => fn())
}
export function usePolling(): boolean {
  return useSyncExternalStore(
    (fn) => { pollingStore.listeners.add(fn); return () => { pollingStore.listeners.delete(fn) } },
    () => pollingStore.value,
  )
}

/**
 * Live node list. Uses the WebSocket the hub pushes every two seconds, falling
 * back to polling if it cannot be established.
 */
export function useNodes() {
  const [nodes, setNodes] = useState<Node[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Set when the hub answers 401: the status page has been closed to anonymous
  // callers since this tab loaded. The hub also ends the stream, so this surfaces
  // on the fallback fetch the reconnect starts; a close allows a client to
  // re-query its state but cannot compel it. It clears when a list arrives again.
  const [closed, setClosed] = useState(false)
  // One more on every list received, for the marks that pulse with the stream.
  const [tick, setTick] = useState(0)
  // When the last list arrived; it stands still while nothing comes in.
  const [updated, setUpdated] = useState(0)
  // False from the moment the stream drops until it delivers again. The poll
  // keeps the list fresh meanwhile, but at a fifth of the rate, so the page
  // must not keep calling itself live.
  const [streaming, setStreaming] = useState(true)
  // Whether a poll has answered since the stream last dropped. Until one has,
  // the page is not being refreshed by anything and says it is disconnected.
  const [polled, setPolled] = useState(false)

  const again = useRef<() => Promise<boolean>>(() => Promise.resolve(false))

  useEffect(() => {
    let socket: WebSocket | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let closed = false
    // The hub answered 401. Unlike the panel, which stops asking until someone
    // signs in, this page keeps the poll: nothing else tells it the status page
    // was opened again. The stream would be refused the same way, so it is not
    // attempted until the poll succeeds -- one request every five seconds, not
    // that and a failed handshake.
    let refused = false
    // A tab nobody is looking at has no use for a list every two seconds, and
    // the hub pays for each one it sends. Hidden for half a minute, the page
    // lets the stream go; shown again, it asks for the list and reconnects.
    let parked = false
    let park: ReturnType<typeof setTimeout> | null = null

    const receive = (list: Node[]) => {
      const safe = safeNodes(list)
      record(safe)
      setNodes(safe)
      setTick((n) => n + 1)
      setUpdated(Date.now())
      setError(null)
      setClosed(false)
    }

    const fetchOnce = () =>
      api<{ nodes: Node[] }>("/nodes")
        .then((d) => {
          receive(d.nodes)
          setPolled(true)
          if (refused && !closed && !parked) {
            refused = false
            connect()
          }
          return true
        })
        .catch((e: Error) => {
          setError(e.message)
          if (e instanceof ApiError && e.status === 401) {
            setClosed(true)
            if (closed || refused || parked) return false
            refused = true
            setStreaming(false); setPolled(false)
            if (retry) {
              clearTimeout(retry)
              retry = null
            }
            socket?.close()
            socket = null
            poll ??= setInterval(fetchOnce, 5000)
          }
          return false
        })

    void fetchOnce()
    again.current = fetchOnce

    // A hub restart closes every stream. Without reconnecting, a page that
    // outlives a deploy would remain on the fallback poll for the rest of its
    // life, refreshing at a fifth of the live rate with no indication.
    const connect = () => {
      let ws: WebSocket
      try {
        ws = new WebSocket(streamUrl())
      } catch {
        setStreaming(false); setPolled(false)
        poll ??= setInterval(fetchOnce, 5000)
        return
      }
      socket = ws
      const follow = follower()
      ws.onmessage = (event) => {
        if (socket !== ws) return
        const list = follow(JSON.parse(event.data))
        // A frame that does not follow the last: start over from a whole list.
        if (!list) return ws.close()
        receive(list)
        setStreaming(true); setPolled(false)
        // The stream has returned; the poll was only covering for it.
        if (poll) {
          clearInterval(poll)
          poll = null
        }
      }
      ws.onerror = () => ws.close()
      ws.onclose = () => {
        // A stream this effect has already let go of has nothing to restart.
        if (closed || socket !== ws) return
        setStreaming(false); setPolled(false)
        poll ??= setInterval(fetchOnce, 5000)
        retry = setTimeout(connect, 5000)
      }
    }
    connect()

    const visibility = () => {
      if (document.hidden) {
        park ??= setTimeout(() => {
          park = null
          parked = true
          // Let go of, not lost: `onclose` ignores a socket no longer held.
          socket?.close()
          socket = null
          if (poll) clearInterval(poll)
          if (retry) clearTimeout(retry)
          poll = retry = null
        }, PARK_AFTER)
        return
      }
      if (park) clearTimeout(park)
      park = null
      if (!parked) return
      parked = false
      void fetchOnce()
      if (refused) poll ??= setInterval(fetchOnce, 5000)
      else connect()
    }
    document.addEventListener("visibilitychange", visibility)

    return () => {
      closed = true
      document.removeEventListener("visibilitychange", visibility)
      socket?.close()
      if (poll) clearInterval(poll)
      if (retry) clearTimeout(retry)
      if (park) clearTimeout(park)
    }
  }, [])

  // Live while the stream delivers. A dropped stream or a failed request ends
  // it; the fallback poll only keeps the last list from going stale.
  const polling = nodes !== null && !streaming && !error && polled
  useEffect(() => {
    reportPolling(polling)
    return () => reportPolling(false)
  }, [polling])
  // `retry` settles when the request it makes does, with whether a list came.
  return { nodes, error, closed, tick, updated, connected: streaming && !error, retry: () => again.current() }
}
