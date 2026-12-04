/// <reference types="node" />
import assert from "node:assert/strict"
import { follower, record, safeNodes, spark, type Frame, type Node } from "./api.ts"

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

// A stream is the whole list once, then only what changed. Following it gives
// the list a whole frame would have carried at each step.
{
  const a = { id: 1, name: "a", online: true } as Node
  const b = { id: 2, name: "b", online: false } as Node
  const follow = follower()
  assert.deepEqual(follow({ seq: 5, nodes: [a, b] }), [a, b])
  // One field of one node.
  assert.deepEqual(follow({ seq: 6, base: 5, ids: [1, 2], changed: [{ id: 2, online: true }] }), [a, { ...b, online: true }])
  // Nothing built since: the same list, and the stream still follows.
  assert.deepEqual(follow({ seq: 6, base: 6, changed: [] }), [a, { ...b, online: true }])
  // One node gone, one new and whole, in the order given.
  const c = { id: 3, name: "c", online: true } as Node
  assert.deepEqual(follow({ seq: 7, base: 6, ids: [3, 1], changed: [c] }), [c, a])
  // A frame that follows another list, or names a node never sent, is refused.
  assert.equal(follow({ seq: 9, base: 8, ids: [3, 1], changed: [] }), null)
  assert.equal(follow({ seq: 8, base: 7, ids: [3, 1, 4], changed: [] }), null)
  // The refusal changed nothing: the frame that does follow still applies.
  assert.deepEqual(follow({ seq: 8, base: 7, ids: [1], changed: [] }), [a])
  // Changes before any whole list have nothing to apply to.
  assert.equal(follower()({ seq: 2, base: 1, ids: [], changed: [] } as Frame), null)
  // A whole frame with no number, as the node list request returns, is followed
  // only by another whole frame.
  const plain = follower()
  assert.deepEqual(plain({ nodes: [a] }), [a])
  assert.equal(plain({ seq: 2, base: 1, ids: [1], changed: [] }), null)
}
console.log("a stream of changes rebuilds the whole list")
