import assert from "node:assert/strict"
import { plainClick } from "./hooks.ts"

// A link handles only the plain primary click; every other one belongs to the
// browser, which opens a new tab or window for it.
const click = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }
assert.equal(plainClick(click), true)
for (const patch of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
  assert.equal(plainClick({ ...click, ...patch }), false, JSON.stringify(patch))
}
console.log("only a plain primary click is handled in place")
