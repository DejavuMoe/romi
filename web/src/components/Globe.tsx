import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"

import { countryName, subsolar } from "../../../shared/geo.ts"
import { T } from "../../../shared/i18n.ts"
import { CONNECTION, connection, connectionLabel } from "../../../shared/nodes.ts"
import { spark, type Node } from "../lib/api"
import { createGlobe, fleetCentre, placeGroups, STATUS_RANK, type GlobeEngine, type Group, type Variant } from "../lib/globe"
import { cx } from "../lib/hooks"
import { Icon } from "./ui/icon"
import { FlowCells, FlowValue, Region, StatusDot } from "./ui/status"

/**
 * The canvas and its loop. `hero` carries the fleet and its traffic; `detail`
 * faces one node; `backdrop` is a quiet horizon behind sign-in.
 */
export function Globe({ variant = "hero", nodes = [], beat, theme, connected = true, size, lon = 0, lat = 0, active = null, follow = false, onHover, onPick, cardRef }: {
  variant?: Variant
  nodes?: Node[]
  beat?: number
  theme?: string
  connected?: boolean
  size?: number
  lon?: number
  lat?: number
  active?: string | null
  follow?: boolean
  onHover?: (code: string | null) => void
  onPick?: (code: string | null, pointer: string) => void
  cardRef?: RefObject<HTMLDivElement | null>
}) {
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const engine = useRef<GlobeEngine | null>(null)
  const handlers = useRef({ onHover, onPick })
  const groups = variant === "backdrop" ? [] : placeGroups(nodes)
  const tilt = Math.max(-40, Math.min(40, lat))
  const start = useRef({ groups, lon, tilt })
  useLayoutEffect(() => {
    handlers.current = { onHover, onPick }
  })

  useLayoutEffect(() => {
    const first = start.current
    const at = variant === "detail" ? { lon: first.lon, lat: first.tilt } : variant === "backdrop" ? { lon: subsolar(new Date()).lon - 64, lat: 12 } : fleetCentre(first.groups)
    const globe = createGlobe(canvas.current!, host.current!, {
      variant,
      lon: at.lon,
      lat: at.lat,
      spin: variant === "hero" ? -4.5 : variant === "backdrop" ? -1.2 : 0,
      onHover: (code) => handlers.current.onHover?.(code),
      onPick: (code, type) => handlers.current.onPick?.(code, type),
      onAnchor: (point) => {
        const el = cardRef?.current
        if (!el) return
        if (!point) {
          el.style.visibility = "hidden"
          return
        }
        const w = el.offsetWidth, h = el.offsetHeight
        // Beside the node while the frame has room for the card on either
        // side; on a narrow frame, docked to the edge across from the node.
        const docked = point.w < 2 * w + 36
        const x = docked ? (point.w - w) / 2 : Math.max(8, Math.min(point.w - w - 8, point.x + (point.x > point.w * 0.55 ? -w - 18 : 18)))
        const y = docked ? (point.y < point.h / 2 ? point.h - h - 8 : 8) : Math.max(8, Math.min(point.h - h - 8, point.y - h / 2))
        el.style.visibility = "visible"
        el.style.translate = `${Math.round(x)}px ${Math.round(y)}px`
      },
    })
    engine.current = globe
    return () => globe.destroy()
  }, [variant, cardRef])
  useEffect(() => { engine.current?.setGroups(groups) })
  useEffect(() => { engine.current?.restyle() }, [theme])
  useEffect(() => { if (beat !== undefined) engine.current?.beat() }, [beat])
  useEffect(() => { engine.current?.setConnected(connected) }, [connected])
  useEffect(() => { engine.current?.setActive(active, follow) }, [active, follow])
  useEffect(() => { if (variant === "detail") engine.current?.face(lon, tilt) }, [variant, lon, tilt])

  return (
    <div
      ref={host}
      className={cx("globe", `globe-${variant}`)}
      style={size ? { width: size, height: size } : undefined}
      aria-hidden="true"
      onDoubleClick={() => variant === "detail" && engine.current?.face(lon, tilt)}
    >
      <canvas ref={canvas}></canvas>
    </div>
  )
}

function GlobeCard({ group, onOpen, pinned, onClose, cardRef, onEnter, onLeave }: {
  group: Group
  onOpen: (node: Node) => void
  pinned: "keyboard" | "pointer" | null
  onClose: () => void
  cardRef: RefObject<HTMLDivElement | null>
  onEnter: () => void
  onLeave: () => void
}) {
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (pinned === "keyboard") requestAnimationFrame(() => first.current?.focus())
  }, [pinned])
  return (
    <div
      ref={cardRef}
      className={cx("globe-card", pinned && "is-pinned")}
      role={pinned ? "dialog" : undefined}
      aria-label={pinned ? countryName(group.code) : undefined}
      aria-hidden={pinned ? undefined : "true"}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return
        e.stopPropagation()
        onClose()
      }}
    >
      <div className="globe-card-head">
        <Region code={group.code} full />
        {group.nodes.length > 1 && <span className="muted num">{T("{n} 个节点", { n: group.nodes.length })}</span>}
      </div>
      {group.nodes.map((n, i) => {
        const m = n.online ? n.metrics : null
        return (
          <button type="button" key={n.id} ref={i === 0 ? first : undefined} className="globe-card-row" onClick={() => onOpen(n)} tabIndex={pinned ? 0 : -1}>
            <span className="globe-card-name">
              <StatusDot status={connection(n)} />
              <span>{n.name}</span>
            </span>
            <span className="globe-card-stats">
              {m ? (
                <>
                  <span className="num">CPU {m.cpu.toFixed(0)}%</span>
                  <FlowValue dir="down" value={m.net_rx} />
                  <FlowValue dir="up" value={m.net_tx} />
                </>
              ) : (
                <span>{connectionLabel(n)}</span>
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}

// A node's mean rate, both directions, over the last minute of pushes.
const REGION_SORT_MS = 30000
// Three places a page, as many rows as the traffic table beside them.
const REGION_PAGE = 3
function minuteRate(id: number) {
  const recent = spark(id).slice(-30)
  return recent.length ? recent.reduce((t, p) => t + (p.rx || 0) + (p.tx || 0), 0) / recent.length : 0
}

/**
 * The fleet band's globe with its hover card, flow key and the list of places.
 * The list is what a keyboard or a screen reader uses; the globe is the picture.
 */
export function FleetGlobe({ nodes, beat, theme, connected, onOpen }: { nodes: Node[]; beat?: number; theme?: string; connected: boolean; onOpen: (node: Node) => void }) {
  const [hover, setHover] = useState<string | null>(null)
  const [focus, setFocus] = useState<string | null>(null)
  const [pinned, setPinned] = useState<{ code: string; by: string; follow?: boolean } | null>(null)
  const card = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const inCard = useRef(false)
  const clear = useRef<ReturnType<typeof setTimeout>>(undefined)
  const groups = placeGroups(nodes)
  const byCode = new Map(groups.map((g) => [g.code, g]))
  const code = [pinned?.code, focus, hover].find((c) => c && byCode.has(c)) || null
  const group = code ? byCode.get(code) : undefined
  // Worst status first, then the busiest over the last minute. The order is
  // taken afresh at most every 30 seconds, and never while the list is under
  // the pointer, holds the focus or has a card pinned, so a row does not move
  // away from the hand reaching for it. The figures still follow every push.
  const list = useRef<HTMLUListElement>(null)
  const listHover = useRef(false)
  const [order, setOrder] = useState<{ codes: string[]; at: number }>({ codes: [], at: 0 })
  const known = order.codes.filter((c) => byCode.has(c))
  // A place that has just appeared goes to the end until the next ordering.
  const ordered = [...known, ...groups.map((g) => g.code).filter((c) => !known.includes(c))].map((c) => byCode.get(c)!)
  // The pages turn by hand, so a row is never scrolled out of reach.
  const [page, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(ordered.length / REGION_PAGE))
  const at = Math.min(page, pages - 1)
  const shown = ordered.slice(at * REGION_PAGE, at * REGION_PAGE + REGION_PAGE)
  useEffect(() => {
    const frozen = !!pinned || listHover.current || !!list.current?.contains(document.activeElement)
    setOrder((prev) => {
      if (prev.at && (frozen || Date.now() - prev.at < REGION_SORT_MS)) return prev
      const now = placeGroups(nodes)
      const mean = new Map(now.map((g) => [g.code, g.nodes.reduce((t, n) => t + minuteRate(n.id), 0)]))
      const codes = [...now].sort((x, y) => STATUS_RANK[y.status] - STATUS_RANK[x.status] || mean.get(y.code)! - mean.get(x.code)!).map((g) => g.code)
      return { codes, at: Date.now() }
    })
    // Each push brings a new list, and so a chance to reorder.
  }, [nodes, pinned])

  useEffect(() => {
    if (!pinned) return
    const close = (e: PointerEvent) => {
      if (!stage.current?.contains(e.target as globalThis.Node)) setPinned(null)
    }
    addEventListener("pointerdown", close)
    return () => removeEventListener("pointerdown", close)
  }, [pinned])
  const unpin = () => {
    const was = pinned
    setPinned(null)
    if (was?.by === "keyboard") stage.current?.querySelector<HTMLElement>(`[data-code="${was.code}"]`)?.focus()
  }
  return (
    <div className="globe-stage" ref={stage}>
      <div className="globe-frame">
        <Globe
          variant="hero"
          nodes={nodes}
          beat={beat}
          theme={theme}
          connected={connected}
          active={code}
          follow={!!code && (code === focus || (pinned?.code === code && !!pinned.follow))}
          cardRef={card}
          onHover={(c) => {
            clearTimeout(clear.current)
            if (c) setHover(c)
            else clear.current = setTimeout(() => !inCard.current && setHover(null), 160)
          }}
          onPick={(c, type) => {
            if (!c) return setPinned(null)
            const g = byCode.get(c)
            if (g && g.nodes.length === 1 && type === "mouse") return onOpen(g.nodes[0])
            setPinned(pinned?.code === c ? null : { code: c, by: type })
          }}
        />
        {group && (
          <GlobeCard
            key={group.code}
            cardRef={card}
            group={group}
            onOpen={onOpen}
            pinned={pinned?.code === group.code ? (pinned.by === "keyboard" ? "keyboard" : "pointer") : null}
            onClose={unpin}
            onEnter={() => { inCard.current = true; clearTimeout(clear.current) }}
            onLeave={() => { inCard.current = false; setHover(null) }}
          />
        )}
        <div className="flow-key" aria-hidden="true">
          <span data-dir="down"><i></i>{T("下载")}</span>
          <span data-dir="up"><i></i>{T("上传")}</span>
        </div>
      </div>
      <div className="region-block">
        <div className="hero-sub">
          <h2 id="region-title">{T("地区")}</h2>
          <span className="count-badge num">{groups.length}</span>
          {pages > 1 && (
            <div className="band-pager">
              <span className="num" aria-live="polite">{T("{page} / {pages}", { page: at + 1, pages })}</span>
              <button type="button" className="band-page" aria-label={T("上一页地区")} disabled={at === 0} onClick={() => setPage(at - 1)}><Icon name="chevron-left" size={14} /></button>
              <button type="button" className="band-page" aria-label={T("下一页地区")} disabled={at === pages - 1} onClick={() => setPage(at + 1)}><Icon name="chevron-right" size={14} /></button>
            </div>
          )}
        </div>
        <ul
          ref={list}
          className="band-table"
          aria-labelledby="region-title"
          onPointerEnter={(e) => { if (e.pointerType === "mouse") listHover.current = true }}
          onPointerLeave={() => { listHover.current = false }}
        >
          {shown.map((g) => (
            <li key={g.code} className="band-row">
              <button
                type="button"
                className="band-row-button"
                data-code={g.code}
                data-status={g.status}
                data-active={code === g.code ? "true" : undefined}
                aria-haspopup={g.nodes.length > 1 ? "dialog" : undefined}
                aria-expanded={g.nodes.length > 1 ? pinned?.code === g.code : undefined}
                onPointerEnter={(e) => e.pointerType === "mouse" && setFocus(g.code)}
                onPointerLeave={(e) => e.pointerType === "mouse" && setFocus(null)}
                onFocus={() => setFocus(g.code)}
                onBlur={() => setFocus(null)}
                onClick={(e) => {
                  if (g.nodes.length === 1) return onOpen(g.nodes[0])
                  setPinned({ code: g.code, by: e.detail === 0 ? "keyboard" : "pointer", follow: true })
                }}
              >
                {/* The name a screen reader gets is the row as it reads: the
                    place, then the node and its status or the count, then the
                    rates. A row that is not online says its status instead. */}
                <span className="band-name">
                  <StatusDot status={g.status} />
                  <span className="band-name-text">{countryName(g.code)}</span>
                  {g.nodes.length > 1 ? (
                    <span className="band-count num">{g.nodes.length}<span className="sr-only"> {T("个节点", { n: g.nodes.length })}</span></span>
                  ) : (
                    <span className="sr-only">{g.online ? T("{name}，{status}", { name: g.nodes[0].name, status: connectionLabel(g.nodes[0]) }) : g.nodes[0].name}</span>
                  )}
                </span>
                {g.online ? <FlowCells rx={g.rx} tx={g.tx} /> : <span className="band-cell band-state">{T(CONNECTION[g.status])}</span>}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
