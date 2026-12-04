import assert from "node:assert/strict"
import { readTheme, writeTheme } from "./theme.ts"

const store = (saved: string | null) => {
  const data = new Map<string, string>(saved === null ? [] : [["theme", saved]])
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) }
}
const refuse = () => {
  throw new DOMException("The operation is insecure.", "SecurityError")
}
// A browser that blocks site storage throws either on reaching `localStorage` or on using it.
const blocked = [refuse, () => ({ getItem: refuse, setItem: refuse })]

assert.equal(readTheme(() => store("dark"), () => false), "dark")
assert.equal(readTheme(() => store("light"), () => true), "light")
assert.equal(readTheme(() => store("other"), () => true), "light")
assert.equal(readTheme(() => store(null), () => true), "dark")
assert.equal(readTheme(() => store(null), () => false), "light")

for (const storage of blocked) {
  assert.equal(readTheme(storage, () => true), "dark")
  assert.equal(readTheme(storage, () => false), "light")
  assert.doesNotThrow(() => writeTheme(storage, "dark"))
}

const kept = store(null)
writeTheme(() => kept, "dark")
assert.equal(readTheme(() => kept, () => false), "dark")

console.log("theme storage fallbacks passed")
