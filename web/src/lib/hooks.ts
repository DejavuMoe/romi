import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react"
import { flushSync } from "react-dom"

import { getLocale, subscribe } from "../../../shared/i18n.ts"
import { readTheme, writeTheme, type Theme } from "./theme.ts"

// One query for the page, read on every call: animated figures ask on every
// render, and a fresh matchMedia each time is a style lookup each time.
const motionQuery = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null
export const reduceMotion = () => !!motionQuery?.matches

export const cx = (...parts: unknown[]) => parts.filter(Boolean).join(" ")

/**
 * A plain primary click, the only one a link may handle in place. With a
 * modifier, or any other button, the browser opens the link its own way.
 */
export const plainClick = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) =>
  e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey

/** The page language, re-rendering its caller when it changes. */
export function useLocale() {
  const [locale, setLocale] = useState(getLocale)
  useEffect(() => subscribe(setLocale), [])
  return locale
}

export type { Theme }

/**
 * The theme, stored per browser. Written on the toggle rather than on every
 * render: storing the resolved value at mount pins whatever the system preferred
 * at the first visit, and a visitor who never touched the switch would stop
 * following their own system. Where the browser can, the new theme is drawn
 * outward from the button that asked for it.
 */
export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => readTheme(() => localStorage, () => matchMedia("(prefers-color-scheme: dark)").matches))
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark")
  }, [theme])
  const toggle = (event?: { currentTarget: EventTarget | null }) => {
    const next: Theme = theme === "dark" ? "light" : "dark"
    writeTheme(() => localStorage, next)
    const root = document.documentElement
    // Flip `.dark` before React commits child layout effects (such as DayMap
    // reading computed CSS tokens on redraw), while still inside the view
    // transition callback so the browser captures the old theme first.
    const commit = () => {
      root.classList.toggle("dark", next === "dark")
      setTheme(next)
    }
    if (!document.startViewTransition || reduceMotion()) return commit()
    const r = event?.currentTarget instanceof Element ? event.currentTarget.getBoundingClientRect() : null
    const x = r ? r.left + r.width / 2 : innerWidth - 40
    const y = r ? r.top + r.height / 2 : 28
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
    root.classList.add("theme-transition")
    const vt = document.startViewTransition(() => {
      root.classList.toggle("dark", next === "dark")
      flushSync(() => setTheme(next))
    })
    vt.updateCallbackDone.catch(() => {})
    vt.ready.then(() => {
      root.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 620, easing: "cubic-bezier(.2,.7,.2,1)", pseudoElement: "::view-transition-new(root)" },
      )
    }, () => {})
    vt.finished.catch(() => {}).finally(() => root.classList.remove("theme-transition"))
  }
  return [theme, toggle] as const
}

// State that outlives the component: a list keeps its search and filter while
// a node's page is open over it. Gone on reload, like the rest of the page.
const kept = new Map<string, unknown>()
export function useKept<V>(key: string, initial: V): [V, (next: V) => void] {
  const [value, setValue] = useState<V>(() => (kept.has(key) ? (kept.get(key) as V) : initial))
  return [value, (next: V) => { kept.set(key, next); setValue(next) }]
}

// One clock per interval for the whole page: every badge and local sky that
// ticks each minute shares one timer and turns over in the same render.
// The subscribe and read functions are made once per interval, so a caller
// that renders again keeps its subscription and the timer keeps its phase.
type Clock = { subscribe: (fn: () => void) => () => void; read: () => number }
const clocks = new Map<number, Clock>()
function clock(ms: number): Clock {
  const held = clocks.get(ms)
  if (held) return held
  let now = Date.now()
  let timer: ReturnType<typeof setInterval> | null = null
  const listeners = new Set<() => void>()
  const made: Clock = {
    subscribe(fn) {
      listeners.add(fn)
      if (!timer) {
        now = Date.now()
        timer = setInterval(() => {
          now = Date.now()
          listeners.forEach((listener) => listener())
        }, ms)
      }
      return () => {
        listeners.delete(fn)
        if (!listeners.size && timer) {
          clearInterval(timer)
          timer = null
        }
      }
    },
    // Nobody is listening while the first caller renders, so the time held
    // may be old; it is renewed once it is a whole step old, never within one
    // render.
    read() {
      if (!timer && Date.now() - now >= ms) now = Date.now()
      return now
    },
  }
  clocks.set(ms, made)
  return made
}

/** The time now, refreshed every `ms`; callers with the same `ms` share one timer. */
export function useNow(ms = 1000) {
  const c = clock(ms)
  return useSyncExternalStore(c.subscribe, c.read)
}

/** An element's content width, following it as it resizes. */
export function useWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)))
    ro.observe(el)
    setWidth(Math.round(el.getBoundingClientRect().width))
    return () => ro.disconnect()
  }, [ref])
  return width
}

/** A page-wide shortcut; `typing` says whether a field holds the focus. */
export function useHotkey(match: (e: KeyboardEvent, typing: boolean) => boolean, handler: (e: KeyboardEvent) => void) {
  const latest = useRef({ match, handler })
  useLayoutEffect(() => {
    latest.current = { match, handler }
  })
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable
      if (latest.current.match(e, typing)) {
        e.preventDefault()
        latest.current.handler(e)
      }
    }
    addEventListener("keydown", on)
    return () => removeEventListener("keydown", on)
  }, [])
}

/** Page transitions share elements by name where the browser can. */
export function transition(update: () => void) {
  if (!document.startViewTransition || reduceMotion()) return update()
  const vt = document.startViewTransition(() => flushSync(update))
  vt.updateCallbackDone.catch(() => {})
  vt.ready.catch(() => {})
  vt.finished.catch(() => {})
}
