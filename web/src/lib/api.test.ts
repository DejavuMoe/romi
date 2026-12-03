/// <reference types="node" />
import assert from "node:assert/strict"
import { record, safeNodes, spark, type Node } from "./api.ts"

const node = { id: 1, metrics: { uptime: 100, cpu: 1, load: [0.1, 0.2, 0.3],
  mem_total: 1024, mem_used: 512, swap_total: 0, swap_used: 0, disk_total: 2048, disk_used: 1024,
  net_rx: 10, net_tx: 20, total_rx: 100, total_tx: 200, month_rx: 50, month_tx: 100,
  tcp: 3, udp: 4, procs: 20 } } as Node
assert.equal(safeNodes([node])[0], node)
for (const patch of [{ load: null }, { load: [1, "bad", 3] }, { cpu: "bad" }, { net_rx: Infinity }]) {
  const bad = { ...node, metrics: { ...node.metrics, ...patch } } as unknown as Node
  const result = safeNodes([bad, node])
  assert.equal(result[0].metrics, null)
  assert.equal(result[1], node)
}
console.log("invalid live reports are isolated")

// The live buffer keeps what every tile draws, connections and processes
// included, and holds an empty slot for a push with no report.
record([{ ...node, online: true }])
assert.deepEqual({ ...spark(1).at(-1), t: 0 }, { t: 0, cpu: 1, mem: 50, rx: 10, tx: 20, tcp: 3, procs: 20 })
record([{ ...node, online: false }])
assert.deepEqual({ ...spark(1).at(-1), t: 0 }, { t: 0, cpu: null, mem: null, rx: null, tx: null, tcp: null, procs: null })
assert.equal(spark(1).length, spark(2).length)
console.log("live samples carry connections and processes")
