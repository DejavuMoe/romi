// Checks the documentation: relative links in the repository's Markdown, then the
// built VitePress site in Chromium. `--links-only` stops after the Markdown check
// (no build needed); `--full` or DOCS_FULL_SWEEP=1 checks every page for
// horizontal overflow in both themes at four widths instead of two widths.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = resolve(import.meta.dirname, '..')
const output = join(root, 'docs/.vitepress/dist')
const full = process.argv.includes('--full') || process.env.DOCS_FULL_SWEEP === '1'

// Every relative Markdown link outside code must name a file that exists.
function markdownFiles() {
  const top = readdirSync(root).filter(name => name === 'AGENTS.md' || /^README.*\.md$/.test(name))
  const docs = readdirSync(join(root, 'docs'), { recursive: true })
    .map(file => join('docs', file).replaceAll('\\', '/'))
    .filter(file => file.endsWith('.md') && !/\/(node_modules|\.vitepress)\//.test(file))
  return [...top, 'agent/README.md', ...docs]
}
const broken = []
let checkedLinks = 0
for (const file of markdownFiles()) {
  const text = readFileSync(join(root, file), 'utf8').replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, '').replace(/`[^`\n]*`/g, '')
  for (const [, target] of text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue
    const path = decodeURIComponent(target.replace(/[?#].*$/, ''))
    checkedLinks++
    if (!existsSync(resolve(root, dirname(file), path))) broken.push(`${file}: ${target}`)
  }
}
assert.deepEqual(broken, [], 'broken relative Markdown links')
console.log(`PASS: ${checkedLinks} relative links in ${markdownFiles().length} Markdown files`)
if (process.argv.includes('--links-only')) process.exit(0)

const { chromium } = await import('@playwright/test')
assert(existsSync(join(output, 'index.html')), 'run pnpm docs:build first')
assert.equal(readFileSync(join(output, 'logo.svg'), 'utf8'), readFileSync(join(root, 'web/public/favicon.svg'), 'utf8'), 'docs must use the product logo')

const socket = createServer()
await new Promise(resolveReady => socket.listen(0, '127.0.0.1', resolveReady))
const port = socket.address().port
await new Promise(resolveClosed => socket.close(resolveClosed))
const origin = `http://127.0.0.1:${port}`
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const server = spawn(pnpm, ['--dir', 'docs', 'exec', 'vitepress', 'preview', '.', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: root, stdio: 'ignore', shell: process.platform === 'win32' })
let browser

try {
  let ready = false
  for (let attempt = 0; attempt < 40; attempt++) {
    if (server.exitCode !== null) throw new Error('VitePress preview exited before serving')
    try {
      ready = (await fetch(origin)).ok
      if (ready) break
    } catch { /* preview is starting */ }
    await delay(250)
  }
  assert(ready, 'VitePress preview did not start')

  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const pages = readdirSync(output, { recursive: true }).map(file => file.replaceAll('\\', '/')).filter(file => file.endsWith('.html'))
  // Simplified Chinese is the site root. The other languages translate only the
  // operator and legal pages; the language menu on any other page names a
  // translation that is not generated, and the theme sends it to that home page.
  const localePrefixes = ['en', 'zh-TW', 'ja']
  const translated = ['configuration.html', 'deployment.html', 'guide.html', 'index.html', 'legal.html', 'quick-start.html', 'security-baseline.html', 'storage.html']
  for (const prefix of localePrefixes) {
    const built = pages.filter(file => file.startsWith(prefix + '/')).map(file => file.slice(prefix.length + 1)).sort()
    assert.deepEqual(built, translated, `${prefix} must contain exactly the translated operator and legal pages`)
  }
  const links = new Set()
  const anchors = new Map()
  const themes = full ? ['light', 'dark'] : ['light']
  const widths = full ? [320, 390, 768, 1360] : [390, 1360]
  let layouts = 0

  for (const file of pages) {
    const path = '/' + file
    const response = await page.goto(origin + path)
    assert.equal(response.status(), 200, path)
    anchors.set(path, new Set(await page.locator('[id]').evaluateAll(elements => elements.map(element => element.id))))
    const navigation = await page.locator('.VPNavBarMenu a[href], .VPSidebar a[href], .VPFeature a[href]').evaluateAll(anchors => anchors.map(anchor => anchor.href))
    for (const href of navigation) assert.equal(new URL(href).origin, origin, `document navigation left the site: ${href}`)
    const found = await page.locator('a[href]').evaluateAll(anchors => anchors.map(anchor => ({
      href: anchor.href,
      language: !!anchor.closest('.VPNavBarTranslations, .VPNavBarExtra .translations, .VPNavScreenTranslations'),
    })))
    for (const { href, language } of found) {
      const url = new URL(href)
      if (url.origin !== origin) continue
      const untranslated = localePrefixes.some(prefix => url.pathname.startsWith(`/${prefix}/`) && !translated.includes(url.pathname.slice(prefix.length + 2) || 'index.html'))
      if (!(language && untranslated)) links.add(url.pathname + url.hash)
    }
    for (const theme of themes) {
      await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme)
      for (const width of widths) {
        await page.setViewportSize({ width, height: 850 })
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, `${path}: horizontal overflow at ${width}px (${theme})`)
        layouts++
      }
    }
  }
  for (const href of links) {
    const url = new URL(href, origin)
    const path = decodeURIComponent(url.pathname)
    const key = path.endsWith('/') ? path + 'index.html' : path
    const target = resolve(output, key.slice(1))
    assert(!relative(output, target).startsWith('..') && existsSync(target), `broken site link: ${path}`)
    if (url.hash) {
      assert(anchors.get(key)?.has(decodeURIComponent(url.hash.slice(1))), `broken anchor: ${href}`)
    }
  }

  await page.setViewportSize({ width: 1360, height: 850 })
  await page.goto(origin + '/deployment.html')
  await page.getByRole('button', { name: '搜索文档' }).click()
  await page.locator('#localsearch-input').fill('备份')
  const result = page.getByRole('link', { name: /存储架构.*备份格式与限制/ })
  await result.waitFor({ state: 'visible' })
  await result.click()
  assert(page.url().startsWith(origin + '/storage.html'), 'search result left the docs site')

  await page.goto(origin + '/engineering.html')
  const languages = page.locator('.VPNavBarTranslations')
  await languages.getByRole('button', { name: '切换语言' }).hover()
  await languages.getByRole('link', { name: 'English', exact: true }).click()
  await page.waitForURL(origin + '/en/')

  await page.setViewportSize({ width: 390, height: 850 })
  await page.goto(origin + '/quick-start.html')
  await page.getByRole('button', { name: '目录', exact: true }).click()
  await page.locator('.VPSidebar').getByRole('link', { name: '日常使用', exact: true }).click()
  await page.waitForURL('**/guide.html')
  await page.waitForFunction(() => !document.querySelector('.VPSidebar')?.classList.contains('open'))
  assert.deepEqual(errors, [], 'browser errors')
  console.log(`PASS: ${pages.length} documentation pages, ${links.size} local links/anchors, ${layouts} layouts (${full ? 'full sweep' : 'fast'}), product logo, search, language fallback and mobile navigation`)
} finally {
  await browser?.close()
  server.kill()
}
