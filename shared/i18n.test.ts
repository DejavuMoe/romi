import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"

import { en, hub } from "./locale-en.ts"
import { T, setLocale } from "./i18n.ts"

// Every text the interface passes to T() as a literal has an English entry, and
// every entry keeps the placeholders of its source, so switching the language
// never leaves Chinese on the page or drops a figure from a sentence.
const root = join(import.meta.dirname, "..")
const files: string[] = []
const walk = (dir: string) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") && entry.name !== "locale-en.ts") files.push(path)
  }
}
for (const dir of ["shared", "web/src", "admin/src"]) walk(join(root, dir))

const missing: string[] = []
const used = new Set<string>()
for (const file of files) {
  const source = readFileSync(file, "utf8")
  for (const match of source.matchAll(/\bT\(\s*"((?:[^"\\]|\\.)*)"/g)) {
    const key = JSON.parse(`"${match[1]}"`) as string
    used.add(key)
    if (/[一-鿿]/.test(key) && !Object.hasOwn(en, key)) missing.push(`${relative(root, file)}: ${key}`)
  }
}
// A message an ApiError is constructed with reaches T() as `error.message`, not
// as a literal, so the scan above cannot see it. Every Chinese literal among
// the arguments of `new ApiError(...)` is held to the same rule.
for (const file of files) {
  const source = readFileSync(file, "utf8")
  for (const call of source.matchAll(/\bnew ApiError\(/g)) {
    let depth = 1
    for (let i = call.index + call[0].length; i < source.length && depth > 0; i++) {
      if (source[i] === "(") depth++
      else if (source[i] === ")") depth--
      else if (source[i] === '"') {
        const end = /^(?:[^"\\\n]|\\.)*"/.exec(source.slice(i + 1))
        if (!end) break
        const key = JSON.parse(`"${end[0]}`) as string
        if (/[一-鿿]/.test(key) && !Object.hasOwn(en, key)) missing.push(`${relative(root, file)}: ${key}`)
        i += end[0].length
      }
    }
  }
}
assert.deepEqual(missing, [], "texts without an English entry")

const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
const mismatched = Object.entries(en).flatMap(([source, entry]) => {
  const want = holes(source.replace(/#[a-z-]+$/, "")).filter((name, i, all) => all.indexOf(name) === i)
  const forms = typeof entry === "string" ? [entry] : [entry.one, entry.other].filter((v): v is string => !!v)
  return forms
    .filter((form) => {
      const got = holes(form).filter((name, i, all) => all.indexOf(name) === i)
      // A singular may spell the count out ("Every day" for "每 {n} 天").
      return got.some((name) => !want.includes(name)) || (form === forms[forms.length - 1] && want.some((name) => !got.includes(name)))
    })
    .map(() => source)
})
assert.deepEqual(mismatched, [], "entries whose placeholders differ from their source")

// Plural forms follow the count; a missing entry falls back to the source.
setLocale("en")
assert.equal(T("{n} 个节点", { n: 1 }), "1 node")
assert.equal(T("{n} 个节点", { n: 3 }), "3 nodes")
assert.equal(T("没有这条"), "没有这条")
setLocale("zh-CN")
assert.equal(T("{n} 个节点", { n: 3 }), "3 个节点")

// The Hub writes some messages with values in them, and the panel passes them
// to T() whole. Each template still matches the Hub's wording ...
const rust = (readdirSync(join(root, "server/src"), { recursive: true }) as string[])
  .filter((name) => name.endsWith(".rs"))
  // A trailing backslash continues a Rust string without the line break.
  .map((name) => readFileSync(join(root, "server/src", name), "utf8").replace(/\\\r?\n\s*/g, ""))
  .join("\n")
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const drifted = Object.keys(hub).filter((source) => {
  const wording = source.split(/\{\w+\}/).map(escape).join("\\{[^{}]*\\}")
  return !new RegExp(`"${wording}"`).test(rust)
})
assert.deepEqual(drifted, [], "Hub message templates that no longer match the Hub's wording")

// ... and reads in English with its values in place, a quoted message included.
setLocale("en")
assert.equal(T("分片接不上：已经收到 1048576 字节，这一片却从 0 开始"),
  "The chunk does not continue the upload: 1048576 bytes received, but it starts at 0")
assert.equal(T("文件必须在 1 字节到 512 MiB 之间"), "The file must be between 1 byte and 512 MiB")
assert.equal(T("备份成员路径不安全：../etc/passwd"), "Unsafe backup member path: ../etc/passwd")
assert.equal(T("metric.cpu 的类型是 VARCHAR，本版本要求 DOUBLE"), "metric.cpu has type VARCHAR; this version requires DOUBLE")
assert.equal(T("备份来自更新的 romi（schema 9，本版本读取 7）；请先升级"),
  "The backup comes from a newer romi (schema 9; this version reads 7). Upgrade first")
assert.equal(T("恢复失败，已回滚到原数据库：备份校验失败：traffic 指向不存在的节点（3 行）"),
  "Restore failed and was rolled back to the original database: Backup check failed: traffic points to a node that does not exist (3 rows)")
assert.equal(T("节点 7 会被分配超过 16 个探测任务，agent 最多只跑这么多，多出来的会被静默丢掉"),
  "Node 7 would be assigned more than 16 monitors; the agent runs at most that many and would silently drop the rest")
// A value is shown as sent, even one that looks like a disambiguating suffix.
assert.equal(T("备份包含未知成员：notes#draft"), "The backup contains an unknown member: notes#draft")
// Text outside every template still falls back to the source.
assert.equal(T("备份成员路径不安全"), "备份成员路径不安全")
setLocale("zh-CN")
assert.equal(T("备份成员路径不安全：../etc/passwd"), "备份成员路径不安全：../etc/passwd")
console.log(`i18n: ${used.size} texts in ${files.length} files have English entries`)
