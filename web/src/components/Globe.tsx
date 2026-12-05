import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react"

import { countryName, subsolar } from "../../../shared/geo.ts"
import { T } from "../../../shared/i18n.ts"
import { CONNECTION, connection, connectionLabel } from "../../../shared/nodes.ts"
import { spark, type Node } from "../lib/api"
import { createGlobe, fleetCentre, STATUS_RANK, type GlobeEngine, type Group, type Variant } from "../lib/globe"
import { cx } from "../lib/hooks"
import { FlowCells, FlowValue, Region, StatusDot } from "./ui/status"

const LAYER_STYLE: CSSProperties = { position: "absolute", inset: 0 }

/**
 * The globe canvas pair and its loop. `hero` carries the fleet and its traffic;
 * `backdrop` is a quiet horizon behind sign-in.
 */
export function Globe({ variant = "hero", groups = [], beat, theme, connected = true, active = null, follow = false, onPick, cardRef }: {
  variant?: Variant
  groups?: Group[]
  beat?: number
  theme?: string
  connected?: boolean
  active?: string | null
  follow?: boolean
  onPick?: (code: string | null, pointer: string) => void
  cardRef?: RefObject<HTMLDivElement | null>
}) {
  const host = useRef<HTMLDivElement>(null)
  const glCanvas = useRef<HTMLCanvasElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const engine = useRef<GlobeEngine | null>(null)
  const handlers = useRef({ onPick })
  const cardSize = useRef({ w: 0, h: 0 })
  const lastAnchor = useRef("")
  const start = useRef({ groups })
  const latestGroups = useRef(groups)
  useLayoutEffect(() => {
    handlers.current = { onPick }
    latestGroups.current = groups
  })

  // Measure the open card with a ResizeObserver instead of reading offsetWidth
  // inside the animation loop every frame.
  useEffect(() => {
    lastAnchor.current = ""
    const el = cardRef?.current
    if (!el || !active) {
      cardSize.current = { w: 0, h: 0 }
      return
    }
    const measure = () => {
      cardSize.current = { w: Math.round(el.offsetWidth), h: Math.round(el.offsetHeight) }
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [cardRef, active])

  useLayoutEffect(() => {
    const first = start.current
    const at = variant === "backdrop" ? { lon: subsolar(new Date()).lon - 64, lat: 12 } : fleetCentre(first.groups)
    const globe = createGlobe(canvas.current!, host.current!, {
      variant,
      glCanvas: glCanvas.current!,
      lon: at.lon,
      lat: at.lat,
      spin: variant === "hero" ? -4.5 : -1.2,
      onPick: (code, type) => handlers.current.onPick?.(code, type),
      onAnchor: (point) => {
        const el = cardRef?.current
        if (!el) return
        if (!point) {
          if (lastAnchor.current !== "hidden") {
            el.style.visibility = "hidden"
            lastAnchor.current = "hidden"
          }
          return
        }
        const w = cardSize.current.w || el.offsetWidth
        const h = cardSize.current.h || el.offsetHeight
        if (!cardSize.current.w && w) cardSize.current = { w, h }
        // Beside the node while the frame has room for the card on either
        // side; on a narrow frame, docked to the edge across from the node.
        const docked = point.w < 2 * w + 36
        const x = docked ? (point.w - w) / 2 : Math.max(8, Math.min(point.w - w - 8, point.x + (point.x > point.w * 0.55 ? -w - 18 : 18)))
        const y = docked ? (point.y < point.h / 2 ? point.h - h - 8 : 8) : Math.max(8, Math.min(point.h - h - 8, point.y - h / 2))
        const rx = Math.round(x), ry = Math.round(y)
        const next = `${rx},${ry}`
        if (lastAnchor.current !== next) {
          el.style.visibility = "visible"
          el.style.translate = `${rx}px ${ry}px`
          lastAnchor.current = next
        }
      },
    })
    engine.current = globe
    return () => globe.destroy()
  }, [variant, cardRef])

  const groupsKey = useMemo(
    () => variant === "backdrop" ? "" : groups.map((g) => `${g.code}:${g.status}:${g.hot ? 1 : 0}:${g.online}:${g.nodes.length}:${Math.round(g.rx)}:${Math.round(g.tx)}`).join("|"),
    [variant, groups],
  )
  useEffect(() => {
    if (variant !== "backdrop") engine.current?.setGroups(latestGroups.current)
  }, [variant, groupsKey])
  useEffect(() => { engine.current?.restyle() }, [theme])
  useEffect(() => { if (beat !== undefined) engine.current?.beat() }, [beat])
  useEffect(() => { engine.current?.setConnected(connected) }, [connected])
  useEffect(() => { engine.current?.setActive(active, follow) }, [active, follow])

  return (
    <div ref={host} className={cx("globe", `globe-${variant}`)} aria-hidden="true">
      <canvas ref={glCanvas} style={LAYER_STYLE}></canvas>
      <canvas ref={canvas} style={LAYER_STYLE}></canvas>
    </div>
  )
}

function GlobeCard({ group, onOpen, pinnedBy, onClose, cardRef }: {
  group: Group
  onOpen: (node: Node) => void
  pinnedBy: "keyboard" | "pointer"
  onClose: () => void
  cardRef: RefObject<HTMLDivElement | null>
}) {
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (pinnedBy === "keyboard") requestAnimationFrame(() => first.current?.focus())
  }, [pinnedBy])
  return (
    <div
      ref={cardRef}
      className="globe-card is-pinned"
      role="dialog"
      aria-label={countryName(group.code)}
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
          <button type="button" key={n.id} ref={i === 0 ? first : undefined} className="globe-card-row" onClick={() => onOpen(n)}>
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
// Show up to eight regions directly without collapsing or paginating.
const REGION_INITIAL = 8
function minuteRate(id: number) {
  const recent = spark(id).slice(-30)
  return recent.length ? recent.reduce((t, p) => t + (p.rx || 0) + (p.tx || 0), 0) / recent.length : 0
}

/**
 * The fleet band's globe with its click-pinned card, flow key and the full list
 * of places. Hover never opens a card or turns the globe; clicking a marker or
 * a region row selects it and reveals its nodes.
 */
export function FleetGlobe({ groups, beat, theme, connected, onOpen }: { groups: Group[]; beat?: number; theme?: string; connected: boolean; onOpen: (node: Node) => void }) {
  const [pinned, setPinned] = useState<{ code: string; by: "keyboard" | "pointer" } | null>(null)
  const [expanded, setExpanded] = useState(false)
  const card = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const byCode = useMemo(() => new Map(groups.map((g) => [g.code, g])), [groups])
  const code = pinned && byCode.has(pinned.code) ? pinned.code : null
  const group = code ? byCode.get(code) : undefined

  // Worst status first, then the busiest over the last minute. The order is
  // taken afresh at most every 30 seconds, and never while the list is under
  // the pointer, holds the focus or has a card pinned, so a row does not move
  // away from the hand reaching for it. The figures still follow every push.
  const list = useRef<HTMLUListElement>(null)
  const listHover = useRef(false)
  const [order, setOrder] = useState<{ codes: string[]; at: number }>({ codes: [], at: 0 })
  const known = order.codes.filter((c) => byCode.has(c))
  const ordered = [...known, ...groups.map((g) => g.code).filter((c) => !known.includes(c))].map((c) => byCode.get(c)!)
  const hasMore = ordered.length > REGION_INITIAL
  const shown = expanded || !hasMore ? ordered : ordered.slice(0, REGION_INITIAL)

  useEffect(() => {
    const frozen = !!pinned || listHover.current || !!list.current?.contains(document.activeElement)
    setOrder((prev) => {
      if (prev.at && (frozen || Date.now() - prev.at < REGION_SORT_MS)) return prev
      const mean = new Map(groups.map((g) => [g.code, g.nodes.reduce((t, n) => t + minuteRate(n.id), 0)]))
      const codes = [...groups].sort((x, y) => STATUS_RANK[y.status] - STATUS_RANK[x.status] || mean.get(y.code)! - mean.get(x.code)!).map((g) => g.code)
      return { codes, at: Date.now() }
    })
  }, [groups, pinned])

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
          groups={groups}
          beat={beat}
          theme={theme}
          connected={connected}
          active={code}
          follow={!!code}
          cardRef={card}
          onPick={(c, type) => {
            if (!c) return setPinned(null)
            setPinned((prev) => (prev?.code === c ? null : { code: c, by: type === "keyboard" ? "keyboard" : "pointer" }))
          }}
        />
        {group && pinned && (
          <GlobeCard
            key={group.code}
            cardRef={card}
            group={group}
            onOpen={onOpen}
            pinnedBy={pinned.by}
            onClose={unpin}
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
                aria-haspopup="dialog"
                aria-expanded={code === g.code}
                onClick={(e) => {
                  const by = e.detail === 0 ? "keyboard" : "pointer"
                  setPinned((prev) => (prev?.code === g.code ? null : { code: g.code, by }))
                }}
              >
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
        {hasMore && (
          <button type="button" className="link-button band-more" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? T("收起地区") : T("显示全部 {n} 个地区", { n: ordered.length })}
          </button>
        )}
      </div>
    </div>
  )
}
