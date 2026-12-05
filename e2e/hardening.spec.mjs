// Behaviour that only a real Hub serving real assets to a real browser can
// show: the response headers both shells carry, that the policy in them does
// not break the pre-paint theme script, and that a refused request is not
// retried forever.
import { test, expect, signIn } from './fixtures.mjs'

test('both shells carry the framing and content policy headers', async ({ page }) => {
  for (const path of ['/', '/admin/']) {
    const response = await page.goto(path)
    expect(response.status(), path).toBe(200)
    const headers = response.headers()

    expect(headers['x-frame-options'], path).toBe('DENY')
    expect(headers['x-content-type-options'], path).toBe('nosniff')
    expect(headers['referrer-policy'], path).toBe('no-referrer')

    const csp = headers['content-security-policy']
    expect(csp, `${path} carries a policy`).toBeTruthy()
    // The clickjacking half. The panel mutates state with a SameSite=Lax
    // cookie, which does ride along with a framed top-level navigation.
    expect(csp, path).toContain("frame-ancestors 'none'")
    expect(csp, path).toContain("object-src 'none'")
    expect(csp, path).toContain("base-uri 'none'")
    // The shells load nothing off-origin, so a script source naming anything
    // but this origin and the theme bootstrap's own hash is a regression.
    expect(csp, path).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/)
    expect(csp, `${path} does not open scripts to inline`).not.toContain("script-src 'self' 'unsafe-inline'")
  }
})

test('the hashed bundle is cacheable and not policed as a document', async ({ page }) => {
  // Read from the served HTML rather than a loaded page: with the status page
  // off, the public shell sends a signed-out visitor on to /admin/ as soon as it
  // runs, so the live DOM may already belong to the other shell.
  for (const [shell, prefix] of [['/', /^\/assets\//], ['/admin/', /^\/admin\/assets\//]]) {
    const html = await (await page.request.get(shell)).text()
    const source = html.match(/<script type="module"[^>]*\ssrc="([^"]+)"/)?.[1]
    expect(source, shell).toMatch(prefix)

    const response = await page.request.get(source)
    expect(response.status(), source).toBe(200)
    const headers = response.headers()
    expect(headers['cache-control'], source).toBe('public, max-age=31536000, immutable')
    expect(headers['x-content-type-options'], source).toBe('nosniff')
    expect(headers['content-security-policy'], source).toBeUndefined()
  }
})

test('the policy still admits the theme script that runs before the bundle', async ({ page }) => {
  // The pre-paint theme bootstrap is inline, so a policy of `script-src 'self'`
  // alone would silently block it and a dark session would flash white. The
  // violation is observable, so assert on it rather than on the rendering.
  await page.addInitScript(() => {
    addEventListener('securitypolicyviolation', (event) => {
      ;(window.__cspViolations ||= []).push(event.violatedDirective + ' ' + event.blockedURI)
    })
  })
  // The panel, not the status page: the public page is off by default, so `/`
  // would bounce an anonymous visitor to `/admin/` mid-assertion. Both shells
  // carry the same bootstrap.
  await page.goto('/admin/')
  await page.evaluate(() => localStorage.setItem('theme', 'dark'))

  await page.goto('/admin/', { waitUntil: 'load' })
  expect(await page.locator('html').getAttribute('class')).toContain('dark')
  const violations = await page.evaluate(() => window.__cspViolations || [])
  expect(violations, 'the shell must load with no policy violation').toEqual([])
})

test('the login screen stops asking once the hub has refused', async ({ page }) => {
  // The public page is off by default, so a signed-out panel gets 401 from both
  // /api/nodes and the stream. Retrying cannot make a refusal succeed, and an
  // unattended login form used to repeat it every five seconds for as long as
  // the tab stayed open.
  const asked = []
  await page.route('**/api/nodes*', (route) => {
    asked.push(Date.now())
    return route.continue()
  })

  await page.goto('/admin/')
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible()
  await page.waitForTimeout(6_000)
  expect(asked.length, 'a refused node list is requested once, not on a timer').toBe(1)
})

test('signing in resumes the node list the refusal stopped', async ({ page, hub }) => {
  // The other half of the contract above: stopping must not leave the panel
  // unable to load its list after a successful sign-in.
  await hub.node('恢复后的节点')
  await page.goto('/admin/')
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible()
  await page.waitForTimeout(1_000)

  await signIn(page)
  await expect(page.getByRole('button', { name: '管理 恢复后的节点', exact: true })).toBeVisible()
})

test('the history range is a styled segmented control, and a select with an icon toggle on a phone', async ({ page, hub }, testInfo) => {
  // A rendered range control must carry its shared styles, not merely its text.
  const id = await hub.node('样式检查节点', true)
  await hub.request('/api/settings', { method: 'PUT', body: { public_page: 'on' } })
  await page.goto(`/node/${id}`)

  if (testInfo.project.name !== 'mobile') {
    const trigger = page.getByRole('radiogroup', { name: '时间范围' })
    await expect(trigger).toBeVisible()
    const style = await trigger.evaluate((element) => {
      const computed = getComputedStyle(element)
      return { display: computed.display, height: element.getBoundingClientRect().height }
    })
    // An unstyled trigger is a block with no border.
    expect(['grid', 'inline-grid']).toContain(style.display)
    expect(style.height).toBeGreaterThanOrEqual(30)
    return
  }

  // 390px: the tabs take a row; the range is a select beside an icon-only view
  // toggle that keeps its names for assistive technology.
  const range = page.getByRole('combobox', { name: '时间范围', exact: true })
  const view = page.getByRole('radiogroup', { name: '历史显示方式', exact: true })
  await expect(range).toBeVisible()
  await expect(page.getByRole('radiogroup', { name: '时间范围' })).toHaveCount(0)
  await expect(view.getByRole('radio', { name: '图表', exact: true })).toBeVisible()
  await expect(view.getByRole('radio', { name: '表格', exact: true })).toBeVisible()
  await range.scrollIntoViewIfNeeded()
  const report = await page.locator('.history-bar').evaluate((bar) => {
    const box = (el) => el.getBoundingClientRect()
    const tabs = bar.querySelector('[role="tablist"]')
    const range = bar.querySelector('[aria-label="时间范围"]')
    const radios = [...bar.querySelectorAll('[aria-label="历史显示方式"] [role="radio"]')]
    const controls = [range, ...radios, ...tabs.querySelectorAll('[role="tab"]')]
    // Shown text cut short inside its own box. A label kept only for
    // assistive technology is a 1px box and does not count.
    const shown = (el) => box(el).width > 1 && box(el).height > 1
    const clipped = [...bar.querySelectorAll('*')].filter((el) => el.childElementCount === 0 && el.textContent.trim() && shown(el) && el.scrollWidth > el.clientWidth + 1)
    const middle = (el) => box(el).top + box(el).height / 2
    return {
      tabsAbove: box(tabs).bottom <= box(range).top + 1,
      sameRow: Math.abs(middle(range) - middle(radios[0])) <= 2,
      short: controls.filter((el) => box(el).height < 43.5).map((el) => el.textContent.trim() || el.getAttribute('aria-label')),
      outside: controls.filter((el) => box(el).left < box(bar).left - 1 || box(el).right > box(bar).right + 1).length,
      clipped: clipped.map((el) => el.textContent.trim()),
      iconOnly: radios.every((el) => el.querySelector('svg') && [...el.querySelectorAll('span')].every((s) => !s.textContent.trim() || !shown(s))),
      overflow: document.documentElement.scrollWidth - innerWidth,
    }
  })
  expect(report).toEqual({ tabsAbove: true, sameRow: true, short: [], outside: 0, clipped: [], iconOnly: true, overflow: 0 })
  await range.click()
  await page.getByRole('listbox').getByRole('option', { name: '24 小时', exact: true }).click()
  await expect(range).toHaveText(/24 小时/)
})

test('one address holds a bounded number of public streams, returned on close', async ({ page, hub }) => {
  await hub.request('/api/settings', { method: 'PUT', body: { public_page: 'on' } })
  // A page that opens no stream of its own, so every seat below is the test's.
  await page.goto('/healthz')

  const outcome = await page.evaluate(async () => {
    const url = location.origin.replace(/^http/, 'ws') + '/api/ws'
    // Resolves to the socket once it opens, or to null when the upgrade is
    // refused -- the browser reports that only as an error followed by close.
    const open = () =>
      new Promise((resolve) => {
        const socket = new WebSocket(url)
        socket.onopen = () => resolve(socket)
        socket.onerror = () => resolve(null)
      })
    const closed = (socket) =>
      new Promise((resolve) => {
        socket.onclose = resolve
        socket.close()
      })

    const first = await Promise.all([open(), open(), open(), open()])
    const fifth = await open()
    await Promise.all(first.filter(Boolean).map(closed))
    // Immediately, well inside one push interval: only a server that reads the
    // close frame has returned these seats by now.
    const again = await Promise.all([open(), open(), open(), open()])
    const result = {
      first: first.filter(Boolean).length,
      fifth: fifth !== null,
      again: again.filter(Boolean).length,
    }
    for (const socket of [...again, fifth].filter(Boolean)) socket.close()
    return result
  })

  expect(outcome.first, 'the allowance opens').toBe(4)
  expect(outcome.fifth, 'a fifth stream from one address is refused').toBe(false)
  expect(outcome.again, 'closing returns the seats at once').toBe(4)
})
