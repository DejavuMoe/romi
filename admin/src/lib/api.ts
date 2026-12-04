import { useEffect, useRef, useState } from "react"

import type { Node } from "../../../shared/nodes.ts"
import { api, ApiError, refusal, unreachable } from "../../../shared/http.ts"
import { follower, PARK_AFTER, record, reportPolling, safeNodes, streamUrl } from "../../../web/src/lib/api.ts"
export type { Node, Metrics } from "../../../shared/nodes.ts"
export { api, ApiError } from "../../../shared/http.ts"

export type PingTask = { id: number; name: string; target: string; interval: number; nodes: number[] }

/** Form snapshots must never overwrite fields the user did not edit. */
export function changes<T extends object>(initial: T, values: Partial<T>): Partial<T> {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== initial[key as keyof T])) as Partial<T>
}

export const GIB = 1024 ** 3

/**
 * The traffic fields as a `TrafficPatch`: GB entered by hand, bytes on the wire,
 * and only the counters actually given a value.
 *
 * An emptied field means the counter is left unchanged rather than set to zero.
 * The patch is entirely `Option` and `set_traffic` COALESCEs, so omitting the key
 * expresses that; sending 0 would clear a lifetime total, the one figure that may
 * never decrease and that nothing can recompute. Zeroing deliberately remains one
 * keystroke away.
 */
export function trafficCorrection(
  pristine: Record<string, string>,
  typed: Record<string, string>,
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(changes(pristine, typed))
      .filter(([, value]) => String(value).trim() !== "")
      .map(([key, value]) => [key, Math.round(Number(value) * GIB)]),
  )
}

/**
 * Whether a form holds anything to send. An emptied counter means "leave it
 * unchanged" and sends nothing (see `trafficCorrection`), so on its own it is
 * not a pending edit: saving it would report a save that never happened.
 */
export function pendingEdits<T extends Record<string, string>>(pristine: T, typed: T, counters: readonly (keyof T)[]): boolean {
  return (Object.keys(changes(pristine, typed)) as (keyof T)[]).some((key) => !counters.includes(key) || typed[key].trim() !== "")
}

/** Private, carrier-grade NAT, loopback or link-local: unreachable from outside the machine's own network. */
function isLocalV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number)
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254)
}

/**
 * The addresses shown for a node. The agent reports its interfaces; `ip` is
 * where its connection arrived from, which the hub canonicalizes to dotted form
 * for IPv4. Behind NAT the interface holds only a private IPv4 while the
 * connection arrives from the public one, so that address leads. `ip` alone is
 * also the fallback for an agent too old to report its interfaces.
 */
export function addresses(node: Pick<Node, "ip" | "ipv4" | "ipv6">): string[] {
  const reported = [node.ipv4, node.ipv6].filter(Boolean) as string[]
  const { ip } = node
  if (!ip) return reported
  if (node.ipv4 && isLocalV4(node.ipv4) && ip.includes(".") && !isLocalV4(ip)) return [ip, ...reported]
  return reported.length ? reported : [ip]
}

/** Installation commands require a TLS origin with a domain, never an IP. */
export function provisioningSite(site: string): string {
  try {
    const u = new URL(site)
    return u.protocol === "https:" && !u.hostname.startsWith("[") && !/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)
      && u.hostname !== "localhost" && !u.hostname.endsWith(".localhost") && !u.username && !u.password
      && u.pathname === "/" && !u.search && !u.hash ? u.origin : ""
  } catch {
    return ""
  }
}

/**
 * 4 MiB: the only size a reverse proxy must pass, whatever the file behind it
 * weighs. The hub accepts up to 8 MiB per request, so this can change without
 * touching the server or negotiating first.
 */
const CHUNK = 4 * 1024 * 1024

/**
 * Uploads a file one chunk at a time. The hub tracks an upload by the length of
 * what it has already written, so a chunk states only where it begins; `headers`
 * go with every chunk. The last one carries the result.
 */
export async function upload<T>(
  path: string,
  file: File,
  onProgress?: (sent: number) => void,
  signal?: AbortSignal,
  onFinalChunk?: () => void,
  headers?: Record<string, string>,
): Promise<T> {
  if (file.size === 0) throw new ApiError(400, "文件是空的")
  let last: Response | null = null
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    // A chunk boundary is a genuine stopping point: the hub applies nothing until
    // the last piece lands, and `offset = 0` truncates whatever an abandoned
    // attempt left behind, so aborting here leaves the state unchanged.
    if (signal?.aborted) throw new DOMException("aborted", "AbortError")
    // The final chunk is not abortable once sent. It is the one the hub acts on,
    // and a request already on the wire may still arrive after the browser gives
    // up on it -- so aborting it would report "nothing changed" about a restore
    // the hub may be applying. Earlier chunks change nothing and stay abortable.
    const final = offset + CHUNK >= file.size
    if (final) onFinalChunk?.()
    const chunkSignal = final ? undefined : signal
    let res: Response
    try {
      res = await fetch(`/api${path}?offset=${offset}&total=${file.size}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/octet-stream" },
        body: file.slice(offset, offset + CHUNK),
        signal: chunkSignal,
      })
    } catch (e) {
      // As api() reports it: an abort is passed on, anything else is the
      // connection, in the interface's words rather than the browser's.
      if (chunkSignal?.aborted || (e as Error)?.name === "AbortError") throw e
      throw unreachable(e)
    }
    if (!res.ok) {
      // A 413 never reached the hub: the proxy in front answered, and only its
      // own logs record it. The message names the setting responsible.
      if (res.status === 413) throw new ApiError(413, "反向代理拒收了 4 MiB 的分片，把 nginx 的 client_max_body_size 调到 8m")
      // Any other refusal is worded as api() words it: the hub's own text is
      // shown, a proxy's page is not.
      throw await refusal(res)
    }
    last = res
    onProgress?.(Math.min(offset + CHUNK, file.size))
  }
  return last!.json()
}

/**
 * Sent on `window` once a settings save has landed. The shell around every
 * section shows settings too -- the site's name, the account, the traffic alert
 * line -- and read them before the form that just changed them was opened.
 */
export const SETTINGS_SAVED = "romi:settings-saved"

/**
 * Saves a settings patch, then reads the settings back. The two answers are
 * kept apart: a refused save rejects, while a save that landed resolves even
 * when the read after it fails -- `stale` then carries that failure and `fresh`
 * is null. `onSaved` runs between the two, once the save is known to have landed.
 */
export async function saveSettings<S>(
  patch: Record<string, string>,
  onSaved?: () => void,
): Promise<{ fresh: S; stale: null } | { fresh: null; stale: Error }> {
  await api("/settings", { method: "PUT", body: JSON.stringify(patch) })
  onSaved?.()
  globalThis.dispatchEvent?.(new Event(SETTINGS_SAVED))
  try {
    return { fresh: await api<S>("/settings"), stale: null }
  } catch (e) {
    return { fresh: null, stale: e as Error }
  }
}

/**
 * Replaces the hub's database with `file`. A restore replaces the account and
 * password too, so the current password is confirmed first, in a JSON body
 * rather than the URL; the ticket that returns goes with every chunk. A 403 from
 * the first request means the password was wrong; `onAuthorized` marks the point
 * after which a refusal concerns the upload rather than the password.
 */
export async function restoreBackup<T>(
  file: File,
  currentPassword: string,
  onProgress?: (sent: number) => void,
  signal?: AbortSignal,
  onFinalChunk?: () => void,
  onAuthorized?: () => void,
): Promise<T> {
  const { ticket } = await api<{ ticket: string }>("/db/restore/authorize", {
    method: "POST",
    body: JSON.stringify({ current_password: currentPassword }),
    signal,
  })
  onAuthorized?.()
  return upload<T>("/db/restore", file, onProgress, signal, onFinalChunk, { "x-restore-ticket": ticket })
}

/**
 * Live node list. Uses the WebSocket the hub pushes every two seconds, falling
 * back to polling if it cannot be established.
 */
export function useNodes() {
  const [nodes, setNodes] = useState<Node[] | null>(null)
  // null until a frame reports it. The panel treats an explicit false as the
  // session no longer being an admin one, so an unanswered first fetch must not
  // read as that; see App.tsx.
  const [admin, setAdmin] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [tick, setTick] = useState(0)
  const [updated, setUpdated] = useState(0)
  // False from the moment the stream drops until it delivers again; the poll
  // that covers the gap refreshes at a fifth of the rate and is not live.
  const [streaming, setStreaming] = useState(true)
  // Whether a poll has answered since the stream last dropped. Until one has,
  // the page is not being refreshed by anything and says it is disconnected.
  const [polled, setPolled] = useState(false)

  // Those waiting to hear that a refresh has an answer, whichever it is.
  const waiting = useRef<(() => void)[]>([])
  const settle = () => { waiting.current.splice(0).forEach((done) => done()) }
  const polling = nodes !== null && !streaming && !error && polled
  useEffect(() => {
    reportPolling(polling)
    return () => reportPolling(false)
  }, [polling])

  useEffect(() => {
    let socket: WebSocket | null = null
    let poll: ReturnType<typeof setInterval> | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let closed = false
    // A hidden tab lets its stream go after half a minute and takes it up
    // again when shown; see the status page's `useNodes`.
    let parked = false
    let park: ReturnType<typeof setTimeout> | null = null
    const receive = (nodes: Node[], admin?: boolean) => {
      settle()
      const list = safeNodes(nodes)
      record(list)
      setNodes(list)
      // A frame that only says nothing changed does not repeat it.
      if (typeof admin === "boolean") setAdmin(admin)
      setError(null)
      setTick((n) => n + 1)
      setUpdated(Date.now())
    }

    // A 401 is an answer, not an outage. Signed out with the public page off --
    // which is the default, and therefore the state the login screen is normally
    // in -- retrying would ask the same refused question every five seconds and
    // reopen the stream forever behind an unattended login form. Retrying is
    // what covers an unreachable hub; it cannot make a refusal succeed.
    const halt = () => {
      socket?.close()
      socket = null
      if (poll) {
        clearInterval(poll)
        poll = null
      }
      if (retry) {
        clearTimeout(retry)
        retry = null
      }
    }
    const stop = () => {
      closed = true
      halt()
    }

    const fetchOnce = () =>
      api<{ nodes: Node[]; admin: boolean }>("/nodes")
        .then((frame) => { receive(frame.nodes, frame.admin); setPolled(true) })
        .catch((e: Error) => {
          settle()
          setError(e.message)
          // With the public page switched off, a revoked session receives a 401
          // here and on the stream, so the frame that would report admin=false
          // never arrives and the panel would retain the list it already had.
          if (e instanceof ApiError && e.status === 401) {
            setAdmin(false)
            stop()
          }
        })

    fetchOnce()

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
        const frame = JSON.parse(event.data)
        const list = follow(frame)
        // A frame that does not follow the last: start over from a whole list.
        if (!list) return ws.close()
        receive(list, frame.admin)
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
          if (closed) return
          parked = true
          halt()
        }, PARK_AFTER)
        return
      }
      if (park) clearTimeout(park)
      park = null
      if (!parked || closed) return
      parked = false
      fetchOnce()
      connect()
    }
    document.addEventListener("visibilitychange", visibility)

    return () => {
      document.removeEventListener("visibilitychange", visibility)
      if (park) clearTimeout(park)
      stop()
    }
  }, [reload])

  // `refresh` is also how the panel resumes after signing in: the effect reruns,
  // which is what restarts a stream stopped by the 401 above. The new stream is
  // given the same benefit of the doubt as the first one.
  // It settles when the list it asked for arrives or is refused, so a retry
  // button can show that it is under way.
  const refresh = () => {
    setStreaming(true); setPolled(false)
    setReload((n) => n + 1)
    return new Promise<void>((done) => { waiting.current.push(done) })
  }
  return { nodes, admin, error, tick, updated, connected: nodes !== null && streaming && !error, refresh }
}


/** POSIX shell quoting for user-configured URLs and one-time credentials. */
export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

/** Report interval the install forms start from; the Agent and its installer use the same default. */
export const DEFAULT_REPORT_INTERVAL = 5

export function agentCommand(site: string, seconds: number) {
  site = provisioningSite(site)
  if (!site) return ""
  if (!Number.isInteger(seconds) || seconds<3 || seconds>60) return ""
  const interval = seconds
  // The permanent token is deliberately absent here. The downloaded installer
  // prompts for it on the node, so it stays out of shell history and argv.
  // mktemp avoids a predictable file name in a shared working directory.
  return `tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSL ${shellQuote(site + "/install.sh")} -o "$tmp" && sudo sh "$tmp" --server ${shellQuote(site)} --interval ${interval}`
}

export function registrationCommand(site: string, key: string) {
  site = provisioningSite(site)
  if (!site) return ""
  // The registration key is short-lived and exchanged once; batch automation
  // may place it in the command, unlike the permanent node token.
  return `tmp=$(mktemp) && trap 'rm -f "$tmp"' EXIT && curl -fsSL ${shellQuote(site + "/install.sh")} -o "$tmp" && sudo sh "$tmp" --server ${shellQuote(site)} --register-key ${shellQuote(key)}`
}
