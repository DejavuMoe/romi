// The approved v15 status page, measured on a disposable real Hub.
import { test, expect, signIn, wholeFrames } from './fixtures.mjs'

const NAMES = ['Tokyo edge-01', 'Singapore core-02', 'Frankfurt eu-01']
// A test Hub has no country database, so the stream is given places to put the
// globe's dots on. Everything else is the Hub's own answer.
const PLACES = ['JP', 'SG', 'DE']
const locate = (body) => ({ ...body, nodes: body.nodes.map((node, i) => ({ ...node, country: node.country || PLACES[i % PLACES.length] })) })

async function seed(hub) {
  for (const name of NAMES) await hub.node(name, true)
  await hub.node('Private eu-02', false)
  await hub.request('/api/settings', { method: 'PUT', body: { public_page: 'on' } })
}

async function located(page) {
  await page.route('**/api/nodes', async (route) => {
    const response = await route.fetch()
    await route.fulfill({ response, json: locate(await response.json()) })
  })
  await page.routeWebSocket(/\/api\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer()
    const whole = wholeFrames()
    server.onMessage((message) => ws.send(JSON.stringify(locate(whole(message)))))
  })
}

async function open(page, { theme = 'light', lang = 'zh-CN', list = false, reduced = false } = {}) {
  await page.addInitScript(([t, l]) => {
    localStorage.setItem('theme', t)
    localStorage.setItem('lang', l)
  }, [theme, lang])
  if (reduced) await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/')
  await page.locator('.hero, .closed-card, .empty').first().waitFor()
  if (list) await page.getByRole('radio', { name: lang === 'en' ? 'List' : '列表', exact: true }).click()
  await settle(page)
}

// Entrance animations have finished; looping ones never do.
const settle = (page) => page.evaluate(() => Promise.all(document.getAnimations()
  .filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))))

// How much of a canvas is painted, and a sum that changes when anything on it
// moves: four samples a quarter second apart, from its first drawn frame.
async function frames(page, selector) {
  const print = () => page.locator(selector).evaluate((canvas) => {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
    let painted = 0, sum = 0
    for (let i = 3; i < data.length; i += 4) if (data[i] > 8) { painted++; sum = (sum + data[i - 3] * 3 + data[i - 2] * 5 + data[i - 1] * 7 + i) % 1e9 }
    return { painted: painted / (canvas.width * canvas.height), sum }
  })
  await expect.poll(async () => (await print()).painted, { message: `${selector} draws` }).toBeGreaterThan(0)
  const seen = []
  for (let i = 0; i < 4; i++) {
    if (i) await page.waitForTimeout(250)
    seen.push(await print())
  }
  return { painted: seen[0].painted, distinct: new Set(seen.map((p) => p.sum)).size }
}

// The closed page last: it is the same Hub with the status page turned off.
const PAGES = [
  ['cards', {}],
  ['list', { list: true }],
  ['closed', { closed: true }],
]
const close = (hub) => hub.request('/api/settings', { method: 'PUT', body: { public_page: 'off' } })

test('the status page reads in either language and keeps the panel out', async ({ page, hub }) => {
  await seed(hub)
  for (const [theme, lang] of [['light', 'zh-CN'], ['dark', 'zh-CN'], ['light', 'en']]) {
    for (const list of [false, true]) {
      await open(page, { theme, lang, list })
      const report = await page.evaluate(() => {
        // The language button names its target in that language, marked as such.
        const own = (el) => !el.closest('[lang]:not(html)')
        const text = [...document.querySelectorAll('body *')].filter(own).flatMap((el) => [
          ...[...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()),
          ...['aria-label', 'title', 'placeholder'].map((a) => el.getAttribute(a) || ''),
        ]).filter(Boolean)
        return { text, lang: document.documentElement.lang, dark: document.documentElement.classList.contains('dark') }
      })
      expect(report.lang).toBe(lang)
      expect(report.dark).toBe(theme === 'dark')
      expect(report.text.filter((t) => /Private eu-02|node-\d+|romi\.test/.test(t))).toEqual([])
      if (lang === 'en') expect(report.text.filter((t) => /[㐀-鿿＀-￯　-〿]/.test(t)), 'Chinese left on an English page').toEqual([])
    }
  }
})

test('the language follows the browser until the visitor picks one, which survives a reload', async ({ page, hub }) => {
  await seed(hub)
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('节点')
  await page.getByRole('button', { name: 'English', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nodes')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.reload()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nodes')
  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '中文', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('节点')
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
})

test('nothing overflows from 320 to 1440 in either language', async ({ page, hub }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'widths are set explicitly')
  test.slow()
  await seed(hub)
  for (const [name, { closed, ...options }] of PAGES) {
    if (closed) await close(hub)
    for (const lang of ['zh-CN', 'en']) {
      await open(page, { ...options, lang })
      for (const width of [320, 390, 768, 1100, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        const over = await page.evaluate(() => {
          const w = document.documentElement.clientWidth
          return {
            scroll: document.documentElement.scrollWidth - w,
            items: [...document.querySelectorAll('body *')].filter((el) => {
              const r = el.getBoundingClientRect()
              if (!r.width || getComputedStyle(el).position === 'fixed' || r.right <= w + 1) return false
              if (el.closest('.node-list-wrap, .segmented')) return false
              for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
                const style = getComputedStyle(a)
                // Held to the window, as the closed page's globe is: it cannot scroll.
                if (style.position === 'fixed') return false
                // Cut off by a box that itself fits is clipped, not overflowing.
                if (/hidden|clip/.test(style.overflowX) && a.getBoundingClientRect().right <= w + 1) return false
              }
              return true
            }).slice(0, 5).map((el) => el.className || el.tagName),
          }
        })
        expect(over.scroll, `${name} (${lang}) at ${width}px`).toBeLessThanOrEqual(0)
        expect(over.items, `${name} (${lang}) at ${width}px`).toEqual([])
      }
    }
  }
})

test('a long site name leaves narrow header controls reachable before and after sign-in', async ({ page, hub }) => {
  await seed(hub)
  await hub.request('/api/settings', { method: 'PUT', body: { site_name: 'A long monitoring site name that must fit beside navigation' } })
  for (const authed of [false, true]) {
    if (authed) {
      await page.addInitScript(() => localStorage.setItem('lang', 'zh-CN'))
      await signIn(page)
    }
    for (const lang of ['zh-CN', 'en']) {
      await open(page, { lang })
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 900 })
        const header = await page.locator('.topbar-inner').evaluate((el) => {
          const r = el.getBoundingClientRect(), s = getComputedStyle(el)
          const controls = [...el.querySelectorAll('.brand, .topbar-actions > .btn')].filter(c => c.getClientRects().length)
          return {
            outside: controls.filter(c => c.getBoundingClientRect().right > r.right - parseFloat(s.paddingRight) + 1).map(c => c.className),
            small: controls.filter(c => { const b = c.getBoundingClientRect(); return b.width < 43.5 || b.height < 43.5 }).map(c => c.className),
            wrapped: el.querySelector('.brand-name').getBoundingClientRect().height > parseFloat(getComputedStyle(el.querySelector('.brand-name')).lineHeight) + 1,
          }
        })
        expect(header, `${lang}, ${authed ? 'signed in' : 'anonymous'}, ${width}px`).toEqual({ outside: [], small: [], wrapped: false })
        await expect(page.locator('.topbar-actions > a')).toHaveText(lang === 'en' ? (authed ? 'Open panel' : 'Sign in') : (authed ? '进入后台' : '登录'))
      }
    }
  }
})

test('every control on a phone is at least 44px tall', async ({ page, hub }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'touch sizing')
  await seed(hub)
  for (const [name, { closed, ...options }] of PAGES) {
    if (closed) await close(hub)
    await open(page, options)
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('button, a[href], input:not([type=checkbox]), select, [role=tab], [role=radio], [role=switch]')]
        .filter((el) => {
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height || el.closest('[hidden], .sr-only, .skip')) return false
          // A hit area widened past the visible box by a positioned ::after.
          const after = getComputedStyle(el, '::after')
          if (after.position === 'absolute' && after.content !== 'none') return false
          return r.height < 43.5
        })
        .map((el) => `${el.tagName}.${el.className} ${Math.round(el.getBoundingClientRect().height)}px`))
    expect(small, name).toEqual([])
  }
})

test('type and radius stay on the scale, and marks sit on their text', async ({ page, hub }, testInfo) => {
  await seed(hub)
  const SIZES = [11, 12, 13, 14, 16, 18, 24, 32, 48, 64]
  // A step of the scale, the same set in monospace (0.92em), or a unit beside a
  // figure: three quarters of it, and never below the smallest step.
  const round = (v) => Math.round(v * 100) / 100
  const allowed = [...SIZES, ...SIZES.map((s) => round(s * 0.92)), ...SIZES.map((s) => round(s * 0.75)).filter((s) => s >= SIZES[0])]
  const RADII = ['0px', '4px', '6px', '10px', '16px', '20px', '50%']
  for (const [theme, list] of [['light', false], ['dark', false], ['light', true]]) {
    await open(page, { theme, list })
    const found = await page.evaluate(() => {
      const sizes = new Set(), radii = new Set()
      for (const el of document.querySelectorAll('body *')) {
        if (!el.getBoundingClientRect().width) continue
        const cs = getComputedStyle(el)
        if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) sizes.add(Math.round(parseFloat(cs.fontSize) * 100) / 100)
        for (const r of [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomLeftRadius, cs.borderBottomRightRadius]) radii.add(r)
      }
      return { sizes: [...sizes], radii: [...radii] }
    })
    expect(found.sizes.filter((s) => !allowed.includes(s)), `font sizes (${theme}, ${list ? 'list' : 'cards'})`).toEqual([])
    // A radius is a token, or large enough to read as a pill.
    expect(found.radii.filter((r) => !RADII.includes(r) && !(parseFloat(r) >= 999)), `radii (${theme}, ${list ? 'list' : 'cards'})`).toEqual([])
  }
  await open(page)
  const report = await page.evaluate(() => {
    const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 }
    // The middle of the first line box of the text, not of its element.
    const textMid = (el) => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const rects = [...range.getClientRects()].filter((r) => r.width)
      return rects.length ? rects[0].top + rects[0].height / 2 : mid(el)
    }
    const off = []
    const pair = (what, mark, text) => {
      if (!mark || !text || !mark.getBoundingClientRect().width) return
      const d = Math.abs(mid(mark) - textMid(text))
      if (d > 1.5) off.push(`${what} ${d.toFixed(1)}px`)
    }
    for (const v of document.querySelectorAll('.dir-value')) pair('direction mark', v.querySelector('.dir'), v.querySelector('.dir ~ *'))
    for (const l of document.querySelectorAll('.status-entry')) pair('status key dot', l.querySelector('.status-dot'), l.querySelector('.status-entry-label'))
    for (const b of document.querySelectorAll('.nc-head .status')) pair('status dot', b.querySelector('.status-dot'), b.lastElementChild)
    const tiles = [...document.querySelectorAll('.status-entry')]
    const tops = tiles.map((t) => Math.round(t.getBoundingClientRect().top))
    return {
      off,
      perRow: new Set(Object.values(tops.reduce((m, t) => ({ ...m, [t]: (m[t] || 0) + 1 }), {}))).size,
      heights: new Set(tiles.map((t) => Math.round(t.getBoundingClientRect().height))).size,
      wrapped: [...document.querySelectorAll('.nc-title h3')].filter((h) => h.getBoundingClientRect().height > parseFloat(getComputedStyle(h).lineHeight) * 1.5 + 2).length,
    }
  })
  expect(report, testInfo.project.name).toEqual({ off: [], perRow: 1, heights: 1, wrapped: 0 })
})

test('the globe draws in both themes, moves while live and holds still under reduced motion', async ({ page, hub }) => {
  await seed(hub)
  await located(page)
  for (const theme of ['light', 'dark']) {
    await open(page, { theme })
    const live = await frames(page, '.globe-hero canvas')
    expect(live.painted, `hero globe painted (${theme})`).toBeGreaterThan(0.05)
    expect(live.distinct, `hero globe moves (${theme})`).toBe(4)
    const map = await frames(page, '.day-map canvas')
    expect(map.painted, `day map painted (${theme})`).toBeGreaterThan(0.05)
  }
  await open(page, { reduced: true })
  const still = await frames(page, '.globe-hero canvas')
  expect(still.painted).toBeGreaterThan(0.05)
  expect(still.distinct).toBeLessThanOrEqual(2)
  const moving = await page.evaluate(() => [...document.querySelectorAll('.status-ripple, .mark-beat, .live-dot, .status-dot')]
    .filter((el) => getComputedStyle(el).display !== 'none' && parseFloat(getComputedStyle(el).animationDuration) > 0.01).length)
  expect(moving, 'ambient animation under reduced motion').toBe(0)
})

test('a closed status page sends visitors to sign in over the world', async ({ page, hub }) => {
  await seed(hub)
  await close(hub)
  for (const theme of ['light', 'dark']) {
    await open(page, { theme })
    await expect(page.getByRole('heading', { name: '需要登录', exact: true })).toBeVisible()
    await expect(page.getByText(NAMES[0])).toHaveCount(0)
    const backdrop = await frames(page, '.globe-backdrop canvas')
    expect(backdrop.painted, `backdrop globe painted (${theme})`).toBeGreaterThan(0.02)
  }
  await page.getByRole('link', { name: '前往登录', exact: true }).click()
  // The panel rewrites /admin/ to its first section as it starts, so the
  // address is whichever of the two the check meets; the sign-in card is where
  // the visitor ends up.
  await expect(page).toHaveURL(/\/admin\/(nodes)?$/)
  await expect(page.getByLabel('账号', { exact: true })).toBeVisible()
})

test('keyboard: skip link, visible focus and the search palette', async ({ page, hub }, testInfo) => {
  test.skip(testInfo.project.name === 'mobile', 'keyboard')
  await seed(hub)
  await open(page)
  await page.keyboard.press('Tab')
  await expect(page.locator('.skip')).toBeFocused()
  await page.keyboard.press('Tab')
  expect(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle)).not.toBe('none')
  const unnamed = await page.evaluate(() => [...document.querySelectorAll('button')]
    .filter((b) => b.getClientRects().length && !b.textContent.trim() && !b.getAttribute('aria-label')).length)
  expect(unnamed, 'every icon button has a name').toBe(0)
  await page.evaluate(() => document.activeElement.blur())
  await page.keyboard.press('/')
  const palette = page.getByRole('dialog', { name: '搜索', exact: true })
  await expect(palette).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(palette).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+k')
  await expect(palette).toBeVisible()
  await page.keyboard.type('Singapore')
  await expect(palette.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/node\/\d+$/)
  await expect(page.getByRole('heading', { name: NAMES[1], level: 1 })).toBeVisible()
})

test('status tiles filter the fleet and search narrows it', async ({ page, hub }) => {
  await seed(hub)
  await open(page)
  const cards = page.locator('.node-card')
  await expect(cards).toHaveCount(3)
  const never = page.getByRole('button', { name: /未连接/ })
  await never.click()
  await expect(never).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('heading', { name: '未连接节点', level: 2 })).toBeVisible()
  await expect(page.getByRole('button', { name: /^在线/ })).toBeDisabled()
  await page.getByRole('searchbox', { name: '搜索节点', exact: true }).fill('frankfurt')
  await expect(cards).toHaveCount(1)
  await page.getByRole('searchbox', { name: '搜索节点', exact: true }).fill('nothing-like-this')
  await expect(page.getByText('没有匹配的节点')).toBeVisible()
  await page.getByRole('button', { name: '清除筛选', exact: true }).first().click()
  await expect(cards).toHaveCount(3)
  await expect(never).toHaveAttribute('aria-pressed', 'false')
})

test('a hidden tab lets its stream go after half a minute and takes it up again when shown', async ({ page, hub }) => {
  await seed(hub)
  const streams = []
  await page.routeWebSocket(/\/api\/ws(\?|$)/, (ws) => {
    const stream = { open: true, frames: 0 }
    streams.push(stream)
    const server = ws.connectToServer()
    server.onMessage((message) => { stream.frames++; ws.send(message) })
    ws.onClose(() => { stream.open = false; server.close() })
  })
  await page.clock.install()
  await open(page)
  const badge = page.locator('.hero-top .live')
  await expect(badge).toHaveAttribute('data-live', 'true')
  expect(streams).toHaveLength(1)

  const show = (shown) => page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    document.dispatchEvent(new Event('visibilitychange'))
  }, !shown)
  // A glance at another tab costs nothing: the stream is kept.
  await show(false)
  await page.clock.runFor(20_000)
  await show(true)
  await page.clock.runFor(20_000)
  expect(streams[0].open).toBe(true)

  await show(false)
  await page.clock.runFor(31_000)
  await expect.poll(() => streams[0].open).toBe(false)
  // Let go of, not lost: nothing reconnects or polls behind a hidden tab.
  const lists = []
  page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/nodes') lists.push(request.url()) })
  await page.clock.runFor(30_000)
  expect(streams).toHaveLength(1)
  expect(lists).toHaveLength(0)

  await show(true)
  await expect.poll(() => streams.length).toBe(2)
  await expect.poll(() => streams[1].frames).toBeGreaterThan(0)
  await expect(badge).toHaveAttribute('data-live', 'true')
  await expect(page.locator('.fleet .notice')).toHaveCount(0)
})

test('a dropped stream reads as reconnecting while the poll still answers, until it returns', async ({ page, hub }) => {
  await seed(hub)
  const streams = []
  await page.routeWebSocket(/\/api\/ws(\?|$)/, (ws) => {
    const stream = { ws, frames: 0 }
    streams.push(stream)
    const server = ws.connectToServer()
    server.onMessage((message) => { stream.frames++; ws.send(message) })
  })
  await open(page)
  // Both the notice and the badge say where the data stopped, to the second.
  const notice = page.locator('.fleet .notice').filter({ hasText: /^实时连接已断开，数据停在 \d{2}:\d{2}:\d{2}，正在重连。$/ })
  const badge = page.locator('.hero-top .live')
  const foot = page.locator('.footer-facts .live')
  await expect.poll(() => streams.some((s) => s.frames > 0)).toBe(true)
  await expect(badge).toHaveAttribute('data-live', 'true')
  await expect(badge).toHaveText(/^实时· \d{2}:\d{2}:\d{2}$/)
  await expect(foot).toHaveAttribute('data-live', 'true')
  await expect(foot).toHaveText('实时')
  await expect(notice).toHaveCount(0)

  // Only the stream drops; /api/nodes keeps answering through the fallback poll.
  for (const { ws } of streams.slice()) await ws.close()
  const dropped = streams.length
  await expect(notice).toBeVisible()
  await expect(badge).toHaveAttribute('data-live', 'false')
  await expect(badge).toHaveText(/^已断开 · \d{2}:\d{2}:\d{2}$/)
  await expect(page.locator('.card-grid')).toHaveClass(/is-stale/)
  await expect(foot).toHaveAttribute('data-live', 'false')
  await expect(foot).toHaveText('已断开')
  // The figures are the last ones known, and labelled as that.
  await expect(page.locator('.hero-traffic')).toHaveClass(/is-stale/)
  await expect(page.locator('.hero-traffic .hero-title').first()).toHaveText('最后速率')

  // The page reconnects on its own five seconds later.
  await expect.poll(() => streams.slice(dropped).some((s) => s.frames > 0), { timeout: 15_000 }).toBe(true)
  await expect(notice).toHaveCount(0)
  await expect(badge).toHaveAttribute('data-live', 'true')
  await expect(page.locator('.card-grid')).not.toHaveClass(/is-stale/)
  await expect(foot).toHaveText('实时')
  await expect(page.locator('.hero-traffic .hero-title').first()).toHaveText('实时速率')
})

// One node in each connection state, in the browser-only snapshots: nothing in
// a test Hub reports, so every real node is one that never connected. The list
// and the stream are given the same four states; everything else is the Hub's.
async function staged(page) {
  const stage = (body) => {
    const now = Math.floor(Date.now() / 1000)
    const states = [{ online: true, last_seen: now, online_since: now - 10 }, { online: false, last_seen: now - 30 }, { online: false, last_seen: now - 7200 }, { online: false, last_seen: 0 }]
    const order = body.nodes.map((node) => node.id).sort((a, b) => a - b)
    return { ...body, nodes: body.nodes.map((node) => ({ ...node, ...states[order.indexOf(node.id) % states.length] })) }
  }
  await page.route('**/api/nodes', async (route) => {
    const response = await route.fetch()
    if (response.status() !== 200) return route.fulfill({ response })
    await route.fulfill({ response, json: stage(await response.json()) })
  })
  await page.routeWebSocket(/\/api\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer()
    const whole = wholeFrames()
    server.onMessage((message) => ws.send(JSON.stringify(stage(whole(message)))))
  })
}

test('the panel filter counts the same four states as the status tiles', async ({ page, hub }) => {
  for (const name of [...NAMES, 'Osaka edge-03']) await hub.node(name, true)
  await hub.request('/api/settings', { method: 'PUT', body: { public_page: 'on' } })
  await staged(page)

  await open(page)
  await expect(page.locator('.status-entry')).toHaveText([/^在线\s*1$/, /^重连中\s*1$/, /^离线\s*1$/, /^未连接\s*1$/])
  const tiles = await page.locator('.status-entry-count').allTextContents()

  await signIn(page)
  const filter = page.getByRole('radiogroup', { name: '按状态筛选', exact: true })
  const choices = filter.getByRole('radio')
  await expect(choices).toHaveText([/^全部\s*4$/, /^在线\s*1$/, /^重连中\s*1$/, /^离线\s*1$/, /^未连接\s*1$/])
  expect((await filter.locator('.segmented-count').allTextContents()).slice(1)).toEqual(tiles)
  await expect(choices.first()).toHaveAttribute('aria-checked', 'true')

  // Each state narrows the list to its own nodes, and says how many matched.
  const rows = page.locator('.admin-table tbody tr')
  await expect(rows).toHaveCount(4)
  for (const [index, status] of ['online', 'reconnecting', 'offline', 'never'].entries()) {
    await choices.nth(index + 1).click()
    await expect(choices.nth(index + 1)).toHaveAttribute('aria-checked', 'true')
    await expect(rows).toHaveCount(1)
    await expect(rows).toHaveAttribute('data-status', status)
    await expect(page.locator('.toolbar-result').getByRole('status')).toHaveText('1 个匹配')
  }
  await page.getByRole('button', { name: '清除筛选', exact: true }).click()
  await expect(rows).toHaveCount(4)
  await expect(choices.first()).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('.toolbar-result')).toHaveCount(0)
})
