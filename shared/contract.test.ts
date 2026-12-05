import assert from "node:assert/strict"
import { api, ApiError } from "./http.ts"
import { bytes, monthUsage, continuousUptime } from "./format.ts"
import { usageTone } from "./usage.ts"

assert.deepEqual([null, undefined, NaN, 0, 59.9, 60, 84.9, 85, 100].map(usageTone),
  ["unknown", "unknown", "unknown", "normal", "normal", "warning", "warning", "critical", "critical"])

assert.deepEqual(["up", "down", "max", "sum"].map(traffic_mode =>
  monthUsage({ month_rx: 4, month_tx: 9, traffic_mode })), [9, 4, 9, 13])
assert.equal(bytes(0.5), "0 B")
assert.equal(bytes(1024), "1.00 KiB")
const originalFetch = globalThis.fetch
try {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "/api/nodes")
    assert.equal(new Headers(init?.headers).get("content-type"), "application/json")
    return new Response('{"id":1}', { status: 201 })
  }
  assert.deepEqual(await api("/nodes", { method: "POST", body: "{}" }), { id: 1 })
  globalThis.fetch = async () => new Response(null, { status: 204 })
  assert.equal(await api("/nodes/1", { method: "DELETE" }), undefined)
  // The Hub's own text for a refusal is kept: in `raw` as it arrived, and as
  // the message when the interface has no wording of its own for it.
  globalThis.fetch = async () => new Response("登录已失效", { status: 401 })
  await assert.rejects(api("/nodes"), e => e instanceof ApiError && e.status === 401 && e.raw === "登录已失效" && e.message === "登录已失效")

  // Each English refusal the interface rewords, with the status and the exact
  // text the Hub sends; the last assertion below holds the Hub to that text.
  const { T, setLocale } = await import("./i18n.ts")
  const { readdirSync, readFileSync } = await import("node:fs")
  const { join } = await import("node:path")
  const hubSource = (readdirSync(join(import.meta.dirname, "../server/src"), { recursive: true }) as string[])
    .filter(name => name.endsWith(".rs"))
    .map(name => readFileSync(join(import.meta.dirname, "../server/src", name), "utf8"))
    .join("\n")
  const refusal = async (status: number, body: string | null, init?: ResponseInit) => {
    globalThis.fetch = async () => new Response(body, { status, ...init })
    return api("/x").then(() => assert.fail("a refusal must reject"), (e: unknown) => {
      assert.ok(e instanceof ApiError)
      assert.equal(e.status, status)
      assert.equal(e.raw, body ?? "")
      return e
    })
  }
  for (const [status, text, zh, en] of [
    [401, "invalid account or password", "账号或密码不正确", "Incorrect username or password"],
    [429, "too many attempts, try again later", "尝试次数过多，请 15 分钟后再试", "Too many attempts. Try again in 15 minutes"],
    [401, "sign-in required", "登录已失效，请重新登录", "Session expired. Sign in again"],
    [403, "registration is closed", "注册窗口已关闭", "Registration window closed"],
    [404, "no such node", "节点不存在", "Node not found"],
  ] as const) {
    const e = await refusal(status, text)
    assert.equal(e.message, zh)
    setLocale("en")
    assert.equal(T(e.message), en)
    setLocale("zh-CN")
    assert.ok(hubSource.includes(`"${text}"`), `the Hub no longer says "${text}"`)
  }
  // The same words under another status are not that refusal.
  assert.equal((await refusal(400, "no such node")).message, "no such node")
  // A session refused without a body.
  assert.equal((await refusal(401, null)).message, "登录已失效，请重新登录")
  // What the Hub says about a failure of its own is still shown ...
  assert.equal((await refusal(502, "Telegram: timeout")).message, "Telegram: timeout")
  // ... while an empty answer, or a proxy's page in place of the Hub's, is not.
  for (const e of [await refusal(502, null), await refusal(500, ""), await refusal(404, ""),
    await refusal(502, "<html>Bad Gateway</html>", { headers: { "content-type": "text/html" } })]) {
    assert.equal(e.message, `服务暂时不可用（${e.status}）`)
    setLocale("en")
    assert.equal(T(e.message), `Service temporarily unavailable (${e.status})`)
    setLocale("zh-CN")
  }
  // The request never got an answer.
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch") }
  await assert.rejects(api("/nodes"), e => e instanceof ApiError && e.status === 0 && e.raw === "Failed to fetch" && e.message === "无法连接到服务")
  setLocale("en")
  assert.equal(T("无法连接到服务"), "Can't reach the service")
  setLocale("zh-CN")
  // One the caller aborted is passed on as it is.
  globalThis.fetch = async () => { throw new DOMException("aborted", "AbortError") }
  await assert.rejects(api("/nodes"), e => !(e instanceof ApiError) && (e as Error).name === "AbortError")
  // A refusal made on this side keeps the words it was given.
  assert.equal(new ApiError(400, "文件是空的").message, "文件是空的")
} finally {
  globalThis.fetch = originalFetch
}
console.log("shared HTTP and formatting contracts passed")

const {connectionLabel}=await import("./nodes.ts")
assert.equal(connectionLabel({online:false,last_seen:1000},1300),"重连中")
assert.equal(connectionLabel({online:false,last_seen:1000},1301),"离线")
assert.equal(connectionLabel({online:false,last_seen:0},1301),"未连接")

assert.equal(continuousUptime({online:false,last_seen:1000,online_since:900},1300),"等待恢复")
assert.equal(continuousUptime({online:false,last_seen:1000,online_since:900},1301),"已中断")
assert.equal(continuousUptime({online:true,last_seen:1000,online_since:1100},1000),"—")
// A node that has never connected has no uptime to state.
assert.equal(continuousUptime({online:false,last_seen:0},1301),"—")
assert.equal(continuousUptime({online:true,last_seen:1000,online_since:940},1000),"1 分钟")

// The shared status filter: counts per state, and the search every list uses.
{
  const { nodeMatches, statusCounts, STATUS_ORDER } = await import("./nodes.ts")
  type Node = import("./nodes.ts").Node
  const now = Date.now() / 1000
  const node = (patch: Partial<Node>) => ({ name: "", country: "", os: "", online: false, last_seen: 0, ...patch }) as Node
  const fleet = [
    node({ name: "Tokyo · edge-01", country: "JP", os: "Debian GNU/Linux 12", online: true, last_seen: now }),
    node({ name: "fra-2", country: "DE", os: "Alpine Linux", last_seen: now - 60 }),
    node({ name: "old", country: "US", last_seen: now - 86400 }),
    node({ name: "new" }),
  ]
  assert.deepEqual(STATUS_ORDER, ["online", "reconnecting", "offline", "never"])
  assert.deepEqual(statusCounts(fleet), { online: 1, reconnecting: 1, offline: 1, never: 1 })
  const names = (filter: Parameters<typeof nodeMatches>[1], q: string, more?: (n: Node) => unknown[]) =>
    fleet.filter(n => nodeMatches(n, filter, q, more?.(n))).map(n => n.name)
  assert.deepEqual(names(null, ""), ["Tokyo · edge-01", "fra-2", "old", "new"])
  assert.deepEqual(names("offline", ""), ["old"])
  assert.deepEqual(names(null, "edge"), ["Tokyo · edge-01"])
  assert.deepEqual(names(null, "de"), ["Tokyo · edge-01", "fra-2"])
  assert.deepEqual(names(null, "alpine"), ["fra-2"])
  assert.deepEqual(names("online", "alpine"), [])
  // Only the panel passes what a visitor must not be able to search by.
  assert.deepEqual(names(null, "192.0.2"), [])
  assert.deepEqual(names(null, "192.0.2", n => [n.name === "old" ? "192.0.2.7" : ""]), ["old"])
}

// The probe interval's wording, as the approved prototype states it.
{
  const { numericError } = await import("./validate.ts")
  const interval = (raw: string) => numericError(raw, { min: 5, max: 3600, required: true })
  assert.deepEqual(["", "0", "4", "5", "3600", "3601", "5.5", "-5", "1e3"].map(interval), [
    "请填写此项", "不能小于 5", "不能小于 5", "", "", "不能大于 3600", "请输入非负整数", "请输入非负整数", "请输入非负整数",
  ])
  assert.equal(numericError("", { required: false }), "")
  assert.equal(numericError("0.25", { step: 0.5 }), "请按 0.5 的步长填写")
  const { validGeoLiteUrl, validWebhookUrl } = await import("./validate.ts")
  assert.deepEqual(
    ["https://example.com", "HTTPS://example.com/x", "https://example.com?x", "https://example.com/x#frag",
      "http://example.com/x", "https://user@example.com/x", "https://"].map(validGeoLiteUrl),
    [true, true, true, true, false, false, false],
  )
  assert.deepEqual(
    ["http://example.com/hook", "HTTP://example.com/hook", "https://example.com", "ftp://example.com", "not a url"].map(validWebhookUrl),
    [true, true, true, false, false],
  )
}

// Country flag paths: only two-letter ISO codes resolve, and every bundled
// representative country ships an SVG under web/public/assets/flags/.
{
  const { existsSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { flagPath } = await import("./geo.ts")
  assert.equal(flagPath("us"), "/assets/flags/US.svg")
  assert.equal(flagPath(" JP "), "/assets/flags/JP.svg")
  assert.deepEqual(["", null, undefined, "USA", "1A", "../US"].map(flagPath), [null, null, null, null, null, null])
  for (const cc of ["US", "JP", "CN", "GB", "DE", "SG", "HK", "TW", "KR", "FR", "NL", "AU"]) {
    const file = join(import.meta.dirname, "../web/public", flagPath(cc)!)
    assert.ok(existsSync(file), `missing flag SVG: ${file}`)
  }
}
