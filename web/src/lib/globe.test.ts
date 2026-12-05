import assert from "node:assert/strict"
import { createGlobe, type Group } from "./globe.ts"

// The globe runs here on stand-in canvases that count what is drawn: which way
// it draws is chosen once, falls back to Canvas 2D without WebGL or when the
// context is lost, and a frame's 2D work stays bounded either way.

type Counts = Record<string, number>
const calls: Counts = {}
const count = (name: string) => { calls[name] = (calls[name] || 0) + 1 }
const reset = () => { for (const k in calls) delete calls[k] }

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

// Enough of WebGL 1 with blend min/max and instancing for the globe to choose it.
let glWanted = 0
let glLost = false
function webgl() {
  const extensions: Record<string, object> = {
    EXT_blend_minmax: { MAX_EXT: 0x8008 },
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
  "--globe-hi": "#f2f4f8", "--globe-lo": "#d8dde6", "--globe-rim": "rgba(0, 0, 0, 0.1)", "--globe-atmo": "#7aa2ff", "--globe-atmo-alpha": "0.2",
  "--globe-back": "rgba(60, 70, 90, 0.25)", "--globe-grid": "rgba(0, 0, 0, 0.06)", "--map-glow": "#ffd27a",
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

const host = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 450 }) })
const group = (code: string, lon: number, lat: number, rx: number, tx: number): Group =>
  ({ code, lon, lat, nodes: [], status: "online", hot: false, online: 1, rx, tx })
const groups = [group("DE", 10, 51, 6e6, 6e6), group("US", -98, 39, 4e6, 18e6), group("JP", 138, 36, 30e6, 9e6), group("CN", 104, 35, 12e6, 3e6)]

function start() {
  const main = new Canvas()
  canvases.length = 0
  frames = []
  const engine = createGlobe(main as unknown as HTMLCanvasElement, host as unknown as HTMLElement, { variant: "hero", lon: 20, lat: 30, spin: -4.5 })
  engine.setGroups(groups)
  return engine
}
// Runs `n` animation frames; returns how many drew.
function run(n: number) {
  let drawn = 0
  for (let i = 0; i < n && frames.length; i++) {
    now += 1000 / 60
    const due = frames
    frames = []
    const before = calls["2d.clearRect"] || 0
    for (const f of due) f(now)
    if ((calls["2d.clearRect"] || 0) > before) drawn++
  }
  return drawn
}

// Without WebGL every dot is a 2D shape, and WebGL is asked for only once.
{
  glWanted = 0
  reset()
  const engine = start()
  assert.equal(run(60), 60)
  assert.equal(calls["getContext.webgl2"], 1)
  assert.equal(calls["getContext.webgl"], 1)
  assert.equal(calls["gl.drawArrays"], undefined)
  assert.ok((calls["2d.arc"] || 0) / 60 > 500, `2D land dots: ${calls["2d.arc"]} arcs in 60 frames`)
  engine.destroy()
  console.log("without WebGL the globe draws in Canvas 2D")
}

// With WebGL the land, lines and traffic leave the 2D canvas; what stays there
// per frame is a few copies and the markers.
{
  glWanted = 1
  glLost = false
  reset()
  const engine = start()
  run(2)
  reset()
  assert.equal(run(60), 60)
  assert.ok(calls["gl.drawArrays"] >= 60, "the land is drawn on the GPU")
  assert.ok(calls["gl.drawInstanced"] >= 60, "the lines and traffic are drawn on the GPU")
  const per = (name: string) => (calls[`2d.${name}`] || 0) / 60
  assert.ok(per("arc") < 40, `2D arcs per frame: ${per("arc")}`)
  assert.ok(per("drawImage") <= 2, `copies per frame: ${per("drawImage")}`)
  // The markers' glow takes two gradients a frame; the lit ball three more only
  // when it is painted again, as the sun moves across it (every few frames).
  assert.ok(per("createRadialGradient") + per("createLinearGradient") < 3, `gradients per frame: ${per("createRadialGradient")}`)
  const total = Object.entries(calls).filter(([k]) => k.startsWith("2d.")).reduce((t, [, n]) => t + n, 0) / 60
  assert.ok(total < 250, `2D calls per frame: ${total}`)

  // A lost context hands the drawing back to Canvas 2D until it is restored.
  const gpu = canvases.find((c) => c.gl)!
  glLost = true
  gpu.dispatchEvent(new Event("webglcontextlost", { cancelable: true }))
  reset()
  run(10)
  assert.equal(calls["gl.drawArrays"], undefined)
  assert.ok((calls["2d.arc"] || 0) / 10 > 500, "lost: the land is drawn in 2D")
  glLost = false
  gpu.dispatchEvent(new Event("webglcontextrestored"))
  reset()
  run(10)
  assert.ok(calls["gl.drawArrays"] >= 10, "restored: the land is back on the GPU")
  assert.ok((calls["2d.arc"] || 0) / 10 < 40)
  engine.destroy()
  console.log("with WebGL the land and traffic are drawn on the GPU, and a lost context falls back to 2D")
}

// Reduced motion draws one still picture and asks for no further frames.
{
  for (const gl of [0, 1]) {
    glWanted = gl
    reduced = true
    reset()
    const engine = start()
    assert.equal(run(30), 1)
    assert.equal(frames.length, 0)
    engine.destroy()
  }
  reduced = false
  console.log("reduced motion draws one frame, with or without WebGL")
}
