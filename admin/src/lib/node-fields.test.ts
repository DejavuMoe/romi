import assert from "node:assert/strict"
import { bandwidthError, bandwidthMbps, quotaBytes, quotaText, switchBandwidthUnit, switchQuotaUnit, type QuotaUnit } from "./node-fields.ts"

const GIB = 1024 ** 3
const other = (unit: QuotaUnit): QuotaUnit => (unit === "GB" ? "TB" : "GB")

// Switching only the unit keeps the byte allowance, and switching back restores the text.
for (const [text, unit] of [["500", "GB"], ["100", "GB"], ["0.5", "GB"], ["1", "GB"], ["931.323", "GB"], ["1", "TB"], ["0.001", "TB"], ["2", "TB"], ["0", "GB"]] as const) {
  const bytes = quotaBytes(text, unit)
  const there = switchQuotaUnit(text, unit, other(unit))
  assert.equal(quotaBytes(there, other(unit)), bytes, `${text} ${unit} -> ${there} ${other(unit)} keeps the bytes`)
  assert.equal(switchQuotaUnit(there, other(unit), unit), text, `${text} ${unit} survives a switch there and back`)
  if (bytes > 0) assert.notEqual(Number(there), 0, `${text} ${unit} is not shown as 0`)
  assert.match(there, /^\d+(\.\d+)?$/)
}
assert.equal(switchQuotaUnit("500", "GB", "TB"), "0.48828125")
assert.equal(switchQuotaUnit("1", "TB", "GB"), "1024")
assert.equal(switchQuotaUnit("0.5", "GB", "TB"), "0.00048828125")
assert.equal(switchQuotaUnit("7", "GB", "GB"), "7")

// The stored limit is shown exactly, in the shortest text that saves back to it.
assert.equal(quotaText(0, "GB"), "0")
assert.equal(quotaText(2 * 1024 ** 4, "TB"), "2")
assert.equal(quotaText(500 * GIB, "GB"), "500")
assert.equal(quotaText(Math.round(931.323 * GIB), "GB"), "931.323")
assert.notEqual(Number(quotaText(1, "TB")), 0)

let seed = 0x2f6e2b1
const random = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return seed / 2 ** 32
}
for (let i = 0; i < 400; i++) {
  const bytes = Math.floor(random() * 2 ** [10, 31, 42, 50][i % 4]) + (i % 4 === 0 ? 1 : 0)
  for (const unit of ["GB", "TB"] as const) {
    const text = quotaText(bytes, unit)
    assert.match(text, /^\d+(\.\d+)?$/)
    assert.equal(quotaBytes(text, unit), bytes, `${bytes} bytes shown in ${unit} saves back unchanged`)
    const there = switchQuotaUnit(text, unit, other(unit))
    assert.equal(quotaBytes(there, other(unit)), bytes, `${bytes} bytes survive ${unit} -> ${other(unit)}`)
    assert.equal(switchQuotaUnit(there, other(unit), unit), text, `${bytes} bytes read the same after ${unit} there and back`)
  }
}

// An amount too small to be one byte is refused rather than saved as 0 (unlimited); invalid text is left alone.
assert.ok(Number.isNaN(quotaBytes("0.0000000000001", "GB")))
assert.ok(Number.isNaN(quotaBytes("", "GB")))
assert.equal(quotaBytes("0", "TB"), 0)
assert.equal(switchQuotaUnit("0.0000000000001", "GB", "TB"), "0.0000000000001")
assert.equal(switchQuotaUnit("99999999999", "TB", "GB"), "99999999999")

// Bandwidth: the text in a unit means this many Mbps, or NaN when the field shows an error.
assert.equal(bandwidthMbps("500", "Mbps"), 500)
assert.equal(bandwidthMbps("2.5", "Gbps"), 2500)
assert.equal(bandwidthMbps("0", "Mbps"), 0)
assert.ok(Number.isNaN(bandwidthMbps("5000", "Gbps")))
assert.ok(Number.isNaN(bandwidthMbps("", "Mbps")))
assert.ok(Number.isNaN(bandwidthMbps("abc", "Mbps")))

// A valid entry keeps its bandwidth across a unit switch.
assert.deepEqual(switchBandwidthUnit("2000", 2000, "Mbps", "Gbps"), { text: "2", value: 2000 })
assert.deepEqual(switchBandwidthUnit("2.5", 2500, "Gbps", "Mbps"), { text: "2500", value: 2500 })
// The stuck case: 5000 Gbps is refused, so the parent holds NaN; as Mbps the same text is valid.
assert.deepEqual(switchBandwidthUnit("5000", NaN, "Gbps", "Mbps"), { text: "5000", value: 5000 })
assert.equal(bandwidthError("5000", "Mbps"), "")
// Text that is invalid in both units stays invalid, with the error still shown.
for (const text of ["", "abc", "2000000"]) {
  const next = switchBandwidthUnit(text, NaN, "Gbps", "Mbps")
  assert.equal(next.text, text)
  assert.ok(Number.isNaN(next.value))
  assert.notEqual(bandwidthError(text, "Mbps"), "")
}
// Valid as Mbps, above the maximum as Gbps is impossible for converted text, but typed text that
// was invalid and becomes invalid the other way reports NaN too.
assert.ok(Number.isNaN(switchBandwidthUnit("abc", NaN, "Mbps", "Gbps").value))
// After any switch the value is what the visible text means in the new unit.
for (const [text, from, to] of [["750", "Mbps", "Gbps"], ["0.3", "Gbps", "Mbps"], ["1000000", "Mbps", "Gbps"], ["1000", "Gbps", "Mbps"], ["0", "Mbps", "Gbps"]] as const) {
  const next = switchBandwidthUnit(text, bandwidthMbps(text, from), from, to)
  assert.equal(bandwidthError(next.text, to), "")
  assert.ok(Math.abs(next.value - bandwidthMbps(next.text, to)) < 1e-6)
  assert.equal(next.value, bandwidthMbps(text, from))
}

// Over byte counts of every size, drawn from a fixed seed: the text shown for a
// stored allowance saves back to the same bytes, and switching the unit any
// number of times keeps them.
{
  let state = 0x726f6d69
  const random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const units = ["GB", "TB"] as const
  for (let i = 0; i < 5000; i++) {
    const bytes = Math.floor(random() * 2 ** Math.floor(random() * 54))
    let unit: (typeof units)[number] = units[Math.floor(random() * 2)]
    let text = quotaText(bytes, unit)
    assert.equal(quotaBytes(text, unit), bytes, `${bytes} bytes shown as ${text} ${unit}`)
    for (let hop = 0; hop < 4; hop++) {
      const to = units[Math.floor(random() * 2)]
      text = switchQuotaUnit(text, unit, to)
      unit = to
      assert.equal(quotaBytes(text, unit), bytes, `${bytes} bytes after switching to ${unit}: ${text}`)
    }
  }
}

console.log("quota unit switch and bandwidth field conversions passed")
