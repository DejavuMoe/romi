// The fleet on a turning globe, drawn on one canvas. Land is dotted from the
// Natural Earth mask and lit by where the sun is now. A node's traffic runs
// along arcs to and from the places it serves: download inbound, upload
// outbound, livelier the more it moves. The far ends are stand-ins spread over
// the land around the node, not real peers; only the node's own rates drive it.
import { isLand, place, RAD, subsolar, countryName, type Point } from "../../../shared/geo.ts"
import { intl } from "../../../shared/i18n.ts"
import { connection, type Connection } from "../../../shared/nodes.ts"
import type { Node } from "./api"
import { percent } from "./format.ts"

const TAU = Math.PI * 2
type Vec = [number, number, number]

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))
export const smoothstep = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}
/** Unit vector: x east at lon 0, y north, z out of the page at lon 0 / lat 0. */
const vec = (lon: number, lat: number): Vec => {
  const la = lat * RAD, lo = lon * RAD
  return [Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo)]
}
const hashText = (text: string) => {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return h >>> 0
}
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// How lively a rate looks, 0–1, on a log scale from 40 KiB/s to 48 MiB/s.
const RATE_LOW = Math.log10(40 * 1024)
const RATE_HIGH = Math.log10(48 * 1024 * 1024)
export const rateLevel = (rate: number) => (rate > 0 ? clamp01((Math.log10(rate) - RATE_LOW) / (RATE_HIGH - RATE_LOW)) : 0)

// ---- land -------------------------------------------------------------------
// Fibonacci points on the sphere, kept where the mask says land. `jitter` nudges
// each point by up to that share of the spacing, which keeps a sparse lattice
// from showing as rows when it is seen close up.
type Dots = { x: Float32Array; y: Float32Array; z: Float32Array; count: number; total: number }
const dotSets: Record<string, Dots> = {}
function landDots(count: number, jitter = 0): Dots {
  const key = `${count}/${jitter}`
  if (dotSets[key]) return dotSets[key]
  const golden = Math.PI * (3 - Math.sqrt(5))
  const step = Math.sqrt((4 * Math.PI) / count) / RAD
  const r = random(hashText("land"))
  const xs: number[] = [], ys: number[] = [], zs: number[] = []
  for (let i = 0; i < count; i++) {
    const y = 1 - ((i + 0.5) / count) * 2
    const theta = golden * i
    let lat = Math.asin(y) / RAD
    let lon = ((Math.atan2(Math.sin(theta), Math.cos(theta)) / RAD + 540) % 360) - 180
    if (jitter) {
      lat = Math.max(-89.9, Math.min(89.9, lat + (r() - 0.5) * 2 * jitter * step))
      lon = ((lon + ((r() - 0.5) * 2 * jitter * step) / Math.max(0.2, Math.cos(lat * RAD)) + 540) % 360) - 180
    }
    if (!isLand(lon, lat)) continue
    const v = vec(lon, lat)
    xs.push(v[0]); ys.push(v[1]); zs.push(v[2])
  }
  return (dotSets[key] = { x: Float32Array.from(xs), y: Float32Array.from(ys), z: Float32Array.from(zs), count: xs.length, total: count })
}

export type Colors = ReturnType<typeof globeColors>

/**
 * The colour of a dot for the sun's elevation there, in 72 shared buckets so a
 * frame is a few dozen fills rather than thousands.
 */
export function dotBucket(el: number) {
  const day = smoothstep(-7, 9, el)
  const dusk = Math.exp(-(((el + 2) / 5.5) ** 2))
  return Math.round(day * 11) * 6 + Math.min(5, Math.round(dusk * 5))
}
export function bucketStyle(key: number, c: Colors) {
  const day = Math.floor(key / 6) / 11
  const dusk = (key % 6) / 5
  const mix = (a: number, b: number, t: number) => a + (b - a) * t
  let r = mix(c.night[0], c.day[0], day), g = mix(c.night[1], c.day[1], day), b = mix(c.night[2], c.day[2], day)
  r = mix(r, c.dusk[0], dusk * 0.72); g = mix(g, c.dusk[1], dusk * 0.72); b = mix(b, c.dusk[2], dusk * 0.72)
  const a = Math.min(1, mix(c.nightA, c.dayA, day) + dusk * 0.25).toFixed(3)
  return { fill: `rgba(${r | 0},${g | 0},${b | 0},${a})`, rgba: [r | 0, g | 0, b | 0, Number(a)], scale: 0.82 + 0.3 * day + 0.25 * dusk }
}
type Light = { keys: Uint8Array; order: Uint32Array; runs: { key: number; start: number; end: number }[]; sun: Vec }
// Dots ordered by bucket, so each bucket is one contiguous run.
function lightDots(dots: Dots, sun: Point): Light {
  const s = vec(sun.lon, sun.lat)
  const keys = new Uint8Array(dots.count)
  for (let i = 0; i < dots.count; i++) {
    const d = dots.x[i] * s[0] + dots.y[i] * s[1] + dots.z[i] * s[2]
    keys[i] = dotBucket(Math.asin(Math.max(-1, Math.min(1, d))) / RAD)
  }
  const order = Uint32Array.from({ length: dots.count }, (_, i) => i).sort((a, b) => keys[a] - keys[b])
  const runs: Light["runs"] = []
  for (let i = 0; i < order.length; i++) {
    const k = keys[order[i]]
    if (!runs.length || runs[runs.length - 1].key !== k) runs.push({ key: k, start: i, end: i + 1 })
    else runs[runs.length - 1].end = i + 1
  }
  return { keys, order, runs, sun: s }
}

const GRATICULE = (() => {
  const lines: Float32Array[] = []
  for (const lat of [-60, -30, 0, 30, 60]) {
    const pts: number[] = []
    for (let lon = -180; lon <= 180; lon += 4) pts.push(...vec(lon, lat))
    lines.push(Float32Array.from(pts))
  }
  for (let lon = -180; lon < 180; lon += 30) {
    const pts: number[] = []
    for (let lat = -80; lat <= 80; lat += 4) pts.push(...vec(lon, lat))
    lines.push(Float32Array.from(pts))
  }
  return lines
})()
// Depth bands of the near side, [from, to, opacity]: the rim fades out.
const LIMB: [number, number, number][] = [[0.3, 1.01, 1], [0.14, 0.3, 0.62], [0.01, 0.14, 0.3]]
// How far the sun's side of the ball may drift, in CSS pixels and in its
// facing, before the kept picture of the ball is redrawn: well under one step
// of an 8-bit shade across these gradients.
const BODY_DRIFT = 1
const BODY_FADE = 0.004
// A turn smaller than this, in degrees, moves no dot by a hundredth of a pixel.
const STILL = 0.002
const DIRS = ["rx", "tx"] as const
const WHITE = [255, 255, 255, 1]

// ---- flows ------------------------------------------------------------------
function destination(lon: number, lat: number, bearing: number, dist: number): [number, number] {
  const p1 = lat * RAD, l1 = lon * RAD, d = dist * RAD
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(bearing))
  const l2 = l1 + Math.atan2(Math.sin(bearing) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2))
  return [((l2 / RAD + 540) % 360) - 180, p2 / RAD]
}
// Stand-in places a node exchanges traffic with: on land, spread around it.
function peersFor(code: string, lon: number, lat: number, count: number, salt: string): Vec[] {
  const r = random(hashText(`${code}/${salt}`))
  const out: Vec[] = []
  for (let slot = 0; slot < count; slot++) {
    for (let tries = 0; tries < 40; tries++) {
      const bearing = ((slot + 0.15 + 0.7 * r()) / count) * TAU
      const [plon, plat] = destination(lon, lat, bearing, 26 + r() * 58)
      if (plat < -54 || plat > 68 || !isLand(plon, plat)) continue
      out.push(vec(plon, plat))
      break
    }
  }
  return out
}
// Great-circle arc from a to b, lifted off the surface in the middle.
const ARC_STEPS = 40
function arcPoints(a: Vec, b: Vec) {
  const w = Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])))
  const sw = Math.sin(w) || 1
  const lift = 0.05 + 0.34 * (w / Math.PI)
  const out = new Float32Array((ARC_STEPS + 1) * 3)
  for (let i = 0; i <= ARC_STEPS; i++) {
    const t = i / ARC_STEPS
    const k0 = Math.sin((1 - t) * w) / sw, k1 = Math.sin(t * w) / sw
    const h = 1 + lift * Math.sin(Math.PI * t)
    out[i * 3] = (a[0] * k0 + b[0] * k1) * h
    out[i * 3 + 1] = (a[1] * k0 + b[1] * k1) * h
    out[i * 3 + 2] = (a[2] * k0 + b[2] * k1) * h
  }
  return out
}
const PEERS = 5
type Arc = { peer: Vec; pts: Float32Array; alpha: number; t: number; prev: number; pace: number }
type Side = { level: number; target: number; arcs: Arc[] }
type Flow = { v: Vec; rx: Side; tx: Side }
function flowFor(group: Group): Flow {
  const v = vec(group.lon, group.lat)
  const side = (salt: string): Side => {
    const r = random(hashText(`${group.code}/${salt}/phase`))
    return {
      level: 0,
      target: 0,
      arcs: peersFor(group.code, group.lon, group.lat, PEERS, salt).map((peer) => ({ peer, pts: arcPoints(v, peer), alpha: 0, t: r(), prev: 0, pace: 0.85 + 0.3 * r() })),
    }
  }
  return { v, rx: side("rx"), tx: side("tx") }
}

// ---- colours ----------------------------------------------------------------
/** Read from the canvas host, so a globe inside a themed section takes its colours. */
export function globeColors(el: Element) {
  const s = getComputedStyle(el)
  const v = (name: string) => s.getPropertyValue(name).trim()
  const rgb = (name: string) => v(name).split(",").map(Number)
  return {
    day: rgb("--map-day"), night: rgb("--map-night"), dusk: rgb("--map-dusk"),
    dayA: Number(v("--map-day-alpha")) || 0.6, nightA: Number(v("--map-night-alpha")) || 0.4,
    hi: v("--globe-hi"), lo: v("--globe-lo"), rim: v("--globe-rim"), atmo: v("--globe-atmo"), atmoA: Number(v("--globe-atmo-alpha")) || 0.2,
    back: v("--globe-back"), grid: v("--globe-grid"), glow: v("--map-glow"),
    down: v("--flow-down"), up: v("--flow-up"), luminous: v("--flow-glow") === "1",
    ok: v("--ok"), warn: v("--warn"), bad: v("--bad"), surface: v("--surface"), text: v("--text"), text2: v("--text-2"), line: v("--line-2"),
    font: v("--font-sans"),
  }
}
export const STATUS_COLOR: Record<Connection, "ok" | "warn" | "bad" | "line"> = { online: "ok", reconnecting: "warn", offline: "bad", never: "line" }

// ---- groups -------------------------------------------------------------------
export type Group = {
  code: string
  lon: number
  lat: number
  nodes: Node[]
  status: Connection
  hot: boolean
  online: number
  rx: number
  tx: number
}
export const STATUS_RANK: Record<Connection, number> = { offline: 3, reconnecting: 2, online: 1, never: 0 }

/** Nodes that share a country share a place: the hub knows a country, not a city. */
export function placeGroups(nodes: Node[]): Group[] {
  const groups = new Map<string, { code: string; lon: number; lat: number; nodes: Node[] }>()
  for (const n of nodes) {
    const p = place(n.country)
    if (!p) continue
    if (!groups.has(n.country)) groups.set(n.country, { code: n.country, lon: p[0], lat: p[1], nodes: [] })
    groups.get(n.country)!.nodes.push(n)
  }
  return [...groups.values()].map((g) => {
    const live = g.nodes.filter((n) => n.online && n.metrics)
    const status = g.nodes.map((n) => connection(n)).sort((a, b) => STATUS_RANK[b] - STATUS_RANK[a])[0]
    const hot = live.some((n) => Math.max(n.metrics!.cpu, percent(n.metrics!.mem_used, n.metrics!.mem_total), percent(n.metrics!.disk_used, n.metrics!.disk_total)) >= 85)
    return {
      ...g, status, hot, online: live.length,
      rx: live.reduce((t, n) => t + n.metrics!.net_rx, 0),
      tx: live.reduce((t, n) => t + n.metrics!.net_tx, 0),
    }
  })
}

const places = new Map<string, Vec>()
const placeOf = (g: Group) => {
  let v = places.get(g.code)
  if (!v) places.set(g.code, (v = vec(g.lon, g.lat)))
  return v
}

/** Where to face first: the middle of the fleet, tilted a little north. */
export function fleetCentre(groups: Group[]) {
  if (!groups.length) return { lon: 100, lat: 18 }
  const s = groups.reduce<Vec>((a, g) => { const v = vec(g.lon, g.lat); return [a[0] + v[0], a[1] + v[1], a[2] + v[2]] }, [0, 0, 0])
  return { lon: Math.atan2(s[0], s[2]) / RAD, lat: Math.max(8, Math.min(30, Math.asin(s[1] / (Math.hypot(...s) || 1)) / RAD)) }
}

// ---- drawing on the GPU -----------------------------------------------------
// Each frame moves thousands of land dots and a few thousand short strokes of
// traffic, and Canvas 2D turns every one into path work on both the page's
// thread and the GPU process. Where WebGL is at hand (and not a software
// stand-in) they are drawn by it instead, onto a canvas of their own that the
// frame copies in, with the shapes, colours, depth bands and order the 2D
// drawing has. No 3D library: two small programs, a buffer of unit vectors,
// the turn as four numbers and a list of strokes. Without WebGL, or when its
// context is lost, the 2D drawing stands.
const DOT_VS = `
attribute vec3 a_pos;
attribute vec4 a_style;
attribute float a_scale;
uniform vec4 u_turn;
uniform vec4 u_view;
uniform vec4 u_frame;
uniform vec3 u_dot;
uniform vec4 u_back;
varying vec4 v_color;
varying vec3 v_shape;
void main() {
  float x1 = a_pos.x * u_turn.x - a_pos.z * u_turn.y;
  float z1 = a_pos.x * u_turn.y + a_pos.z * u_turn.x;
  float y = a_pos.y * u_turn.z - z1 * u_turn.w;
  float z = a_pos.y * u_turn.w + z1 * u_turn.z;
  float px = u_view.x + u_view.z * x1;
  float py = u_view.y - u_view.z * y;
  float r = 0.0;
  v_color = vec4(0.0);
  if (u_dot.z > 0.5) {
    if (z < -0.05) { r = u_dot.x * 0.4; v_color = u_back; }
  } else if (py >= -4.0 && py <= u_dot.y + 4.0 && z > 0.01) {
    r = u_dot.x * a_scale * (0.35 + 0.65 * z);
    v_color = vec4(a_style.rgb, a_style.a * (z > 0.3 ? 1.0 : z > 0.14 ? 0.62 : 0.3));
  }
  vec2 c = vec2(px, py) * u_view.w - u_frame.xy;
  float rd = r * u_view.w;
  v_shape = vec3(c, rd);
  gl_Position = r > 0.0 ? vec4(c.x / u_frame.z * 2.0 - 1.0, 1.0 - c.y / u_frame.w * 2.0, 0.0, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
  gl_PointSize = r > 0.0 ? ceil(2.0 * rd) + 2.0 : 0.0;
}`
// Coverage as the 2D canvas works it out: the share of the pixel inside the
// square, or inside the disc on an 8×8 grid of samples where the edge crosses.
const DOT_FS = `
precision highp float;
uniform vec4 u_frame;
uniform vec3 u_dot;
varying vec4 v_color;
varying vec3 v_shape;
void main() {
  vec2 p = vec2(gl_FragCoord.x - 0.5, u_frame.w - gl_FragCoord.y - 0.5);
  float cover = 0.0;
  if (u_dot.z > 0.5) {
    vec2 d = max(min(p + 1.0, v_shape.xy + v_shape.z) - max(p, v_shape.xy - v_shape.z), 0.0);
    cover = d.x * d.y;
  } else {
    float rr = v_shape.z * v_shape.z, d = length(p + 0.5 - v_shape.xy);
    if (d <= v_shape.z - 0.71) cover = 1.0;
    else if (d < v_shape.z + 0.71) {
      for (int i = 0; i < 8; i++) {
        for (int j = 0; j < 8; j++) {
          vec2 s = p + (vec2(float(i), float(j)) + 0.5) * 0.125 - v_shape.xy;
          cover += step(dot(s, s), rr);
        }
      }
      cover *= 0.015625;
    }
  }
  if (cover <= 0.0) discard;
  float a = v_color.a * cover;
  gl_FragColor = vec4(v_color.rgb * a, a);
}`
// A stroke is a round-capped line from p0 to p1 (a disc when they meet), drawn
// over what is there. A piece of a longer line also knows its neighbours: the
// pixels nearest to it are its own, and it covers them as the whole line does,
// so the joins are not drawn twice.
const LINE_VS = `
attribute vec2 a_corner;
attribute vec4 a_seg;
attribute vec4 a_near;
attribute vec2 a_info;
attribute vec4 a_color;
uniform vec4 u_frame;
uniform float u_dpr;
varying vec4 v_seg;
varying vec4 v_near;
varying vec2 v_info;
varying vec4 v_color;
void main() {
  vec4 seg = a_seg * u_dpr;
  float r = a_info.x * u_dpr;
  vec2 d = seg.zw - seg.xy;
  float len = length(d);
  vec2 dir = len > 0.0 ? d / len : vec2(1.0, 0.0);
  vec2 nor = vec2(-dir.y, dir.x);
  vec2 p = (seg.xy + seg.zw) * 0.5 + dir * a_corner.x * (len * 0.5 + r + 1.0) + nor * a_corner.y * (r + 1.0);
  v_seg = seg;
  v_near = a_near * u_dpr;
  v_info = vec2(r, a_info.y);
  v_color = a_color;
  gl_Position = vec4(p.x / u_frame.z * 2.0 - 1.0, 1.0 - p.y / u_frame.w * 2.0, 0.0, 1.0);
}`
const LINE_FS = `
precision highp float;
uniform vec4 u_frame;
varying vec4 v_seg;
varying vec4 v_near;
varying vec2 v_info;
varying vec4 v_color;
float dist(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  float l = dot(ab, ab);
  float t = l > 0.0 ? clamp(dot(p - a, ab) / l, 0.0, 1.0) : 0.0;
  return length(p - a - ab * t);
}
void main() {
  vec2 p = vec2(gl_FragCoord.x - 0.5, u_frame.w - gl_FragCoord.y - 0.5);
  vec2 c = p + 0.5;
  float r = v_info.x;
  bool before = mod(v_info.y, 2.0) > 0.5, after = v_info.y > 1.5;
  float own = dist(c, v_seg.xy, v_seg.zw);
  float near = own;
  if (before) { float d = dist(c, v_near.xy, v_seg.xy); if (d < own) discard; near = min(near, d); }
  if (after) { float d = dist(c, v_seg.zw, v_near.zw); if (d <= own) discard; near = min(near, d); }
  float cover;
  if (near <= r - 0.71) cover = 1.0;
  else if (near > r + 0.71) discard;
  else {
    cover = 0.0;
    for (int i = 0; i < 8; i++) {
      for (int j = 0; j < 8; j++) {
        vec2 s = p + (vec2(float(i), float(j)) + 0.5) * 0.125;
        float d = dist(s, v_seg.xy, v_seg.zw);
        if (before) d = min(d, dist(s, v_near.xy, v_seg.xy));
        if (after) d = min(d, dist(s, v_seg.zw, v_near.zw));
        cover += step(d, r);
      }
    }
    cover *= 0.015625;
  }
  if (cover <= 0.0) discard;
  float a = v_color.a * cover;
  gl_FragColor = vec4(v_color.rgb * a, a);
}`
/** Floats per stroke: p0, p1, the neighbours before and after, radius, which neighbours, colour. */
export const LINE = 14

type GL = WebGLRenderingContext | WebGL2RenderingContext
export type GpuView = {
  cl: number; sl: number; cp: number; sp: number
  cx: number; cy: number; R: number; dpr: number; w: number; h: number; dotR: number
}
export type Gpu = NonNullable<ReturnType<typeof gpuLayer>>

// A picture copied in whole: the kept ball, or a layer drawn on its own.
const COPY_VS = `
attribute vec2 a_corner;
uniform vec4 u_rect;
uniform vec4 u_frame;
varying vec2 v_uv;
void main() {
  vec2 t = a_corner * 0.5 + 0.5;
  vec2 p = u_rect.xy + t * u_rect.zw;
  v_uv = vec2(t.x, 1.0 - t.y);
  gl_Position = vec4(p.x / u_frame.z * 2.0 - 1.0, 1.0 - p.y / u_frame.w * 2.0, 0.0, 1.0);
}`
const COPY_FS = `
precision highp float;
uniform sampler2D u_image;
uniform float u_flip;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_image, u_flip > 0.5 ? vec2(v_uv.x, 1.0 - v_uv.y) : v_uv);
}`

/**
 * The GPU drawing, or null where it would not pay: no WebGL, a software
 * renderer, no high precision, no instancing, or no way to keep overlapping
 * shapes of one kind from adding up (they cover each other the way one 2D
 * path covers itself: the stronger wins).
 */
export function gpuLayer(canvas: HTMLCanvasElement) {
  const attrs: WebGLContextAttributes = { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, failIfMajorPerformanceCaveat: true }
  let gl: GL | null = null
  try {
    gl = (canvas.getContext("webgl2", attrs) as WebGL2RenderingContext | null) || (canvas.getContext("webgl", attrs) as WebGLRenderingContext | null)
  } catch {
    gl = null
  }
  if (!gl) return null
  const g: GL = gl
  const two = typeof WebGL2RenderingContext !== "undefined" && g instanceof WebGL2RenderingContext
  if (!g.getShaderPrecisionFormat(g.FRAGMENT_SHADER, g.HIGH_FLOAT)?.precision) return null
  let max = 0
  let instanced: { divisor(index: number, n: number): void; draw(mode: number, first: number, count: number, n: number): void } | null = null
  function capabilities() {
    if (two) {
      const g2 = g as WebGL2RenderingContext
      max = g2.MAX
      instanced = { divisor: (i, n) => g2.vertexAttribDivisor(i, n), draw: (m, f, c, n) => g2.drawArraysInstanced(m, f, c, n) }
    } else {
      max = g.getExtension("EXT_blend_minmax")?.MAX_EXT ?? 0
      const ext = g.getExtension("ANGLE_instanced_arrays")
      instanced = ext && { divisor: (i, n) => ext.vertexAttribDivisorANGLE(i, n), draw: (m, f, c, n) => ext.drawArraysInstancedANGLE(m, f, c, n) }
    }
  }
  capabilities()
  if (!max || !instanced) return null

  type Program = { p: WebGLProgram; a: Record<string, number>; u: Record<string, WebGLUniformLocation | null> }
  let dot: Program | null = null, line: Program | null = null, copy: Program | null = null
  let pos: WebGLBuffer | null = null, style: WebGLBuffer | null = null, corners: WebGLBuffer | null = null, lines: WebGLBuffer | null = null
  // The layer one kind of shape is gathered on before it goes over the rest,
  // and the kept picture of the ball.
  let layer: { fb: WebGLFramebuffer | null; tex: WebGLTexture | null; w: number; h: number } = { fb: null, tex: null, w: 0, h: 0 }
  let ball: WebGLTexture | null = null, ballKey: unknown = null
  let lost = false
  let dotsAt: Dots | null = null, count = 0
  let styled: Light | null = null, styledWith: unknown = null
  let linesSize = 0
  let W = 1, H = 1

  function program(vs: string, fs: string, attributes: string[], uniforms: string[]): Program | null {
    const shader = (type: number, text: string) => {
      const s = g.createShader(type)!
      g.shaderSource(s, text)
      g.compileShader(s)
      return s
    }
    const p = g.createProgram()!
    g.attachShader(p, shader(g.VERTEX_SHADER, vs))
    g.attachShader(p, shader(g.FRAGMENT_SHADER, fs))
    g.linkProgram(p)
    if (!g.getProgramParameter(p, g.LINK_STATUS)) return null
    return {
      p,
      a: Object.fromEntries(attributes.map((name) => [name, g.getAttribLocation(p, name)])),
      u: Object.fromEntries(uniforms.map((name) => [name, g.getUniformLocation(p, name)])),
    }
  }
  const texture = () => {
    const t = g.createTexture()
    g.bindTexture(g.TEXTURE_2D, t)
    for (const [k, v] of [[g.TEXTURE_MIN_FILTER, g.NEAREST], [g.TEXTURE_MAG_FILTER, g.NEAREST], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, k, v)
    return t
  }
  function setup() {
    capabilities()
    dot = program(DOT_VS, DOT_FS, ["a_pos", "a_style", "a_scale"], ["u_turn", "u_view", "u_frame", "u_dot", "u_back"])
    line = program(LINE_VS, LINE_FS, ["a_corner", "a_seg", "a_near", "a_info", "a_color"], ["u_frame", "u_dpr"])
    copy = program(COPY_VS, COPY_FS, ["a_corner"], ["u_rect", "u_frame", "u_image", "u_flip"])
    pos = g.createBuffer(); style = g.createBuffer(); corners = g.createBuffer(); lines = g.createBuffer()
    g.bindBuffer(g.ARRAY_BUFFER, corners)
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), g.STATIC_DRAW)
    layer = { fb: g.createFramebuffer(), tex: texture(), w: 0, h: 0 }
    ball = texture(); ballKey = null
    dotsAt = null; styled = null; linesSize = 0
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    return !!(dot && line && copy)
  }
  if (!setup()) return null
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); lost = true; dot = line = copy = null })
  canvas.addEventListener("webglcontextrestored", () => { lost = !setup() })
  const attrib = (index: number, buffer: WebGLBuffer | null, size: number, stride: number, offset: number, divisor: number) => {
    if (index < 0) return
    g.bindBuffer(g.ARRAY_BUFFER, buffer)
    g.enableVertexAttribArray(index)
    g.vertexAttribPointer(index, size, g.FLOAT, false, stride, offset)
    instanced!.divisor(index, divisor)
  }
  const off = (p: Program) => {
    for (const name in p.a) {
      const index = p.a[name]
      if (index < 0) continue
      instanced!.divisor(index, 0)
      g.disableVertexAttribArray(index)
    }
  }
  const over = () => { g.blendEquation(g.FUNC_ADD); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA) }
  function quad(tex: WebGLTexture | null, x: number, y: number, w: number, h: number, flip: boolean) {
    const P = copy!
    g.useProgram(P.p)
    g.activeTexture(g.TEXTURE0)
    g.bindTexture(g.TEXTURE_2D, tex)
    g.uniform1i(P.u.u_image, 0)
    g.uniform1f(P.u.u_flip, flip ? 1 : 0)
    g.uniform4f(P.u.u_rect, x, y, w, h)
    g.uniform4f(P.u.u_frame, 0, 0, W, H)
    attrib(P.a.a_corner, corners, 2, 8, 0, 0)
    g.drawArrays(g.TRIANGLES, 0, 6)
    off(P)
  }

  const api = {
    canvas,
    get ready() { return !lost && !!dot && !g.isContextLost() },
    /** Starts a picture the size of the frame, in device pixels. */
    begin(w: number, h: number) {
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      W = w; H = h
      g.bindFramebuffer(g.FRAMEBUFFER, null)
      g.viewport(0, 0, w, h)
      g.clearColor(0, 0, 0, 0)
      g.clear(g.COLOR_BUFFER_BIT)
      g.enable(g.BLEND)
      over()
    },
    /** A 2D canvas's picture over what is drawn, at whole device pixels; uploaded again only when `key` changes. */
    image(source: HTMLCanvasElement, x: number, y: number, key: unknown) {
      g.bindTexture(g.TEXTURE_2D, ball)
      if (key !== ballKey) {
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, source)
        ballKey = key
      }
      over()
      quad(ball, x, y, source.width, source.height, true)
    },
    /**
     * Shapes of one kind drawn by `draw` onto a layer of their own, where the
     * stronger of two overlapping wins, then laid over what is drawn.
     */
    union(draw: () => void) {
      if (layer.w !== W || layer.h !== H) {
        g.bindTexture(g.TEXTURE_2D, layer.tex)
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, W, H, 0, g.RGBA, g.UNSIGNED_BYTE, null)
        g.bindFramebuffer(g.FRAMEBUFFER, layer.fb)
        g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, layer.tex, 0)
        layer.w = W; layer.h = H
      }
      g.bindFramebuffer(g.FRAMEBUFFER, layer.fb)
      g.clear(g.COLOR_BUFFER_BIT)
      g.blendEquation(max)
      draw()
      g.bindFramebuffer(g.FRAMEBUFFER, null)
      over()
      quad(layer.tex, 0, 0, W, H, false)
    },
    /** One side of the world: the far side's faint squares, or the near side's lit dots. */
    dots(far: boolean, dots: Dots, light: Light, styles: ReturnType<typeof bucketStyle>[], back: number[], v: GpuView) {
      const P = dot!
      if (dotsAt !== dots) {
        const data = new Float32Array(dots.count * 3)
        for (let i = 0; i < dots.count; i++) { data[i * 3] = dots.x[i]; data[i * 3 + 1] = dots.y[i]; data[i * 3 + 2] = dots.z[i] }
        g.bindBuffer(g.ARRAY_BUFFER, pos)
        g.bufferData(g.ARRAY_BUFFER, data, g.STATIC_DRAW)
        dotsAt = dots; count = dots.count; styled = null
      }
      if (styled !== light || styledWith !== styles) {
        const data = new Float32Array(count * 5)
        for (let i = 0; i < count; i++) {
          const s = styles[light.keys[i]]
          data[i * 5] = s.rgba[0] / 255; data[i * 5 + 1] = s.rgba[1] / 255; data[i * 5 + 2] = s.rgba[2] / 255; data[i * 5 + 3] = s.rgba[3]
          data[i * 5 + 4] = s.scale
        }
        g.bindBuffer(g.ARRAY_BUFFER, style)
        g.bufferData(g.ARRAY_BUFFER, data, g.STATIC_DRAW)
        styled = light; styledWith = styles
      }
      g.useProgram(P.p)
      g.uniform4f(P.u.u_turn, v.cl, v.sl, v.cp, v.sp)
      g.uniform4f(P.u.u_view, v.cx, v.cy, v.R, v.dpr)
      g.uniform4f(P.u.u_frame, 0, 0, W, H)
      g.uniform3f(P.u.u_dot, v.dotR, v.h, far ? 1 : 0)
      g.uniform4f(P.u.u_back, back[0] / 255, back[1] / 255, back[2] / 255, back[3])
      attrib(P.a.a_pos, pos, 3, 12, 0, 0)
      attrib(P.a.a_style, style, 4, 20, 0, 0)
      attrib(P.a.a_scale, style, 1, 20, 16, 0)
      g.drawArrays(g.POINTS, 0, count)
      off(P)
    },
    /** Strokes, in order; `data` holds LINE floats each. */
    lines(data: Float32Array, n: number, dpr: number) {
      const P = line!
      if (!n) return
      g.bindBuffer(g.ARRAY_BUFFER, lines)
      if (linesSize < n * LINE) {
        linesSize = Math.max(n * LINE, linesSize * 2)
        g.bufferData(g.ARRAY_BUFFER, linesSize * 4, g.DYNAMIC_DRAW)
      }
      if (two) (g as WebGL2RenderingContext).bufferSubData(g.ARRAY_BUFFER, 0, data, 0, n * LINE)
      else g.bufferSubData(g.ARRAY_BUFFER, 0, data.subarray(0, n * LINE))
      g.useProgram(P.p)
      g.uniform4f(P.u.u_frame, 0, 0, W, H)
      g.uniform1f(P.u.u_dpr, dpr)
      attrib(P.a.a_corner, corners, 2, 8, 0, 0)
      attrib(P.a.a_seg, lines, 4, LINE * 4, 0, 1)
      attrib(P.a.a_near, lines, 4, LINE * 4, 16, 1)
      attrib(P.a.a_info, lines, 2, LINE * 4, 32, 1)
      attrib(P.a.a_color, lines, 4, LINE * 4, 40, 1)
      instanced!.draw(g.TRIANGLES, 0, 6, n)
      off(P)
    },
    /** Hands the GPU memory back now rather than at the next collection. */
    release() {
      g.getExtension("WEBGL_lose_context")?.loseContext()
      canvas.width = canvas.height = 1
    },
  }
  return api
}

/**
 * Strokes for the GPU, LINE floats each, in drawing order, and the box they
 * fill. A stroke runs from point `i` of `a` to point `j` of `b` (x, y pairs),
 * with the radius and opacity set beforehand: numbers handed to a call that is
 * not inlined are boxed, and a frame adds thousands of strokes.
 */
class Strokes {
  data = new Float32Array(LINE * 256)
  n = 0
  box = [0, 0, 0, 0]
  r = 0
  alpha = 0
  clear() {
    this.n = 0
    this.box[0] = this.box[1] = Infinity
    this.box[2] = this.box[3] = -Infinity
  }
  add(a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number, rgba: number[], before: ArrayLike<number> | null = null, k = 0, after: ArrayLike<number> | null = null, l = 0) {
    if ((this.n + 1) * LINE > this.data.length) {
      const more = new Float32Array(this.data.length * 2)
      more.set(this.data)
      this.data = more
    }
    const d = this.data, o = this.n++ * LINE, box = this.box, r = this.r
    const x0 = a[i], y0 = a[i + 1], x1 = b[j], y1 = b[j + 1]
    d[o] = x0; d[o + 1] = y0; d[o + 2] = x1; d[o + 3] = y1
    d[o + 4] = before ? before[k] : 0; d[o + 5] = before ? before[k + 1] : 0
    d[o + 6] = after ? after[l] : 0; d[o + 7] = after ? after[l + 1] : 0
    d[o + 8] = r; d[o + 9] = (before ? 1 : 0) + (after ? 2 : 0)
    d[o + 10] = rgba[0] / 255; d[o + 11] = rgba[1] / 255; d[o + 12] = rgba[2] / 255; d[o + 13] = rgba[3] * this.alpha
    if (x0 - r < box[0]) box[0] = x0 - r
    if (x1 - r < box[0]) box[0] = x1 - r
    if (y0 - r < box[1]) box[1] = y0 - r
    if (y1 - r < box[1]) box[1] = y1 - r
    if (x0 + r > box[2]) box[2] = x0 + r
    if (x1 + r > box[2]) box[2] = x1 + r
    if (y0 + r > box[3]) box[3] = y0 + r
    if (y1 + r > box[3]) box[3] = y1 + r
  }
}

// ---- engine -----------------------------------------------------------------
export type Variant = "hero" | "detail" | "backdrop"
export type Anchor = { x: number; y: number; w: number; h: number } | null
export type GlobeOptions = {
  variant: Variant
  lon?: number
  lat?: number
  spin?: number
  onHover?: (code: string | null) => void
  onPick?: (code: string | null, pointer: string) => void
  onAnchor?: (at: Anchor) => void
}
type Pressed = { x: number; y: number; lon: number; lat: number; moved: boolean; t: number; lastLon: number; lastLat: number; type: string }
type Ripple = { v: Vec; dir: "rx" | "tx"; level: number; born: number }

/**
 * One canvas, one animation loop. React hands it the groups and settings; it
 * hands back which group the pointer is on and where the open card should sit.
 */
export function createGlobe(canvas: HTMLCanvasElement, host: HTMLElement, opts: GlobeOptions) {
  const ctx = canvas.getContext("2d")!
  // Follows the system setting while the page is open, not only at creation.
  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)")
  let motion = !motionQuery.matches
  const variant = opts.variant
  const S = {
    w: 0, h: 0, dpr: 1, R: 0, cx: 0, cy: 0, dotR: 1,
    lon: opts.lon ?? 0, lat: opts.lat ?? 18, vlon: 0, vlat: 0,
    spin: opts.spin || 0, spinNow: 0, idleUntil: 0,
    groups: [] as Group[], flows: new Map<string, Flow>(), ripples: [] as Ripple[], sides: new Map<string, string>(),
    hover: null as string | null, active: null as string | null, follow: false, pressed: null as Pressed | null,
    connected: true, beatAt: -1e9, colors: null as Colors | null, styles: [] as ReturnType<typeof bucketStyle>[],
    dots: null as Dots | null, light: null as Light | null, lightAt: 0,
    px: null as Float32Array | null, py: null as Float32Array | null, pz: null as Float32Array | null, band: null as Int8Array | null,
    visible: true, seen: true, frame: 0, last: 0, drawn: 0, dirty: true, destroyed: false, widths: new Map<string, number>(), names: new Map<string, string>(),
    // What the kept pictures were drawn for: size, colours and light change `version`.
    version: 0, back: [0, 0, 0, 0] as number[], down: [0, 0, 0, 1] as number[], up: [0, 0, 0, 1] as number[],
    gl: undefined as Gpu | null | undefined, grid: new Strokes(), flowLines: new Strokes(), gridRgba: [0, 0, 0, 0] as number[], drawnLon: NaN, drawnLat: NaN,
    body: { layer: null as { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null, version: -1, sx: 0, sy: 0, sz: 0, x: 0, y: 0, drawn: 0 },
    base: { layer: null as { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null, version: -1, lon: 0, lat: 0 },
  }
  const buf: Vec = [0, 0, 0]

  // [r, g, b, alpha] of a CSS colour, as the canvas reads it.
  function cssColor(value: string) {
    ctx.fillStyle = "#000"
    ctx.fillStyle = value
    const text = String(ctx.fillStyle)
    if (text[0] === "#") return [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16)).concat(1)
    const [r = 0, g = 0, b = 0, a = 1] = (text.match(/[\d.]+/g) || []).map(Number)
    return [r, g, b, a]
  }
  function restyle() {
    const c = globeColors(host)
    S.colors = c
    S.styles = Array.from({ length: 72 }, (_, k) => bucketStyle(k, c))
    S.back = cssColor(c.back)
    S.down = cssColor(c.down)
    S.up = cssColor(c.up)
    S.gridRgba = cssColor(c.grid)
    S.widths.clear()
    S.version++
    S.dirty = true
  }
  function relight(now: number) {
    if (!S.dots) return
    S.light = lightDots(S.dots, subsolar(new Date()))
    S.lightAt = now
    S.version++
    S.dirty = true
  }
  function resize() {
    const r = host.getBoundingClientRect()
    S.w = Math.round(r.width)
    S.h = Math.round(r.height)
    if (!S.w || !S.h) return
    S.dpr = variant === "backdrop" ? 1 : Math.min(2, devicePixelRatio || 1)
    canvas.width = S.w * S.dpr
    canvas.height = S.h * S.dpr
    canvas.style.width = `${S.w}px`
    canvas.style.height = `${S.h}px`
    if (variant === "backdrop") {
      S.R = Math.max(S.w, S.h) * 0.72
      S.cx = S.w * 0.5
      S.cy = S.h + S.R * 0.42
    } else {
      S.R = Math.min(S.w, S.h) / 2 / (variant === "hero" ? 1.2 : 1.14)
      S.cx = S.w / 2
      S.cy = S.h / 2
    }
    // About one dot every 5.4 px across the face; coarser for the backdrop.
    const spacing = variant === "backdrop" ? 16 : 5.4
    const wanted = (4 * Math.PI * S.R * S.R) / (spacing * spacing)
    const count = Math.round(Math.max(6000, Math.min(variant === "backdrop" ? 60000 : 24000, wanted)) / 1000) * 1000
    if (!S.dots || S.dots.total !== count) {
      S.dots = landDots(count, variant === "backdrop" ? 0.42 : 0)
      relight(performance.now())
    }
    S.dotR = Math.max(0.9, S.R * Math.sqrt((4 * Math.PI) / count) * (variant === "backdrop" ? 0.18 : 0.24))
    S.version++
    S.dirty = true
  }

  // Rotation to the current view centre.
  let cl = 1, sl = 0, cp = 1, sp = 0
  const turn = () => {
    cl = Math.cos(S.lon * RAD); sl = Math.sin(S.lon * RAD); cp = Math.cos(S.lat * RAD); sp = Math.sin(S.lat * RAD)
  }
  const rot = (x: number, y: number, z: number): Vec => {
    const x1 = x * cl - z * sl, z1 = x * sl + z * cl
    buf[0] = x1
    buf[1] = y * cp - z1 * sp
    buf[2] = y * sp + z1 * cp
    return buf
  }
  // A lifted point shows unless the ball is in front of it.
  const seen = (p: Vec) => p[2] > 0 || p[0] * p[0] + p[1] * p[1] > 1

  function setGroups(groups: Group[]) {
    S.groups = groups
    const codes = new Set(groups.map((g) => g.code))
    for (const g of groups) if (!S.flows.has(g.code)) S.flows.set(g.code, flowFor(g))
    for (const code of [...S.flows.keys()]) if (!codes.has(code)) S.flows.delete(code)
    for (const g of groups) {
      const f = S.flows.get(g.code)!
      const live = S.connected && g.online > 0
      f.rx.target = live ? rateLevel(g.rx) : 0
      f.tx.target = live ? rateLevel(g.tx) : 0
      if (!motion) {
        f.rx.level = f.rx.target
        f.tx.level = f.tx.target
      }
    }
    S.dirty = true
    wake()
  }

  function hit(x: number, y: number, coarse: boolean) {
    turn()
    let best: string | null = null, dist = coarse ? 26 : 16
    for (const g of S.groups) {
      const p = spot(g)
      if (p[2] < 0.08) continue
      const d = Math.hypot(S.cx + S.R * p[0] - x, S.cy - S.R * p[1] - y)
      if (d < dist) { dist = d; best = g.code }
    }
    return best
  }

  // ---- drawing ----
  // Two ways to draw the same picture. With the GPU, the ball, its dots and
  // lines and the traffic are drawn there and copied in once a frame; the
  // markers and labels stay with the 2D canvas, on top. Without it, all of it
  // is 2D, as before. Either way the ball, its air and its warm side are kept
  // as a picture until the light has moved by less than a shade's step, and
  // while the view holds still (a place followed, a hover, a pause after a
  // drag, reduced motion) the whole world under the traffic is kept too.
  const layer = () => {
    const canvas = document.createElement("canvas")
    return { canvas, ctx: canvas.getContext("2d")! }
  }
  function paintBody(g: CanvasRenderingContext2D, c: Colors, sx: number, sy: number, sz: number) {
    const { cx, cy, R } = S
    // Air: a soft ring, warmer on the side the sun is on.
    const air = g.createRadialGradient(cx, cy, R * 0.96, cx, cy, R * 1.2)
    air.addColorStop(0, `rgba(${c.atmo},${c.atmoA})`)
    air.addColorStop(1, `rgba(${c.atmo},0)`)
    g.fillStyle = air
    g.beginPath(); g.arc(cx, cy, R * 1.2, 0, TAU); g.fill()
    const lx = cx + sx * R * 0.9, ly = cy - sy * R * 0.9
    const warm = g.createRadialGradient(lx, ly, 0, lx, ly, R * 0.9)
    warm.addColorStop(0, `rgba(${c.glow},${(0.26 * clamp01(0.4 + sz)).toFixed(3)})`)
    warm.addColorStop(1, `rgba(${c.glow},0)`)
    g.fillStyle = warm
    g.beginPath(); g.arc(cx, cy, R * 1.16, 0, TAU); g.fill()
    // The ball, brightest toward the sun.
    const ball = g.createRadialGradient(cx + sx * R * 0.45, cy - sy * R * 0.45, R * 0.05, cx, cy, R * 1.02)
    ball.addColorStop(0, c.hi)
    ball.addColorStop(1, c.lo)
    g.fillStyle = ball
    g.beginPath(); g.arc(cx, cy, R, 0, TAU); g.fill()
  }
  // A picture copied in at whole device pixels lands exactly where drawing would.
  const blit = (g: CanvasRenderingContext2D, image: CanvasImageSource, x: number, y: number) => {
    g.setTransform(1, 0, 0, 1, 0, 0)
    g.drawImage(image, x, y)
    g.setTransform(S.dpr, 0, 0, S.dpr, 0, 0)
  }
  /** The kept picture of the ball, drawn again if the light has moved on. */
  function body(c: Colors) {
    let sx = 0.4, sy = 0.4, sz = 0.8
    if (S.light) {
      const p = rot(S.light.sun[0], S.light.sun[1], S.light.sun[2])
      sx = p[0]; sy = p[1]; sz = p[2]
    }
    const B = S.body
    if (!B.layer || B.version !== S.version || Math.abs(sx - B.sx) * S.R > BODY_DRIFT || Math.abs(sy - B.sy) * S.R > BODY_DRIFT || Math.abs(sz - B.sz) > BODY_FADE) {
      const { cx, cy, R, dpr } = S
      const x0 = Math.max(0, Math.floor((cx - R * 1.2) * dpr) - 1), y0 = Math.max(0, Math.floor((cy - R * 1.2) * dpr) - 1)
      const x1 = Math.min(canvas.width, Math.ceil((cx + R * 1.2) * dpr) + 1), y1 = Math.min(canvas.height, Math.ceil((cy + R * 1.2) * dpr) + 1)
      const L = (B.layer ||= layer())
      if (L.canvas.width !== Math.max(1, x1 - x0) || L.canvas.height !== Math.max(1, y1 - y0)) {
        L.canvas.width = Math.max(1, x1 - x0)
        L.canvas.height = Math.max(1, y1 - y0)
      }
      L.ctx.setTransform(1, 0, 0, 1, 0, 0)
      L.ctx.clearRect(0, 0, L.canvas.width, L.canvas.height)
      L.ctx.setTransform(dpr, 0, 0, dpr, -x0, -y0)
      paintBody(L.ctx, c, sx, sy, sz)
      Object.assign(B, { version: S.version, sx, sy, sz, x: x0, y: y0, drawn: B.drawn + 1 })
    }
    return B as typeof B & { layer: NonNullable<typeof B.layer> }
  }

  // The dots on screen this frame, for the 2D drawing: where each falls and
  // which depth band of the near side it is in (-1: not drawn there).
  function project() {
    const { cx, cy, R, dots, h } = S
    if (!dots) return
    const n = dots.count
    if (!S.px || S.px.length !== n) {
      S.px = new Float32Array(n); S.py = new Float32Array(n); S.pz = new Float32Array(n); S.band = new Int8Array(n)
    }
    const px = S.px, py = S.py!, pz = S.pz!, band = S.band!
    for (let i = 0; i < n; i++) {
      const p = rot(dots.x[i], dots.y[i], dots.z[i])
      px[i] = cx + R * p[0]; py[i] = cy - R * p[1]; pz[i] = p[2]
      const z = pz[i]
      band[i] = py[i] < -4 || py[i] > h + 4 ? -1 : z > LIMB[0][0] && z <= LIMB[0][1] ? 0 : z > LIMB[1][0] && z <= LIMB[1][1] ? 1 : z > LIMB[2][0] && z <= LIMB[2][1] ? 2 : -1
    }
  }

  // Lines of latitude and longitude on the near side, as x, y and whether the
  // point continues a line; returns how many points.
  const gridPoints = new Float64Array(GRATICULE.reduce((n, line) => n + line.length, 0))
  function graticule() {
    const { cx, cy, R } = S
    let n = 0
    for (const points of GRATICULE) {
      let open = 0
      for (let i = 0; i < points.length; i += 3) {
        const p = rot(points[i], points[i + 1], points[i + 2])
        if (p[2] <= 0) { open = 0; continue }
        gridPoints[n * 3] = cx + R * p[0]; gridPoints[n * 3 + 1] = cy - R * p[1]; gridPoints[n * 3 + 2] = open
        n++
        open = 1
      }
    }
    return n
  }

  function drawLand(g: CanvasRenderingContext2D, c: Colors) {
    const { dots, light } = S
    if (!dots || !light) return
    project()
    const n = dots.count
    const px = S.px!, py = S.py!, pz = S.pz!, band = S.band!
    // The far side, faint through the ball.
    if (variant !== "backdrop") {
      g.fillStyle = c.back
      g.beginPath()
      const r = S.dotR * 0.8
      for (let i = 0; i < n; i++) if (pz[i] < -0.05) g.rect(px[i] - r / 2, py[i] - r / 2, r, r)
      g.fill()
    }
    g.strokeStyle = c.grid
    g.lineWidth = 1
    g.beginPath()
    for (let i = 0, n = graticule(); i < n; i++) {
      if (gridPoints[i * 3 + 2]) g.lineTo(gridPoints[i * 3], gridPoints[i * 3 + 1])
      else g.moveTo(gridPoints[i * 3], gridPoints[i * 3 + 1])
    }
    g.stroke()
    // The near side, lit by the sun, smaller and fainter toward the edge so the
    // crowded rows at the rim do not beat against each other.
    for (let b = 0; b < LIMB.length; b++) {
      g.globalAlpha = LIMB[b][2]
      for (const run of light.runs as Light["runs"]) {
        const style = S.styles[run.key]
        let open = false
        for (let k: number = run.start; k < run.end; k++) {
          const i = light.order[k]
          if (band[i] !== b) continue
          if (!open) { g.fillStyle = style.fill; g.beginPath(); open = true }
          const r = S.dotR * style.scale * (0.35 + 0.65 * pz[i])
          g.moveTo(px[i] + r, py[i])
          g.arc(px[i], py[i], r, 0, TAU)
        }
        if (open) g.fill()
      }
    }
    g.globalAlpha = 1
  }

  // The same world on the GPU: the kept ball, then each kind of shape on its
  // own layer laid over the last, in the 2D drawing's order.
  function gpuLand(gpu: Gpu, c: Colors) {
    const B = body(c)
    gpu.image(B.layer.canvas, B.x, B.y, B.drawn)
    const { dots, light } = S
    if (!dots || !light) return
    const view = { cl, sl, cp, sp, cx: S.cx, cy: S.cy, R: S.R, dpr: S.dpr, w: S.w, h: S.h, dotR: S.dotR }
    if (variant !== "backdrop") gpu.union(() => gpu.dots(true, dots, light, S.styles, S.back, view))
    const grid = S.grid
    grid.clear()
    grid.r = 0.5
    grid.alpha = 1
    for (let i = 0, n = graticule(); i < n; i++) if (gridPoints[i * 3 + 2]) grid.add(gridPoints, (i - 1) * 3, gridPoints, i * 3, S.gridRgba)
    gpu.union(() => gpu.lines(grid.data, grid.n, S.dpr))
    gpu.union(() => gpu.dots(false, dots, light, S.styles, S.back, view))
  }

  // When nothing under the traffic has moved since the last frame, the world
  // is drawn once into a kept picture and copied from then on.
  function stillness() {
    const B = S.base
    const kept = !!B.layer && B.version === S.version && Math.abs(S.lon - B.lon) <= STILL && Math.abs(S.lat - B.lat) <= STILL
    const still = Math.abs(S.lon - S.drawnLon) <= STILL && Math.abs(S.lat - S.drawnLat) <= STILL
    S.drawnLon = S.lon; S.drawnLat = S.lat
    if (!kept && !still) B.version = -1
    return { kept, still }
  }
  function keep(paint: (g: CanvasRenderingContext2D) => void) {
    const B = S.base
    const L = (B.layer ||= layer())
    if (L.canvas.width !== canvas.width || L.canvas.height !== canvas.height) {
      L.canvas.width = canvas.width
      L.canvas.height = canvas.height
    }
    L.ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0)
    L.ctx.clearRect(0, 0, S.w, S.h)
    L.ctx.lineCap = ctx.lineCap
    paint(L.ctx)
    Object.assign(B, { version: S.version, lon: S.lon, lat: S.lat })
  }

  function drawBase(c: Colors) {
    const { kept, still } = stillness()
    if (!kept && !still) {
      const B = body(c)
      blit(ctx, B.layer.canvas, B.x, B.y)
      drawLand(ctx, c)
      return
    }
    if (!kept) keep((g) => {
      const B = body(c)
      blit(g, B.layer.canvas, B.x, B.y)
      drawLand(g, c)
    })
    blit(ctx, S.base.layer!.canvas, 0, 0)
  }

  function gpuNow() {
    if (S.gl === undefined) S.gl = gpuLayer(document.createElement("canvas"))
    return S.gl && S.gl.ready ? S.gl : null
  }
  // A part of the GPU's picture, copied in at the same device pixels.
  function blitPart(g: CanvasRenderingContext2D, image: CanvasImageSource, x0: number, y0: number, x1: number, y1: number) {
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0))
    x1 = Math.min(canvas.width, Math.ceil(x1)); y1 = Math.min(canvas.height, Math.ceil(y1))
    if (x1 <= x0 || y1 <= y0) return
    g.setTransform(1, 0, 0, 1, 0, 0)
    g.drawImage(image, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0)
    g.setTransform(S.dpr, 0, 0, S.dpr, 0, 0)
  }
  function drawGpu(gpu: Gpu, c: Colors, now: number, dt: number) {
    const W = canvas.width, H = canvas.height, d = S.dpr
    // The traffic moves on and is listed first; it is drawn after the world.
    const flows = S.flowLines
    flows.clear()
    if (variant !== "backdrop") drawFlows(c, now, dt, flows)
    const fx0 = flows.box[0] * d - 2, fy0 = flows.box[1] * d - 2, fx1 = flows.box[2] * d + 2, fy1 = flows.box[3] * d + 2
    const { kept, still } = stillness()
    if (kept || still) {
      if (!kept) keep((g) => {
        gpu.begin(W, H)
        gpuLand(gpu, c)
        blit(g, gpu.canvas, 0, 0)
      })
      blit(ctx, S.base.layer!.canvas, 0, 0)
      if (!flows.n) return
      gpu.begin(W, H)
      gpu.lines(flows.data, flows.n, d)
      blitPart(ctx, gpu.canvas, fx0, fy0, fx1, fy1)
      return
    }
    gpu.begin(W, H)
    gpuLand(gpu, c)
    gpu.lines(flows.data, flows.n, d)
    const B = S.body
    blitPart(ctx, gpu.canvas, Math.min(B.x, fx0), Math.min(B.y, fy0), Math.max(B.x + B.layer!.canvas.width, fx1), Math.max(B.y + B.layer!.canvas.height, fy1))
  }

  // A point part-way along an arc, on screen, with whether it shows.
  const along = (pts: Float32Array, u: number, out: number[]) => {
    const f = Math.max(0, Math.min(ARC_STEPS, u * ARC_STEPS))
    const i = Math.min(ARC_STEPS - 1, Math.floor(f)), t = f - i
    const a = i * 3, b = a + 3
    const p = rot(pts[a] + (pts[b] - pts[a]) * t, pts[a + 1] + (pts[b + 1] - pts[a + 1]) * t, pts[a + 2] + (pts[b + 2] - pts[a + 2]) * t)
    out[0] = S.cx + S.R * p[0]; out[1] = S.cy - S.R * p[1]; out[2] = seen(p) ? 1 : 0
    return out
  }
  const pt = [0, 0, 0], prev = [0, 0, 0]
  const route = new Float64Array((ARC_STEPS + 1) * 3), spot2 = new Float64Array(2)
  /** `gpu`: list the strokes there instead of drawing them. */
  function drawFlows(c: Colors, now: number, dt: number, gpu: Strokes | null) {
    const { cx, cy, R } = S
    ctx.lineCap = "round"
    for (const g of S.groups) {
      const f = S.flows.get(g.code)
      if (!f) continue
      const emphasis = S.active && S.active !== g.code ? 0.3 : 1
      for (const dir of DIRS) {
        const side = f[dir]
        const color = dir === "rx" ? c.down : c.up
        const rgba = dir === "rx" ? S.down : S.up
        side.level += (side.target - side.level) * Math.min(1, dt * 1.8)
        const L = side.level
        const on = L > 0.015 ? 1 + Math.round(L * (side.arcs.length - 1)) : 0
        const speed = 0.16 + 0.9 * L
        const particles = 1 + Math.round(L * 3)
        const tail = 0.08 + 0.16 * L
        const head = 1.3 + 2.2 * L
        for (let index = 0; index < side.arcs.length; index++) {
          const arc = side.arcs[index]
          arc.alpha += ((index < on ? 1 : 0) - arc.alpha) * Math.min(1, dt * 1.4)
          if (arc.alpha < 0.01) continue
          const a = arc.alpha * emphasis
          // The route.
          if (gpu) {
            for (let i = 0; i <= ARC_STEPS; i++) {
              const p = rot(arc.pts[i * 3], arc.pts[i * 3 + 1], arc.pts[i * 3 + 2])
              route[i * 3] = cx + R * p[0]; route[i * 3 + 1] = cy - R * p[1]; route[i * 3 + 2] = seen(p) ? 1 : 0
            }
            gpu.r = (0.8 + 1.1 * L) / 2
            gpu.alpha = a * (0.12 + 0.22 * L)
            for (let i = 0; i < ARC_STEPS; i++) {
              const o = i * 3
              if (!route[o + 2] || !route[o + 5]) continue
              const before = i > 0 && route[o - 1] ? route : null, after = i + 2 <= ARC_STEPS && route[o + 8] ? route : null
              gpu.add(route, o, route, o + 3, rgba, before, o - 3, after, o + 6)
            }
          } else {
            ctx.strokeStyle = color
            ctx.globalAlpha = a * (0.12 + 0.22 * L)
            ctx.lineWidth = 0.8 + 1.1 * L
            ctx.beginPath()
            let open = false
            for (let i = 0; i <= ARC_STEPS; i++) {
              const p = rot(arc.pts[i * 3], arc.pts[i * 3 + 1], arc.pts[i * 3 + 2])
              if (!seen(p)) { open = false; continue }
              const x = cx + R * p[0], y = cy - R * p[1]
              if (open) ctx.lineTo(x, y)
              else ctx.moveTo(x, y)
              open = true
            }
            ctx.stroke()
          }
          // The far end, when that side of the world faces us.
          const end = rot(arc.peer[0], arc.peer[1], arc.peer[2])
          if (end[2] > 0.05) {
            const alpha = a * 0.4 * smoothstep(0.05, 0.3, end[2])
            const ex = cx + R * end[0], ey = cy - R * end[1], er = 1.2 + 0.6 * L
            if (gpu) {
              spot2[0] = ex; spot2[1] = ey
              gpu.r = er
              gpu.alpha = alpha
              gpu.add(spot2, 0, spot2, 0, rgba)
            } else {
              ctx.globalAlpha = alpha
              ctx.fillStyle = color
              ctx.beginPath(); ctx.arc(ex, ey, er, 0, TAU); ctx.fill()
            }
          }
          if (!motion) continue
          arc.prev = arc.t
          arc.t += dt * speed * arc.pace
          for (let k = 0; k < particles; k++) {
            const off = k / particles
            const at = (arc.t + off) % 1
            if (Math.floor(arc.prev + off) !== Math.floor(arc.t + off)) arrive(dir === "rx" ? f.v : arc.peer, dir, L, now)
            // Download travels peer → node, upload node → peer.
            const u = dir === "rx" ? 1 - at : at
            const from = dir === "rx" ? u + tail : u - tail
            const STEPS = 8
            along(arc.pts, from, prev)
            for (let s = 1; s <= STEPS; s++) {
              along(arc.pts, from + ((u - from) * s) / STEPS, pt)
              if (pt[2] && prev[2]) {
                const q = s / STEPS
                const alpha = a * q * q * 0.95, width = head * (0.35 + 0.75 * q)
                if (gpu) {
                  gpu.r = width / 2
                  gpu.alpha = alpha
                  gpu.add(prev, 0, pt, 0, rgba)
                } else {
                  ctx.globalAlpha = alpha
                  ctx.lineWidth = width
                  ctx.beginPath(); ctx.moveTo(prev[0], prev[1]); ctx.lineTo(pt[0], pt[1]); ctx.stroke()
                }
              }
              prev[0] = pt[0]; prev[1] = pt[1]; prev[2] = pt[2]
            }
            if (!pt[2]) continue
            // On a dark globe the head burns white inside its colour; on a
            // light one it is simply the colour, a little larger.
            if (gpu) {
              if (c.luminous) {
                gpu.r = head * 2.2
                gpu.alpha = a * (0.14 + 0.16 * L)
                gpu.add(pt, 0, pt, 0, rgba)
                gpu.r = head * 0.55
                gpu.alpha = a
                gpu.add(pt, 0, pt, 0, WHITE)
              } else {
                gpu.r = head * 0.75
                gpu.alpha = a
                gpu.add(pt, 0, pt, 0, rgba)
              }
            } else if (c.luminous) {
              ctx.globalAlpha = a * (0.14 + 0.16 * L)
              ctx.fillStyle = color
              ctx.beginPath(); ctx.arc(pt[0], pt[1], head * 2.2, 0, TAU); ctx.fill()
              ctx.globalAlpha = a
              ctx.fillStyle = "#ffffff"
              ctx.beginPath(); ctx.arc(pt[0], pt[1], head * 0.55, 0, TAU); ctx.fill()
            } else {
              ctx.globalAlpha = a
              ctx.fillStyle = color
              ctx.beginPath(); ctx.arc(pt[0], pt[1], head * 0.75, 0, TAU); ctx.fill()
            }
          }
        }
      }
    }
    ctx.globalAlpha = 1
  }

  function arrive(v: Vec, dir: "rx" | "tx", level: number, now: number) {
    if (S.ripples.length > 48) S.ripples.shift()
    S.ripples.push({ v, dir, level, born: now })
  }
  function drawRipples(c: Colors, now: number) {
    let kept = 0
    for (const r of S.ripples) if (now - r.born < 900) S.ripples[kept++] = r
    S.ripples.length = kept
    for (const r of S.ripples) {
      const p = rot(r.v[0], r.v[1], r.v[2])
      if (p[2] < 0.05) continue
      const q = (now - r.born) / 900
      const home = r.dir === "rx"
      ctx.strokeStyle = home ? c.down : c.up
      ctx.globalAlpha = (1 - q) * (home ? 0.3 + 0.45 * r.level : 0.25) * smoothstep(0.05, 0.3, p[2])
      ctx.lineWidth = home ? 1 + r.level : 1
      ctx.beginPath()
      ctx.arc(S.cx + S.R * p[0], S.cy - S.R * p[1], 2 + q * (home ? 6 + 12 * r.level : 5), 0, TAU)
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }

  const width = (text: string) => {
    if (!S.widths.has(text)) S.widths.set(text, ctx.measureText(text).width)
    return S.widths.get(text)!
  }
  // Intl is slow to ask for a country's name every frame.
  const nameOf = (code: string) => {
    const key = `${intl()}/${code}`
    if (!S.names.has(key)) S.names.set(key, countryName(code))
    return S.names.get(key)!
  }
  const spot = (g: Group) => {
    const v = placeOf(g)
    return rot(v[0], v[1], v[2])
  }
  function drawMarkers(c: Colors, now: number) {
    type Box = { x: number; y: number; w: number; h: number }
    const placed: Box[] = []
    const spots: { g: Group; x: number; y: number; z: number; active: boolean }[] = []
    for (const g of S.groups) {
      const p = spot(g)
      if (p[2] < 0.02) continue
      const x = S.cx + S.R * p[0], y = S.cy - S.R * p[1], z = p[2]
      const fade = smoothstep(0.02, 0.2, z) * (S.connected ? 1 : 0.6)
      const active = g.code === S.active
      const color = c[STATUS_COLOR[g.status]] || c.ok
      const f = S.flows.get(g.code)
      const L = f ? Math.max(f.rx.level, f.tx.level) : 0
      const size = (variant === "detail" ? 4 : 4.5) * (0.7 + 0.3 * z) * (active ? 1.25 : 1)
      // Halo, wider with more traffic.
      const reach = size * (3 + 3 * L)
      const halo = ctx.createRadialGradient(x, y, 0, x, y, reach)
      halo.addColorStop(0, color)
      halo.addColorStop(1, "transparent")
      ctx.globalAlpha = fade * (0.26 + 0.2 * L)
      ctx.fillStyle = halo
      ctx.beginPath(); ctx.arc(x, y, reach, 0, TAU); ctx.fill()
      // A push just arrived. It is stamped when it comes in, the frame with when
      // it was due, so on a busy page a push can be newer than the frame drawing
      // it; a negative age would give the ring a negative radius, which throws.
      const since = Math.max(0, now - S.beatAt)
      if (motion && g.status === "online" && since < 1600) {
        const q = since / 1600
        ctx.strokeStyle = color
        ctx.globalAlpha = fade * (1 - q) * 0.7
        ctx.lineWidth = 1.5
        ctx.beginPath(); ctx.arc(x, y, size + q * 16, 0, TAU); ctx.stroke()
      }
      ctx.globalAlpha = fade
      if (g.hot) {
        ctx.strokeStyle = c.bad
        ctx.lineWidth = 1.5
        ctx.beginPath(); ctx.arc(x, y, size + 4, 0, TAU); ctx.stroke()
      }
      if (active) {
        ctx.strokeStyle = c.text
        ctx.globalAlpha = fade * 0.5
        ctx.lineWidth = 1
        ctx.beginPath(); ctx.arc(x, y, size + 8, 0, TAU); ctx.stroke()
      }
      const blink = g.status === "reconnecting" && motion ? 0.55 + 0.45 * Math.cos(now / 220) : 1
      ctx.globalAlpha = fade * blink
      ctx.fillStyle = g.status === "offline" ? c.surface : color
      ctx.strokeStyle = g.status === "offline" ? color : c.surface
      ctx.lineWidth = g.status === "offline" ? 2.5 : 2
      ctx.beginPath(); ctx.arc(x, y, size, 0, TAU); ctx.fill(); ctx.stroke()
      ctx.globalAlpha = 1
      spots.push({ g, x, y, z, active })
      placed.push({ x: x - 10, y: y - 10, w: 20, h: 20 })
    }
    const all = variant === "hero" && S.R >= 150
    if (!all && !S.active) return
    ctx.font = `500 12px ${c.font}`
    ctx.textBaseline = "middle"
    const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    for (const { g, x, y, z, active } of spots.sort((a, b) => Number(b.active) - Number(a.active))) {
      if (!active && (!all || z < 0.18)) continue
      const name = nameOf(g.code)
      const count = g.nodes.length > 1 ? String(g.nodes.length) : ""
      const w = 16 + width(name) + (count ? width(count) + 14 : 0)
      const h = 22
      const choices: Record<string, { x: number; y: number }> = {
        right: { x: x + 12, y: y - h / 2 },
        left: { x: x - 12 - w, y: y - h / 2 },
        above: { x: x - w / 2, y: y - 14 - h },
        below: { x: x - w / 2, y: y + 14 },
      }
      const fits = (side: string) => {
        const b = { ...choices[side], w, h }
        return b.x > 2 && b.y > 2 && b.x + w < S.w - 2 && b.y + h < S.h - 2 && !placed.some((o) => overlaps(o, b))
      }
      const last = S.sides.get(g.code)
      const side = last && fits(last) ? last : ["right", "left", "above", "below"].find(fits)
      if (!side) continue
      S.sides.set(g.code, side)
      const b = { ...choices[side], w, h }
      placed.push(b)
      ctx.globalAlpha = active ? 1 : smoothstep(0.18, 0.4, z)
      ctx.fillStyle = c.surface
      ctx.strokeStyle = c.line
      ctx.lineWidth = 1
      ctx.beginPath(); ctx.roundRect(b.x, b.y, w, h, h / 2); ctx.fill(); ctx.stroke()
      ctx.fillStyle = active ? c.text : c.text2
      ctx.fillText(name, b.x + 8, b.y + h / 2 + 0.5)
      if (count) {
        const bx = b.x + 8 + width(name) + 6
        ctx.fillStyle = c[STATUS_COLOR[g.status]] || c.ok
        ctx.beginPath(); ctx.roundRect(bx, b.y + 4, width(count) + 8, h - 8, (h - 8) / 2); ctx.fill()
        ctx.fillStyle = c.surface
        ctx.fillText(count, bx + 4, b.y + h / 2 + 0.5)
      }
      ctx.globalAlpha = 1
    }
  }

  function render(now: number, dt: number) {
    const c = S.colors!
    ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0)
    ctx.clearRect(0, 0, S.w, S.h)
    turn()
    const gpu = gpuNow()
    if (gpu) drawGpu(gpu, c, now, dt)
    else {
      drawBase(c)
      if (variant !== "backdrop") drawFlows(c, now, dt, null)
    }
    if (variant !== "backdrop") {
      drawRipples(c, now)
      drawMarkers(c, now)
    }
    ctx.strokeStyle = c.rim
    ctx.lineWidth = 1
    ctx.beginPath(); ctx.arc(S.cx, S.cy, S.R + 0.5, 0, TAU); ctx.stroke()
    if (opts.onAnchor) {
      const g = S.active && S.groups.find((x) => x.code === S.active)
      const p = g ? spot(g) : null
      opts.onAnchor(p && p[2] > 0.02 ? { x: S.cx + S.R * p[0], y: S.cy - S.R * p[1], w: S.w, h: S.h } : null)
    }
  }

  function step(now: number) {
    S.frame = 0
    if (S.destroyed) return
    const dt = Math.min(0.05, (now - (S.last || now)) / 1000)
    S.last = now
    if (now - S.lightAt > 60000) relight(now)
    // Where the view is heading: a followed place, else the idle spin.
    const hold = S.pressed || S.hover || S.active || now < S.idleUntil
    S.spinNow += ((hold || !motion ? 0 : S.spin) - S.spinNow) * Math.min(1, dt * 2.5)
    const g = S.follow && S.active ? S.groups.find((x) => x.code === S.active) : undefined
    if (g) {
      const dl = ((((g.lon - S.lon) % 360) + 540) % 360) - 180
      const tl = Math.max(-40, Math.min(40, g.lat * 0.85))
      const k = motion ? Math.min(1, dt * 4) : 1
      S.lon += dl * k
      S.lat += (tl - S.lat) * k
      S.vlon = S.vlat = 0
    } else if (!S.pressed) {
      S.lon += (S.spinNow + S.vlon) * dt
      S.lat = Math.max(-60, Math.min(60, S.lat + S.vlat * dt))
      const decay = Math.exp(-dt * 2.6)
      S.vlon *= decay
      S.vlat *= decay
    }
    S.lon = ((((S.lon + 180) % 360) + 360) % 360) - 180
    const moving = motion && (Math.abs(S.spinNow) > 0.01 || Math.abs(S.vlon) > 0.05 || Math.abs(S.vlat) > 0.05 || !!g || S.groups.length > 0 || S.ripples.length > 0)
    // The backdrop is decoration: a lower frame rate is plenty.
    const due = variant !== "backdrop" || now - S.drawn > 40
    if ((S.dirty || moving || S.pressed) && due && S.w && S.colors) {
      render(now, dt)
      S.drawn = now
      S.dirty = false
    }
    if (S.visible && (moving || S.dirty)) S.frame = requestAnimationFrame(step)
    else S.last = 0
  }
  function wake() {
    if (!S.frame && S.visible && !S.destroyed) S.frame = requestAnimationFrame(step)
  }

  // ---- pointer ----
  const local = (e: PointerEvent): [number, number] => {
    const r = host.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top]
  }
  function setHover(code: string | null) {
    if (code === S.hover) return
    S.hover = code
    host.style.cursor = code ? "pointer" : ""
    opts.onHover?.(code)
    S.dirty = true
    wake()
  }
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || variant === "backdrop") return
    const [x, y] = local(e)
    S.pressed = { x, y, lon: S.lon, lat: S.lat, moved: false, t: performance.now(), lastLon: S.lon, lastLat: S.lat, type: e.pointerType }
    wake()
  }
  const onMove = (e: PointerEvent) => {
    const [x, y] = local(e)
    const P = S.pressed
    if (P) {
      const dx = x - P.x, dy = y - P.y
      if (!P.moved && Math.hypot(dx, dy) > 4) {
        P.moved = true
        S.follow = false
        host.setPointerCapture?.(e.pointerId)
        host.classList.add("is-dragging")
        setHover(null)
      }
      if (P.moved) {
        const k = 57.3 / S.R
        const now = performance.now()
        const lon = P.lon - dx * k
        const lat = Math.max(-60, Math.min(60, P.lat + dy * k))
        const dt = Math.max(0.008, (now - P.t) / 1000)
        S.vlon = S.vlon * 0.5 + ((lon - P.lastLon) / dt) * 0.5
        S.vlat = S.vlat * 0.5 + ((lat - P.lastLat) / dt) * 0.5
        P.lastLon = S.lon = lon
        P.lastLat = S.lat = lat
        P.t = now
        S.dirty = true
      }
      return
    }
    if (variant === "hero") setHover(hit(x, y, e.pointerType !== "mouse"))
  }
  const onUp = (e: PointerEvent) => {
    const P = S.pressed
    S.pressed = null
    host.classList.remove("is-dragging")
    if (!P) return
    if (P.moved) {
      S.idleUntil = performance.now() + 2600
      if (!motion) S.vlon = S.vlat = 0
      wake()
      return
    }
    if (variant !== "hero" || e.type === "pointercancel") return
    const [x, y] = local(e)
    opts.onPick?.(hit(x, y, P.type !== "mouse"), P.type)
  }
  const onLeave = () => {
    if (!S.pressed) setHover(null)
  }
  host.addEventListener("pointerdown", onDown)
  host.addEventListener("pointermove", onMove)
  host.addEventListener("pointerup", onUp)
  host.addEventListener("pointercancel", onUp)
  host.addEventListener("pointerleave", onLeave)

  const ro = new ResizeObserver(() => { resize(); wake() })
  ro.observe(host)
  // Off screen or in a hidden tab, nothing is drawn; a tab coming back does not
  // wake a globe that is scrolled out of view.
  const io = new IntersectionObserver(([entry]) => {
    S.seen = entry.isIntersecting
    S.visible = S.seen && !document.hidden
    if (S.visible) { S.dirty = true; wake() }
  })
  io.observe(host)
  const onVisibility = () => {
    S.visible = S.seen && !document.hidden
    if (S.visible) { S.dirty = true; wake() }
  }
  document.addEventListener("visibilitychange", onVisibility)
  // The turn stops or resumes on the next frame rather than easing.
  const onMotion = () => {
    motion = !motionQuery.matches
    S.spinNow = motion && !(S.pressed || S.hover || S.active) ? S.spin : 0
    S.vlon = S.vlat = 0
    if (!motion) S.ripples.length = 0
    setGroups(S.groups)
  }
  motionQuery.addEventListener("change", onMotion)
  restyle()
  resize()
  wake()

  return {
    setGroups,
    restyle() { restyle(); wake() },
    beat() { S.beatAt = performance.now(); wake() },
    setConnected(value: boolean) {
      S.connected = value
      setGroups(S.groups)
    },
    /** The group whose card is open; `follow` turns the globe to face it. */
    setActive(code: string | null, follow: boolean) {
      if (!code && S.active) S.idleUntil = performance.now() + 1200
      S.active = code
      S.follow = follow
      S.dirty = true
      wake()
    },
    face(lon: number, lat: number) {
      Object.assign(S, { lon, lat, vlon: 0, vlat: 0, dirty: true })
      wake()
    },
    destroy() {
      S.destroyed = true
      cancelAnimationFrame(S.frame)
      S.gl?.release()
      for (const kept of [S.body.layer, S.base.layer]) if (kept) kept.canvas.width = kept.canvas.height = 1
      ro.disconnect()
      io.disconnect()
      document.removeEventListener("visibilitychange", onVisibility)
      motionQuery.removeEventListener("change", onMotion)
      host.removeEventListener("pointerdown", onDown)
      host.removeEventListener("pointermove", onMove)
      host.removeEventListener("pointerup", onUp)
      host.removeEventListener("pointercancel", onUp)
      host.removeEventListener("pointerleave", onLeave)
    },
  }
}

export type GlobeEngine = ReturnType<typeof createGlobe>
