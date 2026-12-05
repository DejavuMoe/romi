// Where the panel leaves the operator after something happens around them: a
// sign-in, a section change mid-upload, a background refresh under a zoomed
// chart. None changes what is drawn; each used to discard what the operator
// had chosen.
import { test, expect, signIn, navigateAdmin, wholeFrames } from './fixtures.mjs'

const PASSWORD = 'romi-e2e-only-password'

test('signing in lands on the page that asked for it', async ({ page }) => {
  await page.goto('/admin/security')
  await page.getByLabel('账号', { exact: true }).fill('admin')
  await page.getByLabel('密码', { exact: true }).fill(PASSWORD)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  // Not the node list: that is where every sign-in used to send the operator.
  await expect(page.getByRole('heading', { name: '账号与密码' })).toBeVisible()
  await expect(page).toHaveURL(/\/admin\/security$/)
})

test('the account password is the only way in', async ({ page }) => {
  await page.goto('/admin/')
  // The account form is the only sign-in path; the other buttons change presentation.
  const login = page.locator('.login')
  await expect(login.locator('button[type=submit]')).toHaveText(['登录'])
  await expect(login).not.toContainText(/github/i)

  // The hub no longer serves it either, and no longer advertises it.
  for (const route of ['/api/auth/github', '/api/auth/github/callback?code=x&state=y']) {
    const response = await page.request.get(route, { maxRedirects: 0 })
    expect(response.status(), route).toBe(404)
  }
  const me = await (await page.request.get('/api/me')).json()
  expect(me).not.toHaveProperty('github')

  // Its settings are unknown now, not silently accepted.
  await page.getByLabel('账号', { exact: true }).fill('admin')
  await page.getByLabel('密码', { exact: true }).fill(PASSWORD)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByRole('heading', { name: '节点', exact: true })).toBeVisible()
  for (const key of ['github_client_id', 'github_client_secret', 'github_allowed_users']) {
    const response = await page.request.put('/api/settings', { data: { [key]: 'x' } })
    expect(response.status(), key).toBe(400)
  }
  const settings = await (await page.request.get('/api/settings')).json()
  expect(Object.keys(settings).filter((key) => key.startsWith('github'))).toEqual([])

  // The security page opens on the account form, with the sessions after it.
  await navigateAdmin(page, '安全')
  await expect(page.locator('main h2')).toHaveText(['账号与密码', '登录会话'])
  await expect(page.locator('main')).not.toContainText(/github/i)
})

test('a failed session list says so in its card and recovers on retry', async ({ page }) => {
  await signIn(page)
  let requests = 0
  await page.route('**/api/sessions', (route) => ++requests === 1
    ? route.fulfill({ status: 503, body: 'Temporary sessions failure' })
    : route.continue())
  await navigateAdmin(page, '安全')

  const card = page.locator('section.card', { has: page.getByRole('heading', { name: '登录会话' }) })
  const alert = card.getByRole('alert')
  await expect(alert).toContainText('暂时无法加载登录会话')
  await expect(alert).toContainText('暂时无法确认其他设备的登录状态。')
  // The rest of the page is not held hostage by the list.
  await expect(page.getByRole('heading', { name: '账号与密码' })).toBeVisible()

  await card.getByRole('button', { name: '重试', exact: true }).click()
  await expect(alert).toHaveCount(0)
  await expect(card.getByText('当前设备', { exact: true })).toBeVisible()
})

test('leaving the data section stops an unfinished restore', async ({ page }) => {
  await signIn(page)

  // Hold every chunk so the upload is still running when the operator leaves.
  const chunks = []
  let release
  const held = new Promise((resolve) => { release = resolve })
  await page.route('**/api/db/restore?**', async (route) => {
    chunks.push(new URL(route.request().url()).searchParams.get('offset'))
    await held
    await route.continue().catch(() => {})
  })

  await navigateAdmin(page, '数据')
  // Two chunks' worth, so the first is not the final one and stays abortable.
  const size = 5 * 1024 * 1024
  await page.locator('input[type=file]').setInputFiles({
    name: 'romi-backup.tar.gz', mimeType: 'application/gzip', buffer: Buffer.alloc(size, 1),
  })
  await page.getByLabel('当前密码', { exact: true }).fill(PASSWORD)
  await page.getByRole('checkbox', { name: '我已保留当前数据的备份', exact: true }).check()
  await page.getByRole('button', { name: '确认恢复', exact: true }).click()
  await expect.poll(() => chunks.length).toBe(1)

  // Back, not the sidebar: the confirmation is modal, so the way out of the
  // section mid-upload is the browser's own history, which unmounts it without
  // passing through the dialog's cancel.
  await page.goBack()
  await expect(page).toHaveURL(/\/admin\/nodes$/)
  await expect(page.getByText('已取消，数据库没有改动')).toBeVisible()
  release()

  // No further chunk went out, and the page did not reload itself out from under
  // the section the operator moved to.
  await page.waitForTimeout(1_500)
  expect(chunks).toEqual(['0'])
  await expect(page).toHaveURL(/\/admin\/nodes$/)
  await expect(page.getByRole('heading', { name: '节点', exact: true })).toBeVisible()
})

test('a zoomed latency chart stays zoomed across a refresh', async ({ page, hub }) => {
  const id = await hub.node('缩放节点', true)
  await signIn(page)
  await page.clock.install()

  // Synthetic history, because nothing in a test Hub produces probe samples. Each
  // answer rolls the window one minute forward, as the minute refresh does.
  let calls = 0
  await page.route(`**/api/nodes/${id}/metrics?**`, async (route) => {
    const end = Math.floor(Date.now() / 60_000) * 60 + calls * 60
    calls += 1
    const ping = Array.from({ length: 120 }, (_, i) => ({
      task_id: 1, ts: end - (119 - i) * 60, latency: 20 + (i % 7),
    }))
    await route.fulfill({ json: { metrics: [], ping, probes: { 1: '主站' } } })
  })

  await page.goto(`/admin/node/${id}`)
  await page.getByRole('tab', { name: '监测' }).click()
  const plot = page.locator('.chart-plot').first()
  await expect(plot).toBeVisible()
  await expect(plot.locator('.chart-svg')).toBeVisible()
  await plot.scrollIntoViewIfNeeded()
  const box = await plot.boundingBox()
  await page.mouse.move(box.x + box.width * 0.3, box.y + 50)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.7, box.y + 50, { steps: 8 })
  await page.mouse.up()
  const note = page.locator('.zoom-note')
  await expect(note).toBeVisible()
  const zoomed = await note.locator('.num').textContent()

  // Refresh with a window that has rolled forward.
  const served = calls
  await page.clock.fastForward(61_000)
  await expect.poll(() => calls).toBe(served + 1)
  await expect(note.locator('.num')).toHaveText(zoomed)
})

test('a node page in the panel has one h1, reached from the row and left by the back link', async ({ page, hub }, testInfo) => {
  const id = await hub.node('单标题节点', true)
  await signIn(page)
  // The bar names the section and counts the fleet beside it.
  await expect(page.locator('h1')).toHaveText(['节点'])
  await expect(page.locator('.admin-title .count-badge')).toHaveText('1')

  // Each row has its own way to the node's page, next to the settings button,
  // which is its icon alone where a pointer can show its name.
  const manage = page.getByRole('button', { name: '管理 单标题节点', exact: true })
  await expect(manage).toBeVisible()
  await expect(manage.locator('.btn-label')).toBeVisible({ visible: testInfo.project.name === 'mobile' })
  const detail = page.getByRole('link', { name: '单标题节点 详情', exact: true })
  await expect(detail).toHaveText('详情')
  await expect(detail).toHaveAttribute('href', `/admin/node/${id}`)
  await detail.click()
  await expect(page).toHaveURL(new RegExp(`/admin/node/${id}$`))

  // The node's name is the page's only h1; the bar keeps the section's name
  // as plain text.
  await expect(page.locator('h1')).toHaveText(['单标题节点'])
  const title = page.locator('.admin-title-text')
  await expect(title).toHaveText('节点')
  expect(await title.evaluate((el) => el.tagName)).toBe('P')
  // In the document at every width: a phone keeps the sidebar out of sight.
  await expect(page.locator('.sidebar .side-nav [aria-current="page"]')).toHaveText(/^节点/)

  await page.getByRole('link', { name: '全部节点', exact: true }).click()
  await expect(page).toHaveURL(/\/admin\/nodes$/)
  await expect(page.locator('h1')).toHaveText(['节点'])
})

test('the admin detail records live pushes into its four sparklines', async ({ page, hub }) => {
  const id = await hub.node('实时详情', true)
  await signIn(page)
  const m = { uptime: 100, cpu: 25, load: [0.1, 0.2, 0.3], mem_total: 1024, mem_used: 512,
    swap_total: 0, swap_used: 0, disk_total: 2048, disk_used: 1024, net_rx: 10, net_tx: 20,
    total_rx: 100, total_tx: 200, month_rx: 50, month_tx: 100, tcp: 3, udp: 4, procs: 20 }
  await page.route('**/api/nodes', async route => {
    const response = await route.fetch()
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, nodes: body.nodes.map(n => ({ ...n, online: true, metrics: m })) } })
  })
  await page.routeWebSocket(/\/api\/ws(\?|$)/, ws => {
    const server = ws.connectToServer()
    let tick = 0
    const whole = wholeFrames()
    server.onMessage(message => {
      const body = whole(message)
      tick++
      ws.send(JSON.stringify({ ...body, nodes: body.nodes.map(n => ({ ...n, online: true, metrics: { ...m, cpu: m.cpu + tick } })) }))
    })
  })
  await page.goto(`/admin/node/${id}`)
  // Four levels with meters; download, upload, connections and processes
  // with their last three minutes.
  await expect(page.locator('.readings .reading')).toHaveCount(8)
  await expect(page.locator('.readings .spark .spark-line')).toHaveCount(4)
  await expect(page.locator('.readings .spark.is-idle')).toHaveCount(0)
})

test('a blocked stream with the poll still answering reads as refreshing, not disconnected', async ({ page, hub }) => {
  await hub.node('轮询节点', true)
  // The stream never opens, as behind a proxy that refuses the upgrade; the
  // list requests are untouched.
  await page.routeWebSocket(/\/api\/ws(\?|$)/, ws => ws.close())
  await signIn(page)
  const bar = page.locator('.toolbar-end .live')
  await expect(bar).toHaveAttribute('data-live', 'poll', { timeout: 15_000 })
  await expect(bar).toHaveText(/^每 5 秒刷新· \d{2}:\d{2}:\d{2}$/)
  await expect(page.locator('.sidebar .side-account .live')).toHaveText('每 5 秒刷新')
  await expect(page.locator('main .notice').filter({ hasText: '实时连接不可用，页面改为每 5 秒刷新一次' })).toBeVisible()
  await expect(page.getByRole('link', { name: '轮询节点', exact: true })).toBeVisible()
})

test('the panel stops calling itself live while its stream is down', async ({ page, hub }) => {
  await hub.node('断线节点', true)
  const streams = []
  await page.routeWebSocket(/\/api\/ws(\?|$)/, ws => {
    const stream = { ws, frames: 0 }
    streams.push(stream)
    const server = ws.connectToServer()
    server.onMessage(message => { stream.frames++; ws.send(message) })
  })
  await signIn(page)
  // The notice says where the data stopped, to the second.
  const notice = page.locator('main .notice').filter({ hasText: /^实时连接已断开，数据停在 \d{2}:\d{2}:\d{2}，正在重连。$/ })
  // The same badge as the status page, in the account line and the toolbar.
  // A phone keeps the sidebar out of sight, so its badge is read by attribute
  // and text rather than by visibility.
  const side = page.locator('.sidebar .side-account .live')
  const bar = page.locator('.toolbar-end .live')
  // The stream opened before sign-in was refused; wait for the signed-in one.
  await expect.poll(() => streams.some(s => s.frames > 0)).toBe(true)
  await expect(side).toHaveAttribute('data-live', 'true')
  await expect(side).toHaveText('实时')
  await expect(bar).toHaveAttribute('data-live', 'true')
  await expect(bar).toHaveText(/^实时· \d{2}:\d{2}:\d{2}$/)
  await expect(notice).toHaveCount(0)
  await expect(page.locator('.table-card')).not.toHaveClass(/is-stale/)

  // Only the stream drops; /api/nodes keeps answering through the fallback poll.
  // A copy: a reconnect during the loop adds a stream that must stay open.
  for (const { ws } of streams.slice()) await ws.close()
  const dropped = streams.length
  await expect(notice).toBeVisible()
  await expect(side).toHaveAttribute('data-live', 'false')
  await expect(side).toHaveText('已断开')
  await expect(bar).toHaveAttribute('data-live', 'false')
  await expect(bar).toHaveText(/^已断开 · \d{2}:\d{2}:\d{2}$/)
  // Only the table's graphics fade; the list itself stays.
  await expect(page.locator('.table-card')).toHaveClass(/is-stale/)
  await expect(page.getByRole('link', { name: '断线节点', exact: true })).toBeVisible()

  await expect.poll(() => streams.slice(dropped).some(s => s.frames > 0), { timeout: 15_000 }).toBe(true)
  await expect(notice).toHaveCount(0)
  await expect(side).toHaveAttribute('data-live', 'true')
  await expect(bar).toHaveAttribute('data-live', 'true')
  await expect(page.locator('.table-card')).not.toHaveClass(/is-stale/)
})
