import assert from "node:assert/strict"
import { createGlobe, type Group } from "./globe.ts"

// The globe runs here on stand-in canvases that count what is drawn: WebGL
// draws directly onto its own stacked canvas (never copied into 2D), idle spin
// and flows stay within their frame budget, a static globe stops drawing
// altogether, and a lost WebGL context falls back cleanly to Canvas 2D.

type Counts = Record<string, number>
const calls: Counts = {}
const count = (name: string) => { calls[name] = (calls[name] || 0) + 1 }
const reset = () => { for (const k in calls) delete calls[k] }
let copiedGl = 0

// A 2D context that keeps what is set on it and counts every call.
function context2d(canvas: object) {
  const state: Record<string | symbol, unknown> = {
    canvas, fillStyle: "#000000", strokeStyle: "#000000", globalAlpha: 1, lineWidth: 1, font: "10px sans-serif",
    globalCompositeOperation: "source-over", textAlign: "start", textBaseline: "alphabetic", lineCap: "butt", lineJoin: "miter",
  }
  const results: Record<string, (...a: unknown[]) => unknown> = {
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
    measureText: (text) => ({ width: String(text).length * 6 }),
    drawImage: (src) => { if (src && typeof src === "object" && "gl" in src && (src as { gl: unknown }).gl) copiedGl++ },
  }
  return new Proxy(state, {
    get(target, prop) {
      if (prop in target) return target[prop]
      return (...args: unknown[]) => {
        count(`2d.${String(prop)}`)
        return results[String(prop)]?.(...args)
      }
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    },
  })
}

// Enough of WebGL 1 with instancing (no EXT_blend_minmax required anymore).
let glWanted = 0
let glLost = false
function webgl() {
  const extensions: Record<string, object> = {
    ANGLE_instanced_arrays: { vertexAttribDivisorANGLE() {}, drawArraysInstancedANGLE() { count("gl.drawInstanced") } },
    WEBGL_lose_context: { loseContext() {} },
  }
  const results: Record<string, (...a: unknown[]) => unknown> = {
    getShaderPrecisionFormat: () => ({ precision: 23, rangeMin: 127, rangeMax: 127 }),
    getExtension: (name) => extensions[String(name)] ?? null,
    getProgramParameter: () => true,
    getAttribLocation: () => 0,
    isContextLost: () => glLost,
    drawArrays: () => count("gl.drawArrays"),
    clear: () => count("gl.clear"),
  }
  return new Proxy({}, {
    get(_, prop) {
      if (typeof prop === "string" && /^[A-Z0-9_]+$/.test(prop)) return prop.length
      return (...args: unknown[]) => results[String(prop)]?.(...args) ?? {}
    },
  })
}

class Canvas extends EventTarget {
  width = 300
  height = 150
  style: Record<string, string> = {}
  ctx = context2d(this)
  gl: object | null = null
  getContext(type: string) {
    if (type === "2d") return this.ctx
    count(`getContext.${type}`)
    if (!glWanted || type !== "webgl") return null
    return (this.gl ??= webgl())
  }
}
const canvases: Canvas[] = []

// The page around it, with a clock and animation frames run by hand.
let now = 1000
let reduced = false
let frames: ((t: number) => void)[] = []
const css: Record<string, string> = {
  "--map-day": "120,180,90", "--map-night": "40,60,90", "--map-dusk": "200,120,80", "--map-day-alpha": "0.6", "--map-night-alpha": "0.4",
  "--globe-hi": "#f2f4f8", "--globe-lo": "#d8dde6", "--globe-rim": "rgba(0, 0, 0, 0.1)", "--globe-atmo": "122,162,255", "--globe-atmo-alpha": "0.2",
  "--globe-back": "rgba(60, 70, 90, 0.25)", "--globe-grid": "rgba(0, 0, 0, 0.06)", "--map-glow": "255,210,122",
  "--flow-down": "#3b82f6", "--flow-up": "#f97316", "--flow-glow": "0",
  "--ok": "#22c55e", "--warn": "#eab308", "--bad": "#ef4444", "--surface": "#ffffff", "--text": "#111111", "--text-2": "#555555", "--line-2": "#cccccc",
  "--font-sans": "sans-serif",
}
Object.assign(globalThis, {
  devicePixelRatio: 2,
  matchMedia: () => ({ get matches() { return reduced }, addEventListener() {}, removeEventListener() {} }),
  getComputedStyle: () => ({ getPropertyValue: (name: string) => css[name] ?? "" }),
  requestAnimationFrame: (f: (t: number) => void) => frames.push(f),
  cancelAnimationFrame: () => {},
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { observe() {} disconnect() {} },
  document: {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    createElement: () => { const c = new Canvas(); canvases.push(c); return c },
  },
})
Object.defineProperty(globalThis, "performance", { value: { now: () => now }, configurable: true })

function makeHost() {
  const classes = new Set<string>()
  return Object.assign(new EventTarget(), {
    style: {} as Record<string, string>,
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c), has: (c: string) => classes.has(c) },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 450 }),
  })
}
const group = (code: string, lon: number, lat: number, rx: number, tx: number): Group =>
  ({ code, lon, lat, nodes: [], status: "online", hot: false, online: 1, rx, tx })
const groups = [group("DE", 10, 51, 6e6, 6e6), group("US", -98, 39, 4e6, 18e6), group("JP", 138, 36, 30e6, 9e6), group("CN", 104, 35, 12e6, 3e6)]
const quietGroups = [group("DE", 10, 51, 0, 0), group("US", -98, 39, 0, 0)]

function start(opts: { spin?: number; list?: Group[]; onPick?: (code: string | null, pointer: string) => void } = {}) {
  const main = new Canvas()
  const glCanvas = new Canvas()
  const host = makeHost()
  canvases.length = 0
  canvases.push(glCanvas)
  frames = []
  copiedGl = 0
  const engine = createGlobe(main as unknown as HTMLCanvasElement, host as unknown as HTMLElement, {
    variant: "hero",
    glCanvas: glCanvas as unknown as HTMLCanvasElement,
    lon: 20,
    lat: 30,
    spin: opts.spin ?? -4.5,
    onPick: opts.onPick,
  })
  engine.setGroups(opts.list ?? groups)
  return { engine, host, main, glCanvas }
}

// Runs `n` 60Hz ticks and returns how many actual draws occurred.
function run(engine: ReturnType<typeof createGlobe>, n: number) {
  const before = engine.stats.draws
  for (let i = 0; i < n && frames.length; i++) {
    now += 1000 / 60
    const due = frames
    frames = []
    for (const f of due) f(now)
  }
  return engine.stats.draws - before
}

// Without WebGL the globe draws in Canvas 2D at a lean 15 fps budget.
{
  glWanted = 0
  reset()
  const { engine } = start()
  run(engine, 2)
  reset()
  const draws = run(engine, 60)
  assert.ok(draws > 10 && draws <= 16, `2D fallback draws/s: ${draws}`)
  assert.equal(calls["gl.drawArrays"], undefined)
  assert.equal(engine.stats.backend, "2d")
  assert.ok((calls["2d.arc"] || 0) / draws > 200, `2D land dots per draw: ${(calls["2d.arc"] || 0) / draws}`)
  engine.destroy()
  console.log("without WebGL the globe falls back to Canvas 2D at 15 fps")
}

// With WebGL the entire globe (body, land, flows, markers and cached label
// atlas) renders on the single WebGL canvas at <= 25 fps with ZERO 2D canvas
// work per frame, and recovers cleanly from context loss.
{
  glWanted = 1
  glLost = false
  reset()
  const { engine, glCanvas } = start()
  run(engine, 4) // warm up label atlas
  reset()
  copiedGl = 0
  const draws = run(engine, 60)
  assert.ok(draws >= 18 && draws <= 22, `WebGL hero draws/s: ${draws}`)
  assert.equal(engine.stats.backend, "webgl")
  assert.equal(copiedGl, 0, "WebGL canvas is never copied into the 2D canvas")
  assert.ok((calls["gl.drawArrays"] || 0) >= draws * 3, "body + far/near dots drawn on GPU")
  assert.ok((calls["gl.drawInstanced"] || 0) >= draws * 3, "graticule + flows + markers drawn on GPU")
  assert.equal(calls["2d.clearRect"] || 0, 0, "zero 2D clearRect while WebGL is active")
  assert.equal(calls["2d.createRadialGradient"] || 0, 0, "zero per-frame radial gradients")
  assert.equal(calls["2d.fillText"] || 0, 0, "zero per-frame label fillText calls")
  assert.equal(calls["2d.arc"] || 0, 0, "zero 2D arcs while WebGL is active")

  // Context loss hands drawing back to 2D until restored.
  glLost = true
  glCanvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }))
  reset()
  const lostDraws = run(engine, 20)
  assert.ok(lostDraws >= 1 && lostDraws <= 6, `lost draws in 333ms: ${lostDraws}`)
  assert.equal(calls["gl.drawArrays"], undefined)
  assert.ok((calls["2d.arc"] || 0) / lostDraws > 200, "lost: land drawn in 2D")
  glLost = false
  glCanvas.dispatchEvent(new Event("webglcontextrestored"))
  reset()
  const restoredDraws = run(engine, 20)
  assert.ok(restoredDraws >= 5 && restoredDraws <= 9, `restored draws in 333ms: ${restoredDraws}`)
  assert.ok((calls["gl.drawArrays"] || 0) >= restoredDraws * 3, "restored: back on GPU")
  engine.destroy()
  console.log("with WebGL the globe renders on one GPU canvas at 20 fps with zero 2D work and recovers from context loss")
}

// True idle: zero spin and zero traffic settles to 0 rAF callbacks and 0 draws
// even when periodic beat() pushes arrive.
{
  glWanted = 1
  glLost = false
  reset()
  const { engine } = start({ spin: 0, list: quietGroups })
  assert.equal(run(engine, 1), 1, "draws initial frame")
  engine.beat()
  assert.equal(frames.length, 0, "idle globe schedules no further frames")
  assert.equal(run(engine, 60), 0, "0 draws while idle")
  engine.destroy()
  console.log("static globe with zero traffic goes truly idle (0 draws)")
}

// Reduced motion draws one still picture and asks for no further frames.
{
  for (const gl of [0, 1]) {
    glWanted = gl
    reduced = true
    reset()
    const { engine } = start()
    assert.equal(run(engine, 30), 1)
    assert.equal(frames.length, 0)
    engine.destroy()
  }
  reduced = false
  console.log("reduced motion draws one frame, with or without WebGL")
}

// Touch never drags the globe; hover never triggers onPick; click does.
{
  glWanted = 1
  glLost = false
  const picks: (string | null)[] = []
  const { engine, host } = start({ spin: 0, list: quietGroups, onPick: (c) => picks.push(c) })
  run(engine, 1)
  const pe = (type: string, init: Record<string, unknown>) => Object.assign(new Event(type), init)
  // Touch drag does not enter dragging state or fire onPick.
  host.dispatchEvent(pe("pointerdown", { button: 0, clientX: 400, clientY: 225, pointerType: "touch", pointerId: 1 }))
  host.dispatchEvent(pe("pointermove", { clientX: 460, clientY: 225, pointerType: "touch", pointerId: 1 }))
  assert.equal(host.classList.has("is-dragging"), false, "touch swipe never drags the globe")
  host.dispatchEvent(pe("pointerup", { clientX: 460, clientY: 225, pointerType: "touch", pointerId: 1 }))
  assert.equal(picks.length, 0, "touch swipe never picks")
  // Mouse hover over empty/marker never fires onPick.
  host.dispatchEvent(pe("pointermove", { clientX: 400, clientY: 225, pointerType: "mouse" }))
  assert.equal(picks.length, 0, "hover never fires onPick")
  // Mouse click fires onPick once.
  host.dispatchEvent(pe("pointerdown", { button: 0, clientX: 400, clientY: 225, pointerType: "mouse", pointerId: 2 }))
  host.dispatchEvent(pe("pointerup", { clientX: 400, clientY: 225, pointerType: "mouse", pointerId: 2 }))
  assert.equal(picks.length, 1, "explicit click fires onPick")
  engine.destroy()
  console.log("touch never drags; hover never picks; click picks")
}
