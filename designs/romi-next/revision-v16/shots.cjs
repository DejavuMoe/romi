// Review screenshots of revision v16. States and their steps come from exercise.cjs.
//
//   node designs/preview.mjs 4311
//   node designs/romi-next/revision-v16/shots.cjs [base] [outDir] [filter]
//
// CHROME=<path> uses an installed Chrome instead of Playwright's own browser.
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('@playwright/test')
const { STATES } = require('./exercise.cjs')

const BASE = process.argv[2] || 'http://127.0.0.1:4311/romi-next/revision-v16'
const OUT = process.argv[3] || path.join(__dirname, 'screenshots')
const FILTER = process.argv[4] || ''

const DESKTOP = { width: 1440, height: 900 }
const MOBILE = { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }

// file name, state, viewport, theme, full page, language
//
// v16 changes two dialogs; every other surface is unchanged from v15 and its
// review screenshots stay in ../revision-v15/screenshots. Each state here is
// shot on a desktop and a phone, in both themes and both languages.
const RESTORE = ['admin-restore', 'admin-restore-filled', 'admin-restore-checking', 'admin-restore-refused', 'admin-restore-locked', 'admin-restore-progress']
const SHOTS = [...RESTORE, 'admin-register-open'].flatMap((state) => [
  [`${state}`, state, DESKTOP, 'light'],
  [`${state}-dark`, state, DESKTOP, 'dark'],
  [`${state}-mobile-dark`, state, MOBILE, 'dark'],
  [`en-${state}`, state, DESKTOP, 'light', false, 'en'],
  [`en-${state}-dark`, state, DESKTOP, 'dark', false, 'en'],
  [`en-${state}-mobile`, state, MOBILE, 'light', false, 'en'],
])

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
  const failures = []
  for (const [name, state, viewport, theme, fullPage, lang = 'zh-CN'] of SHOTS) {
    if (FILTER && !name.includes(FILTER)) continue
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: !!viewport.isMobile,
      hasTouch: !!viewport.hasTouch,
      deviceScaleFactor: viewport.deviceScaleFactor || 1,
      locale: lang === 'en' ? 'en-US' : 'zh-CN',
    })
    const page = await context.newPage()
    const errors = []
    page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(m.text()))
    page.on('pageerror', (e) => errors.push(e.message))
    const [file, step] = STATES[state]
    const [base, hash] = file.split('#')
    await page.goto(`${BASE}/${base}${base.includes('?') ? '&' : '?'}theme=${theme}&lang=${lang}${hash ? `#${hash}` : ''}`)
    await page.waitForFunction(() => document.querySelector('#root')?.children.length > 0, null, { timeout: 15000 })
    // The globe fades its land in over the first second.
    await page.waitForTimeout(1800)
    if (step) await step(page)
    await page.waitForTimeout(400)
    await page.screenshot({ path: path.join(OUT, `v16-${name}.png`), fullPage: !!fullPage, caret: 'hide' })
    if (errors.length) failures.push(`${name}: ${errors.join(' | ')}`)
    console.log('wrote', `v16-${name}.png`)
    await context.close()
  }
  await browser.close()
  if (failures.length) {
    console.error(failures.join('\n'))
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
