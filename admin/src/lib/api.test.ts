/// <reference types="node" />
import assert from "node:assert/strict"
import { addresses, changes, GIB, provisioningSite, restoreBackup, trafficCorrection } from "./api.ts"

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
