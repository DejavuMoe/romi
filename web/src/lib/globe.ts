// The fleet on a turning globe. Land is dotted from the Natural Earth mask and
// lit by where the sun is now. A node's traffic runs along arcs to and from the
// places it serves: download inbound, upload outbound, livelier the more it
// moves. The far ends are stand-ins spread over the land around the node, not
// real peers; only the node's own rates drive it.
//
// When WebGL is available, the entire globe (body, land dots, graticule, flows,
// ripples, markers, halos and cached label sprites) renders directly on a
// single WebGL canvas with single-pass analytic anti-aliasing, so the browser
// composites one GPU layer per frame with zero cross-canvas copies. Without
// WebGL (or on context loss), the companion 2D canvas takes over seamlessly at
// a lean 15 fps budget.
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
const rateLevel = (rate: number) => (rate > 0 ? clamp01((Math.log10(rate) - RATE_LOW) / (RATE_HIGH - RATE_LOW)) : 0)

// Frame budgets: calm idle spin and flows run at 20 fps (exact 3:1 cadence on
// 60 Hz / 6:1 on 120 Hz with sub-pixel dot steps); mouse drag or click-follow
// runs at full display refresh.
const HERO_FRAME_MS = 1000 / 20 - 1
const BACKDROP_FRAME_MS = 1000 / 15 - 1
const FALLBACK_FRAME_MS = 1000 / 15 - 1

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

type Colors = ReturnType<typeof globeColors>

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
const LIMB: [number, number, number][] = [[0.3, 1.01, 1], [0.14, 0.3, 0.62], [0.01, 0.14, 0.3]]
const BODY_DRIFT = 1
const BODY_FADE = 0.004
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
const ARC_STEPS = 24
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
// Everything renders in one WebGL pass onto its own visible canvas: body+rim,
// land dots, graticule, flow arcs/particles, halos/ripples/markers and cached
// label sprites from a single 2D atlas texture. Zero 2D canvas commits per
// frame while WebGL is active.
const BODY_VS = `
attribute vec2 a_corner;
uniform vec2 u_frame;
uniform vec4 u_ball;
void main() {
  float reach = u_ball.z * 1.24 + u_ball.w * 2.0;
  vec2 p = clamp(u_ball.xy + a_corner * reach, vec2(0.0), u_frame);
  gl_Position = vec4(p.x / u_frame.x * 2.0 - 1.0, 1.0 - p.y / u_frame.y * 2.0, 0.0, 1.0);
}`
const BODY_FS = `
precision highp float;
uniform vec2 u_frame;
uniform vec4 u_ball;
uniform vec3 u_sun;
uniform vec4 u_hi;
uniform vec4 u_lo;
uniform vec4 u_atmo;
uniform vec4 u_glow;
uniform vec4 u_rim;
vec4 over(vec4 dst, vec4 src) {
  vec4 s = vec4(src.rgb * src.a, src.a);
  return s + dst * (1.0 - s.a);
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, u_frame.y - gl_FragCoord.y);
  vec2 c = u_ball.xy;
  float R = u_ball.z;
  float dpr = u_ball.w;
  float d = length(p - c);
  vec4 col = vec4(0.0);
  if (d < R * 1.2 + 1.0) {
    float airT = clamp((d - R * 0.96) / (R * 0.24), 0.0, 1.0);
    float airCov = clamp(R * 1.2 + 0.5 - d, 0.0, 1.0);
    col = over(col, vec4(u_atmo.rgb, u_atmo.a * (1.0 - airT) * airCov));
  }
  if (d < R * 1.16 + 1.0) {
    vec2 l = c + vec2(u_sun.x, -u_sun.y) * (R * 0.9);
    float warmT = clamp(length(p - l) / (R * 0.9), 0.0, 1.0);
    float warmCov = clamp(R * 1.16 + 0.5 - d, 0.0, 1.0);
    col = over(col, vec4(u_glow.rgb, u_glow.a * (1.0 - warmT) * warmCov));
  }
  float ballCov = clamp(R + 0.5 - d, 0.0, 1.0);
  if (ballCov > 0.0) {
    vec2 c0 = c + vec2(u_sun.x, -u_sun.y) * (R * 0.45);
    float r0 = R * 0.05;
    float r1 = R * 1.02;
    vec2 o = p - c0;
    vec2 dv = c - c0;
    float dr = r1 - r0;
    float A = dot(dv, dv) - dr * dr;
    float B = -2.0 * (dot(o, dv) + r0 * dr);
    float C = dot(o, o) - r0 * r0;
    float disc = max(0.0, B * B - 4.0 * A * C);
    float t = clamp((-B - sqrt(disc)) / (2.0 * A), 0.0, 1.0);
    vec4 ball = mix(u_hi, u_lo, t);
    col = over(col, vec4(ball.rgb, ball.a * ballCov));
  }
  float rimDist = abs(d - (R + 0.5 * dpr));
  float rimCov = clamp(0.5 * dpr + 0.5 - rimDist, 0.0, 1.0);
  if (rimCov > 0.0) col = over(col, vec4(u_rim.rgb, u_rim.a * rimCov));
  if (col.a <= 0.0) discard;
  gl_FragColor = col;
}`

const DOT_VS = `
attribute vec3 a_pos;
attribute vec4 a_style;
attribute float a_scale;
uniform vec4 u_turn;
uniform vec4 u_view;
uniform vec2 u_frame;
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
  vec2 c = vec2(px, py) * u_view.w;
  float rd = r * u_view.w;
  v_shape = vec3(c, rd);
  gl_Position = r > 0.0 ? vec4(c.x / u_frame.x * 2.0 - 1.0, 1.0 - c.y / u_frame.y * 2.0, 0.0, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
  gl_PointSize = r > 0.0 ? ceil(2.0 * rd) + 2.0 : 0.0;
}`
const DOT_FS = `
precision highp float;
uniform vec2 u_frame;
uniform vec3 u_dot;
varying vec4 v_color;
varying vec3 v_shape;
void main() {
  vec2 p = vec2(gl_FragCoord.x - 0.5, u_frame.y - gl_FragCoord.y - 0.5);
  float cover;
  if (u_dot.z > 0.5) {
    vec2 d = max(min(p + 1.0, v_shape.xy + v_shape.z) - max(p, v_shape.xy - v_shape.z), 0.0);
    cover = d.x * d.y;
  } else {
    float r = v_shape.z;
    float d = length(p + 0.5 - v_shape.xy);
    cover = clamp(r + 0.5 - d, 0.0, 1.0) * min(1.0, r * 2.0);
  }
  if (cover <= 0.0) discard;
  float a = v_color.a * cover;
  gl_FragColor = vec4(v_color.rgb * a, a);
}`

const LINE_VS = `
attribute vec2 a_corner;
attribute vec4 a_seg;
attribute float a_radius;
attribute vec4 a_color;
uniform vec2 u_frame;
uniform float u_dpr;
varying vec4 v_seg;
varying float v_radius;
varying vec4 v_color;
void main() {
  vec4 seg = a_seg * u_dpr;
  float r = a_radius * u_dpr;
  vec2 d = seg.zw - seg.xy;
  float len = length(d);
  vec2 dir = len > 0.0 ? d / len : vec2(1.0, 0.0);
  vec2 nor = vec2(-dir.y, dir.x);
  vec2 p = (seg.xy + seg.zw) * 0.5 + dir * a_corner.x * (len * 0.5 + r + 1.0) + nor * a_corner.y * (r + 1.0);
  v_seg = seg;
  v_radius = r;
  v_color = a_color;
  gl_Position = vec4(p.x / u_frame.x * 2.0 - 1.0, 1.0 - p.y / u_frame.y * 2.0, 0.0, 1.0);
}`
const LINE_FS = `
precision highp float;
uniform vec2 u_frame;
varying vec4 v_seg;
varying float v_radius;
varying vec4 v_color;
void main() {
  vec2 c = vec2(gl_FragCoord.x, u_frame.y - gl_FragCoord.y);
  vec2 ab = v_seg.zw - v_seg.xy;
  float l = dot(ab, ab);
  float t = l > 0.0 ? clamp(dot(c - v_seg.xy, ab) / l, 0.0, 1.0) : 0.0;
  float d = length(c - v_seg.xy - ab * t);
  float cover = clamp(v_radius + 0.5 - d, 0.0, 1.0) * min(1.0, v_radius * 2.0);
  if (cover <= 0.0) discard;
  float a = v_color.a * cover;
  gl_FragColor = vec4(v_color.rgb * a, a);
}`

// Instanced discs, rings and radial halos (markers, ripples, halos).
// a_geom = (cx, cy, outerR, innerR); innerR < 0 draws a soft radial halo.
const CIRCLE_VS = `
attribute vec2 a_corner;
attribute vec4 a_geom;
attribute vec4 a_color;
uniform vec2 u_frame;
uniform float u_dpr;
varying vec4 v_geom;
varying vec4 v_color;
void main() {
  vec2 c = a_geom.xy * u_dpr;
  float outerR = a_geom.z * u_dpr;
  float innerR = a_geom.w < 0.0 ? -1.0 : a_geom.w * u_dpr;
  vec2 p = c + a_corner * (outerR + 1.5);
  v_geom = vec4(c, outerR, innerR);
  v_color = a_color;
  gl_Position = vec4(p.x / u_frame.x * 2.0 - 1.0, 1.0 - p.y / u_frame.y * 2.0, 0.0, 1.0);
}`
const CIRCLE_FS = `
precision highp float;
uniform vec2 u_frame;
varying vec4 v_geom;
varying vec4 v_color;
void main() {
  vec2 p = vec2(gl_FragCoord.x, u_frame.y - gl_FragCoord.y);
  float d = length(p - v_geom.xy);
  float outerR = v_geom.z;
  float innerR = v_geom.w;
  float cover;
  if (innerR < -0.5) {
    cover = clamp(1.0 - d / max(outerR, 0.001), 0.0, 1.0);
  } else if (innerR <= 0.0) {
    cover = clamp(outerR + 0.5 - d, 0.0, 1.0);
  } else {
    cover = clamp(outerR + 0.5 - d, 0.0, 1.0) * clamp(d - innerR + 0.5, 0.0, 1.0) * min(1.0, outerR - innerR);
  }
  if (cover <= 0.0) discard;
  float a = v_color.a * cover;
  gl_FragColor = vec4(v_color.rgb * a, a);
}`

// Instanced textured quads for cached label pills in one 2D atlas.
const SPRITE_VS = `
attribute vec2 a_corner;
attribute vec4 a_rect;
attribute vec4 a_uv;
attribute float a_alpha;
uniform vec2 u_frame;
uniform float u_dpr;
varying vec2 v_uv;
varying float v_alpha;
void main() {
  vec2 t = a_corner * 0.5 + 0.5;
  vec2 p = (a_rect.xy + t * a_rect.zw) * u_dpr;
  v_uv = mix(a_uv.xy, a_uv.zw, t);
  v_alpha = a_alpha;
  gl_Position = vec4(p.x / u_frame.x * 2.0 - 1.0, 1.0 - p.y / u_frame.y * 2.0, 0.0, 1.0);
}`
const SPRITE_FS = `
precision highp float;
uniform sampler2D u_atlas;
varying vec2 v_uv;
varying float v_alpha;
void main() {
  vec4 c = texture2D(u_atlas, v_uv);
  if (c.a <= 0.0) discard;
  gl_FragColor = c * v_alpha;
}`

const LINE = 9
const CIRCLE = 8
const SPRITE = 9

type GL = WebGLRenderingContext | WebGL2RenderingContext
type GpuView = {
  cl: number; sl: number; cp: number; sp: number
  cx: number; cy: number; R: number; dpr: number; w: number; h: number; dotR: number
}
type Gpu = NonNullable<ReturnType<typeof gpuLayer>>

function gpuLayer(canvas: HTMLCanvasElement) {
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
  let instanced: { divisor(index: number, n: number): void; draw(mode: number, first: number, count: number, n: number): void } | null = null
  function capabilities() {
    if (two) {
      const g2 = g as WebGL2RenderingContext
      instanced = { divisor: (i, n) => g2.vertexAttribDivisor(i, n), draw: (m, f, c, n) => g2.drawArraysInstanced(m, f, c, n) }
    } else {
      const ext = g.getExtension("ANGLE_instanced_arrays")
      instanced = ext && { divisor: (i, n) => ext.vertexAttribDivisorANGLE(i, n), draw: (m, f, c, n) => ext.drawArraysInstancedANGLE(m, f, c, n) }
    }
  }
  capabilities()
  if (!instanced) return null

  type Program = { p: WebGLProgram; a: Record<string, number>; u: Record<string, WebGLUniformLocation | null> }
  let bodyProg: Program | null = null, dot: Program | null = null, line: Program | null = null
  let circle: Program | null = null, sprite: Program | null = null
  let pos: WebGLBuffer | null = null, style: WebGLBuffer | null = null, corners: WebGLBuffer | null = null
  let lines: WebGLBuffer | null = null, circles: WebGLBuffer | null = null, sprites: WebGLBuffer | null = null
  let atlasTex: WebGLTexture | null = null, atlasVer = -1
  let lost = false
  let dotsAt: Dots | null = null, count = 0
  let styled: Light | null = null, styledWith: unknown = null
  let linesSize = 0, circlesSize = 0, spritesSize = 0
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
  function setup() {
    capabilities()
    bodyProg = program(BODY_VS, BODY_FS, ["a_corner"], ["u_frame", "u_ball", "u_sun", "u_hi", "u_lo", "u_atmo", "u_glow", "u_rim"])
    dot = program(DOT_VS, DOT_FS, ["a_pos", "a_style", "a_scale"], ["u_turn", "u_view", "u_frame", "u_dot", "u_back"])
    line = program(LINE_VS, LINE_FS, ["a_corner", "a_seg", "a_radius", "a_color"], ["u_frame", "u_dpr"])
    circle = program(CIRCLE_VS, CIRCLE_FS, ["a_corner", "a_geom", "a_color"], ["u_frame", "u_dpr"])
    sprite = program(SPRITE_VS, SPRITE_FS, ["a_corner", "a_rect", "a_uv", "a_alpha"], ["u_frame", "u_dpr", "u_atlas"])
    pos = g.createBuffer(); style = g.createBuffer(); corners = g.createBuffer()
    lines = g.createBuffer(); circles = g.createBuffer(); sprites = g.createBuffer()
    g.bindBuffer(g.ARRAY_BUFFER, corners)
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), g.STATIC_DRAW)
    atlasTex = g.createTexture()
    g.bindTexture(g.TEXTURE_2D, atlasTex)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE)
    g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE)
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
    dotsAt = null; styled = null; linesSize = circlesSize = spritesSize = 0; atlasVer = -1
    return !!(bodyProg && dot && line && circle && sprite)
  }
  if (!setup()) return null
  canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); lost = true; bodyProg = dot = line = circle = sprite = null })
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
  const upload = (buf: WebGLBuffer | null, curSize: number, data: Float32Array, len: number) => {
    g.bindBuffer(g.ARRAY_BUFFER, buf)
    if (curSize < len) {
      curSize = Math.max(len, curSize * 2)
      g.bufferData(g.ARRAY_BUFFER, curSize * 4, g.DYNAMIC_DRAW)
    }
    if (two) (g as WebGL2RenderingContext).bufferSubData(g.ARRAY_BUFFER, 0, data, 0, len)
    else g.bufferSubData(g.ARRAY_BUFFER, 0, data.subarray(0, len))
    return curSize
  }

  return {
    canvas,
    get ready() { return !lost && !!dot && !g.isContextLost() },
    begin(w: number, h: number) {
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
      W = w; H = h
      g.viewport(0, 0, w, h)
      g.clearColor(0, 0, 0, 0)
      g.clear(g.COLOR_BUFFER_BIT)
      g.enable(g.BLEND)
      g.blendEquation(g.FUNC_ADD)
      g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA)
    },
    body(v: GpuView, sx: number, sy: number, sz: number, hi: number[], lo: number[], atmo: number[], glow: number[], rim: number[]) {
      const P = bodyProg!
      g.useProgram(P.p)
      g.uniform2f(P.u.u_frame, W, H)
      g.uniform4f(P.u.u_ball, v.cx * v.dpr, v.cy * v.dpr, v.R * v.dpr, v.dpr)
      g.uniform3f(P.u.u_sun, sx, sy, sz)
      g.uniform4f(P.u.u_hi, hi[0] / 255, hi[1] / 255, hi[2] / 255, hi[3])
      g.uniform4f(P.u.u_lo, lo[0] / 255, lo[1] / 255, lo[2] / 255, lo[3])
      g.uniform4f(P.u.u_atmo, atmo[0] / 255, atmo[1] / 255, atmo[2] / 255, atmo[3])
      g.uniform4f(P.u.u_glow, glow[0] / 255, glow[1] / 255, glow[2] / 255, 0.26 * clamp01(0.4 + sz))
      g.uniform4f(P.u.u_rim, rim[0] / 255, rim[1] / 255, rim[2] / 255, rim[3])
      attrib(P.a.a_corner, corners, 2, 8, 0, 0)
      g.drawArrays(g.TRIANGLES, 0, 6)
      off(P)
    },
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
      g.uniform2f(P.u.u_frame, W, H)
      g.uniform3f(P.u.u_dot, v.dotR, v.h, far ? 1 : 0)
      g.uniform4f(P.u.u_back, back[0] / 255, back[1] / 255, back[2] / 255, back[3])
      attrib(P.a.a_pos, pos, 3, 12, 0, 0)
      attrib(P.a.a_style, style, 4, 20, 0, 0)
      attrib(P.a.a_scale, style, 1, 20, 16, 0)
      g.drawArrays(g.POINTS, 0, count)
      off(P)
    },
    lines(data: Float32Array, n: number, dpr: number) {
      if (!n) return
      const P = line!
      linesSize = upload(lines, linesSize, data, n * LINE)
      g.useProgram(P.p)
      g.uniform2f(P.u.u_frame, W, H)
      g.uniform1f(P.u.u_dpr, dpr)
      attrib(P.a.a_corner, corners, 2, 8, 0, 0)
      attrib(P.a.a_seg, lines, 4, LINE * 4, 0, 1)
      attrib(P.a.a_radius, lines, 1, LINE * 4, 16, 1)
      attrib(P.a.a_color, lines, 4, LINE * 4, 20, 1)
      instanced!.draw(g.TRIANGLES, 0, 6, n)
      off(P)
    },
    circles(data: Float32Array, n: number, dpr: number) {
      if (!n) return
      const P = circle!
      circlesSize = upload(circles, circlesSize, data, n * CIRCLE)
      g.useProgram(P.p)
      g.uniform2f(P.u.u_frame, W, H)
      g.uniform1f(P.u.u_dpr, dpr)
      attrib(P.a.a_corner, corners, 2, 8, 0, 0)
      attrib(P.a.a_geom, circles, 4, CIRCLE * 4, 0, 1)
      attrib(P.a.a_color, circles, 4, CIRCLE * 4, 16, 1)
      instanced!.draw(g.TRIANGLES, 0, 6, n)
      off(P)
    },
    sprites(atlas: HTMLCanvasElement, ver: number, data: Float32Array, n: number, dpr: number) {
      if (!n) return
      const P = sprite!
      g.activeTexture(g.TEXTURE0)
      g.bindTexture(g.TEXTURE_2D, atlasTex)
      if (ver !== atlasVer) {
        g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, atlas)
        atlasVer = ver
      }
      spritesSize = upload(sprites, spritesSize, data, n * SPRITE)
      g.useProgram(P.p)
      g.uniform2f(P.u.u_frame, W, H)
      g.uniform1f(P.u.u_dpr, dpr)
      g.uniform1i(P.u.u_atlas, 0)
      attrib(P.a.a_corner, corners, 2, 8, 0, 0)
      attrib(P.a.a_rect, sprites, 4, SPRITE * 4, 0, 1)
      attrib(P.a.a_uv, sprites, 4, SPRITE * 4, 16, 1)
      attrib(P.a.a_alpha, sprites, 1, SPRITE * 4, 32, 1)
      instanced!.draw(g.TRIANGLES, 0, 6, n)
      off(P)
    },
    release() {
      g.getExtension("WEBGL_lose_context")?.loseContext()
      canvas.width = canvas.height = 1
    },
  }
}

class Strokes {
  data = new Float32Array(LINE * 256)
  n = 0
  r = 0
  alpha = 0
  clear() { this.n = 0 }
  add(a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number, rgba: number[]) {
    if ((this.n + 1) * LINE > this.data.length) {
      const more = new Float32Array(this.data.length * 2)
      more.set(this.data)
      this.data = more
    }
    const d = this.data, o = this.n++ * LINE
    d[o] = a[i]; d[o + 1] = a[i + 1]; d[o + 2] = b[j]; d[o + 3] = b[j + 1]
    d[o + 4] = this.r
    d[o + 5] = rgba[0] / 255; d[o + 6] = rgba[1] / 255; d[o + 7] = rgba[2] / 255; d[o + 8] = rgba[3] * this.alpha
  }
}

class Circles {
  data = new Float32Array(CIRCLE * 64)
  n = 0
  clear() { this.n = 0 }
  add(cx: number, cy: number, outerR: number, innerR: number, rgba: number[], alpha: number) {
    if (alpha <= 0) return
    if ((this.n + 1) * CIRCLE > this.data.length) {
      const more = new Float32Array(this.data.length * 2)
      more.set(this.data)
      this.data = more
    }
    const d = this.data, o = this.n++ * CIRCLE
    d[o] = cx; d[o + 1] = cy; d[o + 2] = outerR; d[o + 3] = innerR
    d[o + 4] = rgba[0] / 255; d[o + 5] = rgba[1] / 255; d[o + 6] = rgba[2] / 255; d[o + 7] = rgba[3] * alpha
  }
}

class Sprites {
  data = new Float32Array(SPRITE * 32)
  n = 0
  clear() { this.n = 0 }
  add(x: number, y: number, w: number, h: number, u0: number, v0: number, u1: number, v1: number, alpha: number) {
    if ((this.n + 1) * SPRITE > this.data.length) {
      const more = new Float32Array(this.data.length * 2)
      more.set(this.data)
      this.data = more
    }
    const d = this.data, o = this.n++ * SPRITE
    d[o] = x; d[o + 1] = y; d[o + 2] = w; d[o + 3] = h
    d[o + 4] = u0; d[o + 5] = v0; d[o + 6] = u1; d[o + 7] = v1
    d[o + 8] = alpha
  }
}

// ---- engine -----------------------------------------------------------------
export type Variant = "hero" | "backdrop"
export type Anchor = { x: number; y: number; w: number; h: number } | null
export type GlobeStats = { draws: number; frames: number; backend: "webgl" | "2d" }
export type GlobeOptions = {
  variant: Variant
  glCanvas?: HTMLCanvasElement
  lon?: number
  lat?: number
  spin?: number
  onPick?: (code: string | null, pointer: string) => void
  onAnchor?: (at: Anchor) => void
}
type Pressed = { x: number; y: number; lon: number; lat: number; moved: boolean; t: number; lastLon: number; lastLat: number; type: string }
type Ripple = { v: Vec; dir: "rx" | "tx"; level: number; born: number }
type LabelSlot = { x: number; y: number; w: number; h: number }

/**
 * One animation loop. When WebGL is ready, everything renders onto the single
 * WebGL canvas (hiding the 2D canvas so only one GPU layer is composited).
 * Hover highlights markers and pauses auto-spin on desktop without moving the
 * globe or opening a card; clicking a marker or region row selects it.
 */
export function createGlobe(canvas: HTMLCanvasElement, host: HTMLElement, opts: GlobeOptions) {
  const ctx = canvas.getContext("2d")!
  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)")
  let motion = !motionQuery.matches
  const variant = opts.variant
  const S = {
    w: 0, h: 0, dpr: 1, R: 0, cx: 0, cy: 0, dotR: 1,
    lon: opts.lon ?? 0, lat: opts.lat ?? 18, vlon: 0, vlat: 0,
    spin: opts.spin || 0, spinNow: 0, idleUntil: 0,
    groups: [] as Group[], flows: new Map<string, Flow>(), ripples: [] as Ripple[], sides: new Map<string, string>(),
    hover: null as string | null, pointerInside: false,
    active: null as string | null, follow: false, pressed: null as Pressed | null,
    connected: true, colors: null as Colors | null, styles: [] as ReturnType<typeof bucketStyle>[],
    dots: null as Dots | null, light: null as Light | null, lightAt: 0,
    fallbackDots: null as Dots | null, fallbackLight: null as Light | null,
    px: null as Float32Array | null, py: null as Float32Array | null, pz: null as Float32Array | null, band: null as Int8Array | null,
    visible: true, seen: true, frame: 0, last: 0, drawn: 0, dirty: true, destroyed: false,
    draws: 0, frames: 0,
    version: 0,
    hi: [0, 0, 0, 1] as number[], lo: [0, 0, 0, 1] as number[], rim: [0, 0, 0, 1] as number[],
    atmo: [0, 0, 0, 0] as number[], glow: [0, 0, 0, 1] as number[],
    back: [0, 0, 0, 0] as number[], down: [0, 0, 0, 1] as number[], up: [0, 0, 0, 1] as number[], gridRgba: [0, 0, 0, 0] as number[],
    statusRgba: { ok: [0, 0, 0, 1], warn: [0, 0, 0, 1], bad: [0, 0, 0, 1], line: [0, 0, 0, 1] } as Record<"ok" | "warn" | "bad" | "line", number[]>,
    surfaceRgba: [255, 255, 255, 1] as number[], textRgba: [0, 0, 0, 1] as number[],
    gl: undefined as Gpu | null | undefined, glOwned: false,
    grid: new Strokes(), gridLon: NaN, gridLat: NaN, gridVersion: -1,
    flowLines: new Strokes(),
    circleBuf: new Circles(),
    spriteBuf: new Sprites(),
    // Shared label atlas (used by both WebGL textured quads and 2D fallback drawImage).
    atlas: null as { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; w: number; h: number; x: number; y: number; rowH: number; ver: number } | null,
    labels: new Map<string, LabelSlot>(),
    names: new Map<string, string>(),
    // 2D fallback caches (allocated lazily only if 2D fallback runs).
    halos2d: new Map<string, HTMLCanvasElement>(),
    body2d: { layer: null as { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null, version: -1, sx: 0, sy: 0, sz: 0, x: 0, y: 0 },
  }
  const buf: Vec = [0, 0, 0]

  function cssColor(value: string) {
    ctx.fillStyle = "#000"
    ctx.fillStyle = value
    const text = String(ctx.fillStyle)
    if (text[0] === "#") return [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16)).concat(1)
    const [r = 0, g = 0, b = 0, a = 1] = (text.match(/[\d.]+/g) || []).map(Number)
    return [r, g, b, a]
  }
  function rgbTuple(text: string, alpha = 1) {
    const [r = 0, g = 0, b = 0] = text.split(",").map(Number)
    return [r, g, b, alpha]
  }

  function resetAtlas() {
    S.labels.clear()
    if (S.atlas) {
      S.atlas.ctx.setTransform(1, 0, 0, 1, 0, 0)
      S.atlas.ctx.clearRect(0, 0, S.atlas.canvas.width, S.atlas.canvas.height)
      S.atlas.x = 1; S.atlas.y = 1; S.atlas.rowH = 0; S.atlas.ver++
    }
  }

  function ensureAtlas() {
    const cssW = 512, cssH = 256
    const pw = Math.ceil(cssW * S.dpr), ph = Math.ceil(cssH * S.dpr)
    if (!S.atlas) {
      const el = document.createElement("canvas")
      el.width = pw; el.height = ph
      S.atlas = { canvas: el, ctx: el.getContext("2d")!, w: cssW, h: cssH, x: 1, y: 1, rowH: 0, ver: 1 }
    } else if (S.atlas.canvas.width !== pw || S.atlas.canvas.height !== ph) {
      S.atlas.canvas.width = pw; S.atlas.canvas.height = ph
      S.atlas.x = 1; S.atlas.y = 1; S.atlas.rowH = 0; S.atlas.ver++
      S.labels.clear()
    }
    return S.atlas
  }

  function ensureHalos2d(c: Colors) {
    if (S.halos2d.size) return
    const size = 64, half = size / 2
    for (const key of ["ok", "warn", "bad", "line"] as const) {
      const el = document.createElement("canvas")
      el.width = el.height = size
      const g = el.getContext("2d")!
      const grad = g.createRadialGradient(half, half, 0, half, half, half)
      grad.addColorStop(0, c[key])
      grad.addColorStop(1, "transparent")
      g.fillStyle = grad
      g.beginPath(); g.arc(half, half, half, 0, TAU); g.fill()
      S.halos2d.set(key, el)
    }
  }

  function restyle() {
    const c = globeColors(host)
    S.colors = c
    S.styles = Array.from({ length: 72 }, (_, k) => bucketStyle(k, c))
    S.hi = cssColor(c.hi)
    S.lo = cssColor(c.lo)
    S.rim = cssColor(c.rim)
    S.atmo = rgbTuple(c.atmo, c.atmoA)
    S.glow = rgbTuple(c.glow, 1)
    S.back = cssColor(c.back)
    S.down = cssColor(c.down)
    S.up = cssColor(c.up)
    S.gridRgba = cssColor(c.grid)
    S.statusRgba = { ok: cssColor(c.ok), warn: cssColor(c.warn), bad: cssColor(c.bad), line: cssColor(c.line) }
    S.surfaceRgba = cssColor(c.surface)
    S.textRgba = cssColor(c.text)
    S.halos2d.clear()
    resetAtlas()
    S.version++
    S.dirty = true
  }

  function relight(now: number) {
    if (!S.dots) return
    const sun = subsolar(new Date())
    S.light = lightDots(S.dots, sun)
    if (S.fallbackDots) S.fallbackLight = lightDots(S.fallbackDots, sun)
    S.lightAt = now
    S.version++
    S.dirty = true
  }

  function resize() {
    const r = host.getBoundingClientRect()
    S.w = Math.round(r.width)
    S.h = Math.round(r.height)
    if (!S.w || !S.h) return
    const nextDpr = variant === "backdrop" ? 1 : Math.min(1.5, devicePixelRatio || 1)
    if (nextDpr !== S.dpr) resetAtlas()
    S.dpr = nextDpr
    const pw = Math.round(S.w * S.dpr), ph = Math.round(S.h * S.dpr)
    canvas.width = pw
    canvas.height = ph
    canvas.style.width = `${S.w}px`
    canvas.style.height = `${S.h}px`
    const glCanvas = opts.glCanvas || (S.gl ? S.gl.canvas : null)
    if (glCanvas) {
      glCanvas.width = pw
      glCanvas.height = ph
      if (glCanvas.style) {
        glCanvas.style.width = `${S.w}px`
        glCanvas.style.height = `${S.h}px`
      }
    }
    if (variant === "backdrop") {
      S.R = Math.max(S.w, S.h) * 0.72
      S.cx = S.w * 0.5
      S.cy = S.h + S.R * 0.42
    } else {
      S.R = Math.min(S.w, S.h) / 2 / 1.2
      S.cx = S.w / 2
      S.cy = S.h / 2
    }
    const spacing = variant === "backdrop" ? 16 : 5.4
    const wanted = (4 * Math.PI * S.R * S.R) / (spacing * spacing)
    const count = Math.round(Math.max(6000, Math.min(variant === "backdrop" ? 48000 : 22000, wanted)) / 1000) * 1000
    if (!S.dots || S.dots.total !== count) {
      S.dots = landDots(count, variant === "backdrop" ? 0.42 : 0)
      S.fallbackDots = null
      S.fallbackLight = null
      relight(performance.now())
    }
    S.dotR = Math.max(0.9, S.R * Math.sqrt((4 * Math.PI) / count) * (variant === "backdrop" ? 0.18 : 0.24))
    S.version++
    S.dirty = true
  }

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
    let best: string | null = null, dist = coarse ? 28 : 16
    for (const g of S.groups) {
      const p = spot(g)
      if (p[2] < 0.08) continue
      const d = Math.hypot(S.cx + S.R * p[0] - x, S.cy - S.R * p[1] - y)
      if (d < dist) { dist = d; best = g.code }
    }
    return best
  }

  function gpuNow() {
    if (S.gl === undefined) {
      let target = opts.glCanvas
      if (!target) {
        target = document.createElement("canvas")
        S.glOwned = true
        if (target.style) {
          target.style.position = "absolute"
          target.style.inset = "0"
          target.style.width = `${S.w}px`
          target.style.height = `${S.h}px`
        }
        if ("insertBefore" in host && canvas.parentNode === host) host.insertBefore(target, canvas)
      }
      S.gl = gpuLayer(target)
      if (!S.gl && S.glOwned) {
        target.remove?.()
        S.glOwned = false
      }
    }
    return S.gl && S.gl.ready ? S.gl : null
  }

  // ---- graticule ----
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

  // ---- flows ----
  const pt = [0, 0, 0], prev = [0, 0, 0]
  const route = new Float64Array((ARC_STEPS + 1) * 3), spot2 = new Float64Array(2)
  const along = (pts: Float32Array, u: number, out: number[]) => {
    const f = Math.max(0, Math.min(ARC_STEPS, u * ARC_STEPS))
    const i = Math.min(ARC_STEPS - 1, Math.floor(f)), t = f - i
    const a = i * 3, b = a + 3
    const p = rot(pts[a] + (pts[b] - pts[a]) * t, pts[a + 1] + (pts[b + 1] - pts[a + 1]) * t, pts[a + 2] + (pts[b + 2] - pts[a + 2]) * t)
    out[0] = S.cx + S.R * p[0]; out[1] = S.cy - S.R * p[1]; out[2] = seen(p) ? 1 : 0
    return out
  }

  function drawFlows(c: Colors, now: number, dt: number, gpu: Strokes | null) {
    const { cx, cy, R } = S
    if (!gpu) ctx.lineCap = "round"
    for (const g of S.groups) {
      const f = S.flows.get(g.code)
      if (!f) continue
      const emphasis = S.active && S.active !== g.code ? 0.3 : 1
      for (const dir of DIRS) {
        const side = f[dir]
        const color = dir === "rx" ? c.down : c.up
        const rgba = dir === "rx" ? S.down : S.up
        side.level += (side.target - side.level) * Math.min(1, dt * 1.8)
        if (side.target === 0 && side.level < 0.005) side.level = 0
        const L = side.level
        const on = L > 0.015 ? 1 + Math.round(L * (side.arcs.length - 1)) : 0
        const speed = 0.16 + 0.9 * L
        const particles = gpu ? 1 + Math.round(L * 3) : 1
        const tail = 0.08 + 0.16 * L
        const head = 1.3 + 2.2 * L
        const tailSteps = gpu ? 5 : 4
        for (let index = 0; index < side.arcs.length; index++) {
          const arc = side.arcs[index]
          const goal = index < on ? 1 : 0
          arc.alpha += (goal - arc.alpha) * Math.min(1, dt * 1.4)
          if (goal === 0 && arc.alpha < 0.008) arc.alpha = 0
          if (arc.alpha < 0.01) continue
          const a = arc.alpha * emphasis
          // Connecting route polyline (both WebGL and 2D fallback keep the faint arc aesthetic).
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
              gpu.add(route, o, route, o + 3, rgba)
            }
          } else {
            ctx.strokeStyle = color
            ctx.globalAlpha = a * (0.12 + 0.22 * L)
            ctx.lineWidth = 0.8 + 1.1 * L
            ctx.beginPath()
            let open = false
            for (let i = 0; i <= ARC_STEPS; i += 2) {
              const p = rot(arc.pts[i * 3], arc.pts[i * 3 + 1], arc.pts[i * 3 + 2])
              if (!seen(p)) { open = false; continue }
              const x = cx + R * p[0], y = cy - R * p[1]
              if (open) ctx.lineTo(x, y)
              else ctx.moveTo(x, y)
              open = true
            }
            ctx.stroke()
          }
          const end = rot(arc.peer[0], arc.peer[1], arc.peer[2])
          if (end[2] > 0.05) {
            const ex = cx + R * end[0], ey = cy - R * end[1], er = 1.2 + 0.6 * L
            const alpha = a * 0.4 * smoothstep(0.05, 0.3, end[2])
            if (gpu) {
              spot2[0] = ex; spot2[1] = ey
              gpu.r = er; gpu.alpha = alpha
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
            const u = dir === "rx" ? 1 - at : at
            const from = dir === "rx" ? u + tail : u - tail
            along(arc.pts, from, prev)
            for (let s = 1; s <= tailSteps; s++) {
              along(arc.pts, from + ((u - from) * s) / tailSteps, pt)
              if (pt[2] && prev[2]) {
                const q = s / tailSteps
                const alpha = a * q * q * 0.95, width = head * (0.35 + 0.75 * q)
                if (gpu) {
                  gpu.r = width / 2
                  gpu.alpha = alpha
                  gpu.add(prev, 0, pt, 0, rgba)
                } else {
                  ctx.strokeStyle = color
                  ctx.globalAlpha = alpha
                  ctx.lineWidth = width
                  ctx.beginPath(); ctx.moveTo(prev[0], prev[1]); ctx.lineTo(pt[0], pt[1]); ctx.stroke()
                }
              }
              prev[0] = pt[0]; prev[1] = pt[1]; prev[2] = pt[2]
            }
            if (!pt[2]) continue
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
    if (!gpu) ctx.globalAlpha = 1
  }

  // ---- ripples, markers & shared label atlas ----
  function arrive(v: Vec, dir: "rx" | "tx", level: number, now: number) {
    if (S.ripples.length > 48) S.ripples.shift()
    S.ripples.push({ v, dir, level, born: now })
  }

  const nameOf = (code: string) => {
    const key = `${intl()}/${code}`
    if (!S.names.has(key)) S.names.set(key, countryName(code))
    return S.names.get(key)!
  }
  const spot = (g: Group) => {
    const v = placeOf(g)
    return rot(v[0], v[1], v[2])
  }

  function labelSlot(g: Group, active: boolean, c: Colors): LabelSlot {
    const key = `${g.code}|${active ? 1 : 0}|${g.nodes.length}|${g.status}|${intl()}`
    const cached = S.labels.get(key)
    if (cached) return cached
    const A = ensureAtlas()
    const lg = A.ctx
    lg.setTransform(S.dpr, 0, 0, S.dpr, 0, 0)
    lg.font = `500 12px ${c.font}`
    const name = nameOf(g.code)
    const count = g.nodes.length > 1 ? String(g.nodes.length) : ""
    const nw = lg.measureText(name).width
    const cw = count ? lg.measureText(count).width : 0
    const w = Math.ceil(16 + nw + (count ? cw + 14 : 0))
    const h = 22
    const pad = 2
    if (A.x + w + pad * 2 > A.w) {
      A.x = 1
      A.y += A.rowH + pad * 2
      A.rowH = 0
    }
    if (A.y + h + pad * 2 > A.h) {
      resetAtlas()
    }
    const sx = A.x, sy = A.y
    A.x += w + pad * 2
    if (h > A.rowH) A.rowH = h
    lg.setTransform(S.dpr, 0, 0, S.dpr, (sx + 1) * S.dpr, (sy + 1) * S.dpr)
    lg.font = `500 12px ${c.font}`
    lg.textBaseline = "middle"
    lg.fillStyle = c.surface
    lg.strokeStyle = c.line
    lg.lineWidth = 1
    lg.beginPath(); lg.roundRect(0, 0, w, h, h / 2); lg.fill(); lg.stroke()
    lg.fillStyle = active ? c.text : c.text2
    lg.fillText(name, 8, h / 2 + 0.5)
    if (count) {
      const bx = 8 + nw + 6
      lg.fillStyle = c[STATUS_COLOR[g.status]] || c.ok
      lg.beginPath(); lg.roundRect(bx, 4, cw + 8, h - 8, (h - 8) / 2); lg.fill()
      lg.fillStyle = c.surface
      lg.fillText(count, bx + 4, h / 2 + 0.5)
    }
    A.ver++
    const slot: LabelSlot = { x: sx, y: sy, w: w + 2, h: h + 2 }
    S.labels.set(key, slot)
    return slot
  }

  function collectOverlay(c: Colors, now: number, circles: Circles | null, sprites: Sprites | null) {
    // 1. Ripples
    let kept = 0
    for (const r of S.ripples) if (now - r.born < 900) S.ripples[kept++] = r
    S.ripples.length = kept
    for (const r of S.ripples) {
      const p = rot(r.v[0], r.v[1], r.v[2])
      if (p[2] < 0.05) continue
      const q = (now - r.born) / 900
      const home = r.dir === "rx"
      const x = S.cx + S.R * p[0], y = S.cy - S.R * p[1]
      const rad = 2 + q * (home ? 6 + 12 * r.level : 5)
      const lw = home ? 1 + r.level : 1
      const alpha = (1 - q) * (home ? 0.3 + 0.45 * r.level : 0.25) * smoothstep(0.05, 0.3, p[2])
      if (circles) {
        circles.add(x, y, rad + lw / 2, Math.max(0.1, rad - lw / 2), home ? S.down : S.up, alpha)
      } else {
        ctx.strokeStyle = home ? c.down : c.up
        ctx.globalAlpha = alpha
        ctx.lineWidth = lw
        ctx.beginPath(); ctx.arc(x, y, rad, 0, TAU); ctx.stroke()
      }
    }

    // 2. Markers & halos
    if (!circles) ensureHalos2d(c)
    type Box = { x: number; y: number; w: number; h: number }
    const placed: Box[] = []
    const spots: { g: Group; x: number; y: number; z: number; active: boolean }[] = []
    for (const g of S.groups) {
      const p = spot(g)
      if (p[2] < 0.02) continue
      const x = S.cx + S.R * p[0], y = S.cy - S.R * p[1], z = p[2]
      const fade = smoothstep(0.02, 0.2, z) * (S.connected ? 1 : 0.6)
      const active = g.code === S.active
      const hovered = g.code === S.hover && !active
      const colorKey = STATUS_COLOR[g.status]
      const color = c[colorKey] || c.ok
      const rgba = S.statusRgba[colorKey] || S.statusRgba.ok
      const f = S.flows.get(g.code)
      const L = f ? Math.max(f.rx.level, f.tx.level) : 0
      const size = 4.5 * (0.7 + 0.3 * z) * (active ? 1.25 : hovered ? 1.15 : 1)
      const reach = size * (3 + 3 * L)
      const blink = g.status === "reconnecting" && motion ? 0.55 + 0.45 * Math.cos(now / 220) : 1
      if (circles) {
        circles.add(x, y, reach, -1, rgba, fade * (0.26 + 0.2 * L))
        if (g.hot) circles.add(x, y, size + 4.75, size + 3.25, S.statusRgba.bad, fade)
        if (hovered) circles.add(x, y, size + 6.625, size + 5.375, S.textRgba, fade * 0.38)
        if (active) circles.add(x, y, size + 8.75, size + 7.25, S.textRgba, fade * 0.55)
        const lw = g.status === "offline" ? 2.5 : 2
        const fillRgba = g.status === "offline" ? S.surfaceRgba : rgba
        const strokeRgba = g.status === "offline" ? rgba : S.surfaceRgba
        circles.add(x, y, size + lw / 2, 0, strokeRgba, fade * blink)
        circles.add(x, y, Math.max(0.5, size - lw / 2), 0, fillRgba, fade * blink)
      } else {
        const halo = S.halos2d.get(colorKey)
        if (halo) {
          ctx.globalAlpha = fade * (0.26 + 0.2 * L)
          ctx.drawImage(halo, x - reach, y - reach, reach * 2, reach * 2)
        }
        ctx.globalAlpha = fade
        if (g.hot) {
          ctx.strokeStyle = c.bad; ctx.lineWidth = 1.5
          ctx.beginPath(); ctx.arc(x, y, size + 4, 0, TAU); ctx.stroke()
        }
        if (hovered) {
          ctx.strokeStyle = c.text; ctx.globalAlpha = fade * 0.38; ctx.lineWidth = 1.25
          ctx.beginPath(); ctx.arc(x, y, size + 6, 0, TAU); ctx.stroke()
        }
        if (active) {
          ctx.strokeStyle = c.text; ctx.globalAlpha = fade * 0.55; ctx.lineWidth = 1.5
          ctx.beginPath(); ctx.arc(x, y, size + 8, 0, TAU); ctx.stroke()
        }
        ctx.globalAlpha = fade * blink
        ctx.fillStyle = g.status === "offline" ? c.surface : color
        ctx.strokeStyle = g.status === "offline" ? color : c.surface
        ctx.lineWidth = g.status === "offline" ? 2.5 : 2
        ctx.beginPath(); ctx.arc(x, y, size, 0, TAU); ctx.fill(); ctx.stroke()
      }
      spots.push({ g, x, y, z, active })
      placed.push({ x: x - 10, y: y - 10, w: 20, h: 20 })
    }

    // 3. Labels from cached atlas
    const all = variant === "hero" && S.R >= 150
    if (!all && !S.active) {
      if (!circles) ctx.globalAlpha = 1
      return
    }
    const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
    for (const { g, x, y, z, active } of spots.sort((a, b) => Number(b.active) - Number(a.active))) {
      if (!active && (!all || z < 0.18)) continue
      const slot = labelSlot(g, active, c)
      const w = slot.w - 2, h = slot.h - 2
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
      const alpha = active ? 1 : smoothstep(0.18, 0.4, z)
      const A = S.atlas!
      if (sprites) {
        sprites.add(
          b.x - 1, b.y - 1, slot.w, slot.h,
          slot.x / A.w, slot.y / A.h, (slot.x + slot.w) / A.w, (slot.y + slot.h) / A.h,
          alpha,
        )
      } else {
        ctx.globalAlpha = alpha
        ctx.drawImage(
          A.canvas,
          slot.x * S.dpr, slot.y * S.dpr, slot.w * S.dpr, slot.h * S.dpr,
          b.x - 1, b.y - 1, slot.w, slot.h,
        )
      }
    }
    if (!circles) ctx.globalAlpha = 1
  }

  // ---- WebGL single-canvas draw ----
  function drawGpu(gpu: Gpu, c: Colors, now: number, dt: number) {
    const pw = Math.round(S.w * S.dpr), ph = Math.round(S.h * S.dpr)
    if (gpu.canvas.style && gpu.canvas.style.display === "none") gpu.canvas.style.display = ""
    if (canvas.style && canvas.style.display !== "none") canvas.style.display = "none"
    let sx = 0.4, sy = 0.4, sz = 0.8
    if (S.light) {
      const p = rot(S.light.sun[0], S.light.sun[1], S.light.sun[2])
      sx = p[0]; sy = p[1]; sz = p[2]
    }
    const view: GpuView = { cl, sl, cp, sp, cx: S.cx, cy: S.cy, R: S.R, dpr: S.dpr, w: S.w, h: S.h, dotR: S.dotR }
    gpu.begin(pw, ph)
    gpu.body(view, sx, sy, sz, S.hi, S.lo, S.atmo, S.glow, S.rim)
    const { dots, light } = S
    if (dots && light) {
      if (variant !== "backdrop") gpu.dots(true, dots, light, S.styles, S.back, view)
      if (S.gridVersion !== S.version || Math.abs(S.lon - S.gridLon) > STILL || Math.abs(S.lat - S.gridLat) > STILL) {
        const grid = S.grid
        grid.clear()
        grid.r = 0.5
        grid.alpha = 1
        for (let i = 0, n = graticule(); i < n; i++) if (gridPoints[i * 3 + 2]) grid.add(gridPoints, (i - 1) * 3, gridPoints, i * 3, S.gridRgba)
        S.gridLon = S.lon; S.gridLat = S.lat; S.gridVersion = S.version
      }
      gpu.lines(S.grid.data, S.grid.n, S.dpr)
      gpu.dots(false, dots, light, S.styles, S.back, view)
    }
    if (variant !== "backdrop") {
      const flows = S.flowLines
      flows.clear()
      drawFlows(c, now, dt, flows)
      gpu.lines(flows.data, flows.n, S.dpr)
      const circles = S.circleBuf, sprites = S.spriteBuf
      circles.clear(); sprites.clear()
      collectOverlay(c, now, circles, sprites)
      gpu.circles(circles.data, circles.n, S.dpr)
      if (sprites.n && S.atlas) gpu.sprites(S.atlas.canvas, S.atlas.ver, sprites.data, sprites.n, S.dpr)
    }
  }

  // ---- 2D fallback draw ----
  function fallbackWorld(): { dots: Dots; light: Light } | null {
    if (!S.dots || !S.light) return null
    if (!S.fallbackDots) {
      const half = Math.max(3000, Math.round(S.dots.total / 2 / 1000) * 1000)
      S.fallbackDots = landDots(half, variant === "backdrop" ? 0.42 : 0)
      S.fallbackLight = lightDots(S.fallbackDots, subsolar(new Date()))
    }
    return { dots: S.fallbackDots, light: S.fallbackLight! }
  }

  function paintBody2d(g: CanvasRenderingContext2D, c: Colors, sx: number, sy: number, sz: number) {
    const { cx, cy, R } = S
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
    const ball = g.createRadialGradient(cx + sx * R * 0.45, cy - sy * R * 0.45, R * 0.05, cx, cy, R * 1.02)
    ball.addColorStop(0, c.hi)
    ball.addColorStop(1, c.lo)
    g.fillStyle = ball
    g.beginPath(); g.arc(cx, cy, R, 0, TAU); g.fill()
  }

  function drawBody2d(c: Colors) {
    let sx = 0.4, sy = 0.4, sz = 0.8
    if (S.light) {
      const p = rot(S.light.sun[0], S.light.sun[1], S.light.sun[2])
      sx = p[0]; sy = p[1]; sz = p[2]
    }
    const B = S.body2d
    if (!B.layer || B.version !== S.version || Math.abs(sx - B.sx) * S.R > BODY_DRIFT || Math.abs(sy - B.sy) * S.R > BODY_DRIFT || Math.abs(sz - B.sz) > BODY_FADE) {
      const { cx, cy, R, dpr } = S
      const x0 = Math.max(0, Math.floor((cx - R * 1.2) * dpr) - 1), y0 = Math.max(0, Math.floor((cy - R * 1.2) * dpr) - 1)
      const x1 = Math.min(canvas.width, Math.ceil((cx + R * 1.2) * dpr) + 1), y1 = Math.min(canvas.height, Math.ceil((cy + R * 1.2) * dpr) + 1)
      if (!B.layer) {
        const el = document.createElement("canvas")
        B.layer = { canvas: el, ctx: el.getContext("2d")! }
      }
      const L = B.layer
      const lw = Math.max(1, x1 - x0), lh = Math.max(1, y1 - y0)
      if (L.canvas.width !== lw || L.canvas.height !== lh) { L.canvas.width = lw; L.canvas.height = lh }
      L.ctx.setTransform(1, 0, 0, 1, 0, 0)
      L.ctx.clearRect(0, 0, lw, lh)
      L.ctx.setTransform(dpr, 0, 0, dpr, -x0, -y0)
      paintBody2d(L.ctx, c, sx, sy, sz)
      Object.assign(B, { version: S.version, sx, sy, sz, x: x0, y: y0 })
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.drawImage(B.layer!.canvas, B.x, B.y)
    ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0)
  }

  function drawLand2d(c: Colors) {
    const world = fallbackWorld()
    if (!world) return
    const { dots, light } = world
    const { cx, cy, R, h } = S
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
    ctx.strokeStyle = c.grid
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let i = 0, gn = graticule(); i < gn; i++) {
      if (gridPoints[i * 3 + 2]) ctx.lineTo(gridPoints[i * 3], gridPoints[i * 3 + 1])
      else ctx.moveTo(gridPoints[i * 3], gridPoints[i * 3 + 1])
    }
    ctx.stroke()
    const dotScale = S.dotR * 1.25
    for (let b = 0; b < LIMB.length; b++) {
      ctx.globalAlpha = LIMB[b][2]
      for (const run of light.runs) {
        const style = S.styles[run.key]
        let open = false
        for (let k = run.start; k < run.end; k++) {
          const i = light.order[k]
          if (band[i] !== b) continue
          if (!open) { ctx.fillStyle = style.fill; ctx.beginPath(); open = true }
          const r = dotScale * style.scale * (0.35 + 0.65 * pz[i])
          ctx.moveTo(px[i] + r, py[i])
          ctx.arc(px[i], py[i], r, 0, TAU)
        }
        if (open) ctx.fill()
      }
    }
    ctx.globalAlpha = 1
  }

  function render(now: number, dt: number) {
    const c = S.colors!
    turn()
    const gpu = gpuNow()
    if (gpu) {
      drawGpu(gpu, c, now, dt)
    } else {
      if (S.gl?.canvas.style) S.gl.canvas.style.display = "none"
      if (canvas.style && canvas.style.display === "none") canvas.style.display = ""
      ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0)
      ctx.clearRect(0, 0, S.w, S.h)
      drawBody2d(c)
      drawLand2d(c)
      if (variant !== "backdrop") {
        drawFlows(c, now, dt, null)
        collectOverlay(c, now, null, null)
      }
      ctx.strokeStyle = c.rim
      ctx.lineWidth = 1
      ctx.beginPath(); ctx.arc(S.cx, S.cy, S.R + 0.5, 0, TAU); ctx.stroke()
    }
    S.draws++
    if (opts.onAnchor) {
      const g = S.active && S.groups.find((x) => x.code === S.active)
      const p = g ? spot(g) : null
      opts.onAnchor(p && p[2] > 0.02 ? { x: S.cx + S.R * p[0], y: S.cy - S.R * p[1], w: S.w, h: S.h } : null)
    }
  }

  function hasActiveFlows() {
    for (const f of S.flows.values()) {
      for (const dir of DIRS) {
        const side = f[dir]
        if (side.level > 0.015 || side.target > 0.015) return true
        for (const arc of side.arcs) if (arc.alpha > 0.01) return true
      }
    }
    return false
  }

  function step(now: number) {
    S.frame = 0
    if (S.destroyed) return
    S.frames++
    const dt = Math.min(0.05, (now - (S.last || now)) / 1000)
    S.last = now
    if (now - S.lightAt > 60000) relight(now)

    const hold = !!(S.pressed || S.pointerInside || S.active || now < S.idleUntil)
    const targetSpin = hold || !motion ? 0 : S.spin
    S.spinNow += (targetSpin - S.spinNow) * Math.min(1, dt * 2.5)
    if (targetSpin === 0 && Math.abs(S.spinNow) < 0.02) S.spinNow = 0

    let following = false
    const g = S.follow && S.active ? S.groups.find((x) => x.code === S.active) : undefined
    if (g) {
      const dl = ((((g.lon - S.lon) % 360) + 540) % 360) - 180
      const tl = Math.max(-40, Math.min(40, g.lat * 0.85))
      if (!motion || (Math.abs(dl) < 0.05 && Math.abs(tl - S.lat) < 0.05)) {
        S.lon = g.lon
        S.lat = tl
        S.follow = false
        S.dirty = true
      } else {
        const k = Math.min(1, dt * 4)
        S.lon += dl * k
        S.lat += (tl - S.lat) * k
        following = true
      }
      S.vlon = S.vlat = 0
    } else if (!S.pressed) {
      S.lon += (S.spinNow + S.vlon) * dt
      S.lat = Math.max(-60, Math.min(60, S.lat + S.vlat * dt))
      const decay = Math.exp(-dt * 2.6)
      S.vlon *= decay
      S.vlat *= decay
      if (Math.abs(S.vlon) < 0.05) S.vlon = 0
      if (Math.abs(S.vlat) < 0.05) S.vlat = 0
    }
    S.lon = ((((S.lon + 180) % 360) + 360) % 360) - 180

    const gpu = gpuNow()
    const blinkActive = motion && S.groups.some((x) => x.status === "reconnecting")
    const spinning = Math.abs(S.spinNow) > 0.01 || (targetSpin !== 0 && motion)
    const inert = Math.abs(S.vlon) > 0.05 || Math.abs(S.vlat) > 0.05
    const flowing = motion && variant !== "backdrop" && hasActiveFlows()
    const moving = spinning || inert || following || flowing || blinkActive || S.ripples.length > 0

    const interactive = !!(S.pressed?.moved || following)
    const minInterval = !gpu ? FALLBACK_FRAME_MS : variant === "backdrop" ? BACKDROP_FRAME_MS : interactive ? 0 : HERO_FRAME_MS
    const due = S.dirty || interactive || now - S.drawn >= minInterval

    if ((S.dirty || moving || S.pressed) && due && S.w && S.colors) {
      const renderDt = S.drawn ? Math.min(0.1, (now - S.drawn) / 1000) : dt
      render(now, renderDt)
      S.drawn = now
      S.dirty = false
    }
    if (S.visible && (moving || S.dirty || S.pressed)) S.frame = requestAnimationFrame(step)
    else S.last = 0
  }
  function wake() {
    if (!S.frame && S.visible && !S.destroyed) S.frame = requestAnimationFrame(step)
  }

  // ---- pointer (mouse-only drag, click-only selection) ----
  const local = (e: PointerEvent): [number, number] => {
    const r = host.getBoundingClientRect()
    return [e.clientX - r.left, e.clientY - r.top]
  }
  function setHover(code: string | null) {
    if (code === S.hover) return
    S.hover = code
    if (host.style) host.style.cursor = code ? "pointer" : ""
    S.dirty = true
    wake()
  }
  const onEnter = (e: PointerEvent) => {
    if (variant === "backdrop" || e.pointerType !== "mouse") return
    S.pointerInside = true
    wake()
  }
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || variant === "backdrop") return
    const [x, y] = local(e)
    S.pressed = { x, y, lon: S.lon, lat: S.lat, moved: false, t: performance.now(), lastLon: S.lon, lastLat: S.lat, type: e.pointerType }
    if (e.pointerType === "mouse") wake()
  }
  const onMove = (e: PointerEvent) => {
    const [x, y] = local(e)
    const P = S.pressed
    if (P) {
      const dx = x - P.x, dy = y - P.y
      if (P.type !== "mouse") {
        if (!P.moved && Math.hypot(dx, dy) > 10) P.moved = true
        return
      }
      if (!P.moved && Math.hypot(dx, dy) > 6) {
        P.moved = true
        S.follow = false
        host.setPointerCapture?.(e.pointerId)
        host.classList?.add("is-dragging")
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
        wake()
      }
      return
    }
    if (variant === "hero" && e.pointerType === "mouse") setHover(hit(x, y, false))
  }
  const onUp = (e: PointerEvent) => {
    const P = S.pressed
    S.pressed = null
    host.classList?.remove("is-dragging")
    if (!P) return
    if (P.moved) {
      if (P.type === "mouse") {
        S.idleUntil = performance.now() + 2600
        if (!motion) S.vlon = S.vlat = 0
        wake()
      }
      return
    }
    if (variant !== "hero" || e.type === "pointercancel") return
    const [x, y] = local(e)
    opts.onPick?.(hit(x, y, P.type !== "mouse"), P.type)
  }
  const onLeave = (e: PointerEvent) => {
    if (e.pointerType === "mouse") S.pointerInside = false
    if (!S.pressed) setHover(null)
    wake()
  }
  host.addEventListener("pointerenter", onEnter)
  host.addEventListener("pointerdown", onDown)
  host.addEventListener("pointermove", onMove)
  host.addEventListener("pointerup", onUp)
  host.addEventListener("pointercancel", onUp)
  host.addEventListener("pointerleave", onLeave)

  const ro = new ResizeObserver(() => { resize(); wake() })
  ro.observe(host)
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
  const onMotion = () => {
    motion = !motionQuery.matches
    S.spinNow = motion && !(S.pressed || S.pointerInside || S.active) ? S.spin : 0
    S.vlon = S.vlat = 0
    if (!motion) S.ripples.length = 0
    setGroups(S.groups)
  }
  motionQuery.addEventListener("change", onMotion)

  const getStats = (): GlobeStats => ({ draws: S.draws, frames: S.frames, backend: gpuNow() ? "webgl" : "2d" })
  ;(host as unknown as Record<string, unknown>).__globeStats = getStats

  restyle()
  resize()
  wake()

  return {
    get stats(): GlobeStats { return getStats() },
    setGroups,
    restyle() { restyle(); wake() },
    /** Retained for callers; the top bar brand mark carries the live push pulse. */
    beat() {},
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
    destroy() {
      S.destroyed = true
      cancelAnimationFrame(S.frame)
      S.gl?.release()
      if (S.glOwned && S.gl) S.gl.canvas.remove?.()
      if (S.body2d.layer) S.body2d.layer.canvas.width = S.body2d.layer.canvas.height = 1
      for (const h of S.halos2d.values()) h.width = h.height = 1
      S.halos2d.clear()
      if (S.atlas) S.atlas.canvas.width = S.atlas.canvas.height = 1
      S.labels.clear()
      delete (host as unknown as Record<string, unknown>).__globeStats
      ro.disconnect()
      io.disconnect()
      document.removeEventListener("visibilitychange", onVisibility)
      motionQuery.removeEventListener("change", onMotion)
      host.removeEventListener("pointerenter", onEnter)
      host.removeEventListener("pointerdown", onDown)
      host.removeEventListener("pointermove", onMove)
      host.removeEventListener("pointerup", onUp)
      host.removeEventListener("pointercancel", onUp)
      host.removeEventListener("pointerleave", onLeave)
    },
  }
}

export type GlobeEngine = ReturnType<typeof createGlobe>
