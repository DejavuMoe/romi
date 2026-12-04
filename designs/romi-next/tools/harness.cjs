// What the browser scripts need to run on their own: a preview server, started
// for the run when none is listening, and a browser, which is Playwright's own
// where it is installed and otherwise the Chrome on this machine.
const { spawn } = require('node:child_process')
const path = require('node:path')
const { chromium } = require('@playwright/test')

const answers = (url) => fetch(url, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false)

// Resolves to a function that stops the server this call started, if it started one.
async function ensurePreview(base) {
  const probe = `${base}/index.html`
  if (await answers(probe)) return () => {}
  const { hostname, port } = new URL(base)
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') throw new Error(`nothing answers at ${base}`)
  const child = spawn(process.execPath, [path.resolve(__dirname, '..', '..', 'preview.mjs'), port], { stdio: 'ignore' })
  // However the run ends, the server it started ends with it.
  process.once('exit', () => child.kill())
  for (let tries = 0; tries < 50; tries++) {
    if (await answers(probe)) return () => child.kill()
    await new Promise((done) => setTimeout(done, 100))
  }
  child.kill()
  throw new Error(`the preview server did not start at ${base}`)
}

// CHROME=<path> names a browser outright.
async function launch() {
  if (process.env.CHROME) return chromium.launch({ executablePath: process.env.CHROME })
  try {
    return await chromium.launch()
  } catch (e) {
    if (!/Executable doesn't exist/.test(e.message)) throw e
    return chromium.launch({ channel: 'chrome' })
  }
}

module.exports = { ensurePreview, launch }
