// Holds the production stylesheets to the scale in styles/theme.css: every font
// size, weight, line height, radius, duration and easing comes from a token,
// spacing sits on the 2 px grid below 16 px and the 4 px grid above, colours
// are tokens outside the blocks that define them, and every token a rule reads
// is one that exists.
//
//   node scripts/check_css_scale.mjs
//
// Exits 1 and lists each offending declaration when anything is off the scale.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'styles')
const ROOT = resolve(DIR, '..')
// reset.css is adapted Tailwind Preflight (text, %, bolder and 0 line heights are
// its job), so it is outside the scale.
const EXEMPT = new Set(['reset.css'])
const FILES = readdirSync(DIR).filter(f => f.endsWith('.css') && !EXEMPT.has(f)).sort()
// Deliberate exceptions, matched by file and declaration text.
const ALLOWED = new Map([
  ['admin.css', new Set(['animation: progress-indeterminate 1.1s var(--ease) infinite'])], // sweep period unrelated to any --t step
])

const WEIGHTS = new Set(['400', '500', '600', '700', 'inherit'])
// An em size is a share of its figure, never below the smallest step.
const EM_SIZES = new Set(['0.75em', '0.92em', '1em', 'inherit', 'max(var(--fs-xs), 0.75em)'])
const LINE = new Set(['1', 'var(--lh-tight)', 'var(--lh-snug)', 'var(--lh-base)', 'var(--lh-loose)', 'inherit', 'normal'])
// 1 px hairlines (borders, clipped boxes) are exempt from the grid.
const onGrid = n => n === 0 || Math.abs(n) === 1 || (Math.abs(n) < 16 ? n % 2 === 0 : n % 4 === 0)
const TOKEN_BLOCK = /^(:root|\.dark\b|\[data-theme="(light|dark)"\])/

// Declarations inside rules, with the stack of selectors they sit in and the line.
function declarations(css) {
  const out = []
  const stack = []
  let buf = ''
  let line = 1
  let startLine = 1
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      line += (css.slice(i, end).match(/\n/g) || []).length
      i = end + 1
      continue
    }
    if (ch === '\n') line++
    if (ch === '{') {
      stack.push(buf.trim())
      buf = ''
      startLine = line
    } else if (ch === '}') {
      if (buf.trim()) out.push({ decl: buf.trim(), line: startLine, stack: [...stack] })
      stack.pop()
      buf = ''
    } else if (ch === ';') {
      if (buf.trim()) out.push({ decl: buf.trim(), line, stack: [...stack] })
      buf = ''
      startLine = line
    } else buf += ch
  }
  return out
}

const problems = []
const flag = (file, line, decl, why) => problems.push(`styles/${file}:${line}  ${decl}  - ${why}`)

// Every custom property a stylesheet defines, and every one the components set
// in a style attribute. A `var()` without a fallback that names neither reads
// as nothing: a removed token keeps rendering as transparent or 0.
const sources = []
const walk = dir => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (/\.tsx?$/.test(entry.name)) sources.push(readFileSync(path, 'utf8'))
  }
}
for (const dir of ['web/src', 'admin/src', 'shared']) walk(join(ROOT, dir))
const defined = new Set()
for (const file of readdirSync(DIR).filter(f => f.endsWith('.css'))) {
  for (const m of readFileSync(join(DIR, file), 'utf8').matchAll(/(--[a-z0-9-]+)\s*:/gi)) defined.add(m[1])
}
for (const text of sources) for (const m of text.matchAll(/["'`](--[a-z0-9-]+)["'`]\s*[:\],)]/gi)) defined.add(m[1])

for (const file of FILES) {
  for (const { decl, line, stack } of declarations(readFileSync(join(DIR, file), 'utf8'))) {
    if (ALLOWED.get(file)?.has(decl)) continue
    const colon = decl.indexOf(':')
    if (colon < 0) continue
    const prop = decl.slice(0, colon).trim()
    const value = decl.slice(colon + 1).trim().replace(/\s*!important$/, '')
    if (prop.startsWith('--')) continue
    const inTokens = stack.some(s => TOKEN_BLOCK.test(s))
    if (prop === 'font' && !/^(inherit|initial|unset)$/.test(value)) flag(file, line, decl, 'font shorthand hides size and line height from the scale; set font-family, font-size and line-height')
    if (prop === 'font-size' && !/^var\(--fs-[a-z0-9]+\)$/.test(value) && !EM_SIZES.has(value)) flag(file, line, decl, 'font size off the type scale')
    if (prop === 'font-weight' && !WEIGHTS.has(value)) flag(file, line, decl, 'weight must be 400, 500, 600 or 700')
    if (prop === 'line-height' && !LINE.has(value)) flag(file, line, decl, 'line height must be a --lh token')
    if (/^(margin|padding|gap|row-gap|column-gap|inset)(-|$)/.test(prop)) {
      for (const m of value.matchAll(/(-?\d*\.?\d+)px/g)) if (!onGrid(Number(m[1]))) flag(file, line, decl, `${m[0]} is off the spacing grid`)
    }
    if (/^border(-[a-z]+)*-radius$/.test(prop)) {
      const parts = value.replace(/var\(--r-[a-z]+\)/g, 'R').replace(/calc\(R( [-+] R)*\)/g, 'R').split(/\s+/)
      if (parts.some(p => !/^(R|0|50%|inherit)$/.test(p))) flag(file, line, decl, 'radius must be an --r token')
    }
    if (/^(transition|animation)(-duration)?$/.test(prop) && /(^|[\s,])\d*\.?\d+m?s\b/.test(value.replace(/var\([^)]*\)/g, ''))) flag(file, line, decl, 'duration must be a --t token')
    if (prop === 'animation-delay' && !/^(var\(--t[a-z-]*\)|calc\(.*var\(--t[a-z-]*\).*\)|0s?)$/.test(value)) flag(file, line, decl, 'delay must be built from --t tokens')
    if (/^(transition|animation)(-timing-function)?$/.test(prop) && /cubic-bezier|steps\(/.test(value)) flag(file, line, decl, 'easing must be an --ease token')
    if (!inTokens && /#[0-9a-f]{3,8}\b|\b(rgba?|hsla?)\(\s*\d/i.test(value)) flag(file, line, decl, 'colour must be a token')
    for (const m of value.matchAll(/var\((--[a-z0-9-]+)\s*\)/gi)) if (!defined.has(m[1])) flag(file, line, decl, `${m[1]} is not defined by any stylesheet or component`)
  }
}

if (problems.length) {
  console.log(problems.join('\n'))
  console.log(`\n${problems.length} declarations off the scale.`)
  process.exit(1)
}
console.log(`scale passed: ${FILES.map(f => `styles/${f}`).join(', ')}.`)
