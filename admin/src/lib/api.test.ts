/// <reference types="node" />
import assert from "node:assert/strict"
import { addresses, changes, GIB, pendingEdits, provisioningSite, restoreBackup, saveSettings, trafficCorrection, upload } from "./api.ts"
import { ApiError } from "../../../shared/http.ts"
import { en } from "../../../shared/locale-en.ts"

assert.deepEqual(changes({ public: true, price: 5 }, { price: 20 }), { price: 20 })
assert.deepEqual(changes({ total_rx: "100", month_tx: "2" }, { total_rx: "100", month_tx: "3" }), { month_tx: "3" })
assert.deepEqual(changes({ expires_at: "2030-01-01" as string | null }, { expires_at: null }), { expires_at: null })
assert.equal(provisioningSite("https://monitor.example.com:8443/"), "https://monitor.example.com:8443")
for (const site of ["http://monitor.example.com", "https://127.0.0.1", "https://[::1]", "https://2130706433", "https://0x7f000001", "https://localhost", "https://user@monitor.example.com", "https://monitor.example.com/path"]) {
  assert.equal(provisioningSite(site), "", site)
}
// An emptied traffic field means the counter is not to be corrected. Sent as 0
// it would clear a lifetime total, which must never decrease.
const shown = { total_rx: "1.5", total_tx: "2", month_rx: "0.25", month_tx: "1" }
assert.deepEqual(trafficCorrection(shown, { ...shown, total_rx: "" }), {})
assert.deepEqual(trafficCorrection(shown, { ...shown, total_rx: "   " }), {})
assert.deepEqual(trafficCorrection(shown, { ...shown, total_rx: "0" }), { total_rx: 0 })
assert.deepEqual(trafficCorrection(shown, { ...shown, total_tx: "3" }), { total_tx: 3 * GIB })
assert.deepEqual(trafficCorrection(shown, shown), {})
// So an emptied counter alone is not an edit to save: nothing would be sent,
// and the form must not report a save. Anything that is sent still counts.
{
  const form = { ...shown, price: "5" }
  const counters = ["total_rx", "total_tx", "month_rx", "month_tx"] as const
  assert.equal(pendingEdits(form, form, counters), false)
  assert.equal(pendingEdits(form, { ...form, total_rx: "" }, counters), false)
  assert.equal(pendingEdits(form, { ...form, total_rx: "  ", month_tx: "" }, counters), false)
  assert.equal(pendingEdits(form, { ...form, total_rx: "0" }, counters), true)
  assert.equal(pendingEdits(form, { ...form, total_rx: "", month_tx: "3" }, counters), true)
  // Another field emptied is an edit: an empty price is saved as free.
  assert.equal(pendingEdits(form, { ...form, price: "" }, counters), true)
  assert.equal(pendingEdits(form, { ...form, total_rx: "", price: "6" }, counters), true)
}
// NAT: the public address the connection arrived from leads the private interface.
assert.deepEqual(addresses({ ip: "203.0.113.7", ipv4: "10.10.2.250", ipv6: "2001:db8::1" }), ["203.0.113.7", "10.10.2.250", "2001:db8::1"])
assert.deepEqual(addresses({ ip: "203.0.113.7", ipv4: "100.64.0.9" }), ["203.0.113.7", "100.64.0.9"])
// Hub on the same network, or on the same machine: the connection says nothing more.
assert.deepEqual(addresses({ ip: "192.168.1.2", ipv4: "192.168.1.5" }), ["192.168.1.5"])
assert.deepEqual(addresses({ ip: "127.0.0.1", ipv4: "172.16.0.5" }), ["172.16.0.5"])
// A public interface, or a connection over IPv6, stays as reported.
assert.deepEqual(addresses({ ip: "198.51.100.1", ipv4: "203.0.113.7" }), ["203.0.113.7"])
assert.deepEqual(addresses({ ip: "2001:db8::2", ipv4: "10.0.0.2", ipv6: "2001:db8::2" }), ["10.0.0.2", "2001:db8::2"])
assert.deepEqual(addresses({ ip: "203.0.113.7" }), ["203.0.113.7"])
// Without a recorded connection the list holds only what the agent reported.
assert.deepEqual(addresses({ ipv4: "10.0.0.2" }), ["10.0.0.2"])
assert.deepEqual(addresses({}), [])
console.log("partial edits, traffic corrections, provisioning and address checks passed")

// Shell snippets must preserve quotes and shell metacharacters as literal arguments.
const { shellQuote, agentCommand, registrationCommand, DEFAULT_REPORT_INTERVAL } = await import("./api.ts")
const { execFileSync } = await import("node:child_process")
const tricky = "a'b;$HOME`echo injected`\nnext"
assert.equal(execFileSync("sh", ["-c", `printf %s ${shellQuote(tricky)}`], { encoding: "utf8" }), tricky)
assert.equal(agentCommand("http://remote.test", 1), "")
for (const seconds of [0,1,2,3.5,61,NaN]) assert.equal(agentCommand("https://romi.test",seconds),"")
assert.ok(agentCommand("https://romi.test",3).endsWith("--interval 3"))
assert.equal(DEFAULT_REPORT_INTERVAL, 5)
assert.ok(agentCommand("https://romi.test", DEFAULT_REPORT_INTERVAL).endsWith("--interval 5"))
assert.ok(!agentCommand("https://romi.test", 3).includes("secret"))
assert.ok(!agentCommand("https://romi.test", 3).includes("ROMI_TOKEN"))
assert.ok(registrationCommand("https://romi.test", "key").includes("--register-key 'key'"))
assert.ok(registrationCommand("https://romi.test", "key").includes("mktemp"))
assert.ok(registrationCommand("https://romi.test", "key").includes("/install.sh"))

// A restore confirms the current password once, in a JSON body, and every chunk
// then carries the ticket. The password never reaches a URL or a chunk.
{
  const sent: { url: string; headers: Record<string, string>; body: unknown }[] = []
  const authorizedAfter: number[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: { ...(init.headers as Record<string, string>) }, body: init.body })
    const reply = url.endsWith("/authorize") ? { ticket: "t1" } : { ok: true }
    return new Response(JSON.stringify(reply), { status: 200 })
  }) as typeof fetch
  try {
    await restoreBackup(new File([new Uint8Array(5 * 1024 * 1024)], "romi.tar.gz"), "pässwörd 正确", undefined, undefined, undefined, () => {
      authorizedAfter.push(sent.length)
    })
  } finally {
    globalThis.fetch = real
  }
  // The password is confirmed once, before the first chunk goes out.
  assert.deepEqual(authorizedAfter, [1])
  assert.equal(sent.length, 3)
  assert.equal(sent[0].url, "/api/db/restore/authorize")
  assert.deepEqual(JSON.parse(String(sent[0].body)), { current_password: "pässwörd 正确" })
  for (const chunk of sent.slice(1)) {
    assert.ok(chunk.url.startsWith("/api/db/restore?offset="))
    assert.equal(chunk.headers["x-restore-ticket"], "t1")
    assert.equal(chunk.headers["content-type"], "application/octet-stream")
  }
  assert.ok(sent.every(request => !request.url.includes("p%C3%A4ss") && !request.url.includes("pässwörd")))
}

// A refused password stops before the upload: no chunk goes out, and the caller
// is not told the password was accepted.
{
  const urls: string[] = []
  let authorized = false
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    urls.push(url)
    return new Response("current password is incorrect", { status: 403 })
  }) as typeof fetch
  try {
    await assert.rejects(
      restoreBackup(new File([new Uint8Array(16)], "romi.tar.gz"), "wrong", undefined, undefined, undefined, () => { authorized = true }),
      (error: unknown) => (error as { status?: number }).status === 403,
    )
  } finally {
    globalThis.fetch = real
  }
  assert.deepEqual(urls, ["/api/db/restore/authorize"])
  assert.equal(authorized, false)
}

// An upload reports its failures as api() does: the connection in the
// interface's words, the Hub's own text as sent, and never a proxy's page.
{
  const real = globalThis.fetch
  const file = new File([new Uint8Array(16)], "romi.tar.gz")
  const failure = (reply: () => Promise<Response>) => {
    globalThis.fetch = reply as typeof fetch
    return upload("/db/restore", file).then(() => assert.fail("a failed upload must reject"), (e: unknown) => e as ApiError)
  }
  try {
    const offline = await failure(async () => { throw new TypeError("Failed to fetch") })
    assert.ok(offline instanceof ApiError)
    assert.deepEqual([offline.status, offline.raw, offline.message], [0, "Failed to fetch", "无法连接到服务"])
    const page = await failure(async () => new Response("<html><body>502 Bad Gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } }))
    assert.deepEqual([page.status, page.message], [502, "服务暂时不可用（502）"])
    const empty = await failure(async () => new Response(null, { status: 500 }))
    assert.equal(empty.message, "服务暂时不可用（500）")
    const hub = await failure(async () => new Response("备份包含未知成员：notes", { status: 400 }))
    assert.deepEqual([hub.status, hub.message], [400, "备份包含未知成员：notes"])
    const proxy = await failure(async () => new Response("<html>too large</html>", { status: 413, headers: { "content-type": "text/html" } }))
    assert.equal(proxy.status, 413)
    assert.ok(Object.hasOwn(en, proxy.message), "the 413 wording has an English entry")
    // An abort is passed on as it is, not reported as a lost connection.
    const aborted = await failure(async () => { throw new DOMException("aborted", "AbortError") })
    assert.ok(!(aborted instanceof ApiError) && (aborted as Error).name === "AbortError")
    const none = await upload("/db/restore", new File([], "empty.tar.gz")).then(() => assert.fail("an empty file must be refused"), (e: unknown) => e as ApiError)
    assert.ok(Object.hasOwn(en, none.message), "the empty-file wording has an English entry")
  } finally {
    globalThis.fetch = real
  }
}

// A settings save that landed is a success even when the read after it fails:
// the failed read is reported apart, and only a refused save rejects.
{
  const real = globalThis.fetch
  const calls: string[] = []
  const serve = (put: () => Response, get: () => Response) => {
    calls.length = 0
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      calls.push(init?.method ?? "GET")
      return init?.method === "PUT" ? put() : get()
    }) as typeof fetch
  }
  try {
    let landed = 0
    serve(() => new Response(null, { status: 204 }), () => new Response(null, { status: 502 }))
    const lost = await saveSettings<Record<string, string>>({ site_name: "romi" }, () => { landed++ })
    assert.equal(lost.fresh, null)
    assert.ok(lost.stale instanceof ApiError && lost.stale.status === 502)
    assert.deepEqual([calls, landed], [["PUT", "GET"], 1])

    serve(() => new Response(null, { status: 204 }), () => new Response('{"site_name":"romi"}', { status: 200 }))
    assert.deepEqual(await saveSettings({ site_name: "romi" }), { fresh: { site_name: "romi" }, stale: null })

    landed = 0
    serve(() => new Response("current password is incorrect", { status: 403 }), () => assert.fail("a refused save is not read back"))
    await assert.rejects(saveSettings({ admin_password: "x" }, () => { landed++ }), (e: unknown) => e instanceof ApiError && e.status === 403)
    assert.deepEqual([calls, landed], [["PUT"], 0])
  } finally {
    globalThis.fetch = real
  }
}
console.log("upload failures and settings saves are reported as they happened")
