import { test, expect } from './fixtures.mjs'
import { readFile } from 'node:fs/promises'

// Tokens are shown in these flows. Failure screenshots must not capture them.
test.use({ screenshot: 'off' })

async function securePanel(page, hub) {
  const version = (await readFile(new URL('../VERSION', import.meta.url), 'utf8')).trim()
  const online = new Set()
  const timers = []
  // A loopback trusted proxy makes the browser origin secure without an external
  // domain. Only distribution availability and Agent reports are UI fixtures;
  // authentication, node creation, settings and registration reach the real Hub.
  await page.route('https://romi.test/**', async route => {
    const url = new URL(route.request().url())
    // A request still in flight when the test ends has nobody left to answer,
    // whether the test ends while it is fetched or while it is answered. A
    // request the page still waits for would fail the test's own assertions.
    const response = await route.fetch({ url: hub.url + url.pathname + url.search,
      headers: { ...await route.request().allHeaders(), host: 'romi.test', 'x-forwarded-proto': 'https' } }).catch(() => null)
    if (!response) return
    const answer = url.pathname === '/api/me'
      ? { response, json: { ...await response.json().catch(() => ({})),
          site: 'https://romi.test', can_provision: true, distribution: { version, architecture: 'x86_64' } } }
      : { response }
    await route.fulfill(answer).catch(() => {})
  })
  await page.routeWebSocket(/^wss:\/\/romi\.test\/api\/ws(\?|$)/, ws => {
    const push = async () => {
      try {
        const body = await hub.request('/api/nodes')
        const now = Math.floor(Date.now() / 1000)
        body.nodes = body.nodes.map(node => !online.has(node.id) ? node : { ...node, online: true, last_seen: now,
          online_since: now - 10, cpu_cores: 2, mem_total: 1024, disk_total: 2048, agent_version: version,
          metrics: { uptime: 100, cpu: 25, load: [0.1, 0.2, 0.3], mem_total: 1024, mem_used: 512,
            swap_total: 0, swap_used: 0, disk_total: 2048, disk_used: 1024, net_rx: 10, net_tx: 20,
            total_rx: 100, total_tx: 200, month_rx: 50, month_tx: 100, tcp: 3, udp: 4, procs: 20 } })
        ws.send(JSON.stringify(body))
      } catch { /* The disposable Hub closes after the test. */ }
    }
    void push()
    const timer = setInterval(push, 500)
    timer.unref()
    timers.push(timer)
    ws.onClose(() => clearInterval(timer))
  })
  await page.goto('https://romi.test/admin/')
  await page.getByLabel('账号', { exact: true }).fill('admin')
  await page.getByLabel('密码', { exact: true }).fill('romi-e2e-only-password')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.locator('.admin-title h1')).toHaveText('节点')
  return { online, close: () => timers.forEach(clearInterval) }
}

test('the three-step add flow creates one node and waits for its first report', async ({ page, hub }) => {
  const panel = await securePanel(page, hub)
  try {
    await page.getByRole('button', { name: '添加节点', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('名称', { exact: true }).fill('New edge')
    await dialog.getByRole('button', { name: '添加', exact: true }).click()
    await expect(dialog.getByText('等待 Agent 首次上报', { exact: true })).toBeVisible()
    const nodes = (await hub.request('/api/nodes')).nodes
    expect(nodes).toHaveLength(1)
    expect(nodes[0].name).toBe('New edge')
    expect(nodes[0].public).toBe(true)
    await expect(dialog.getByRole('button', { name: '查看节点', exact: true })).toHaveCount(0)
    panel.online.add(nodes[0].id)
    await expect(dialog.getByRole('button', { name: '查看节点', exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: '查看节点', exact: true }).click()
    // The panel only manages: the new node opens in its inspector, on the list.
    await expect(page).toHaveURL(/\/admin\/nodes$/)
    await expect(page.getByRole('dialog', { name: 'New edge', exact: true })).toBeVisible()
  } finally { panel.close() }
})

test('registration lists only nodes added after the window opened and survives reload', async ({ page, hub }) => {
  await hub.node('Before window')
  const panel = await securePanel(page, hub)
  try {
    await page.getByRole('button', { name: '批量注册', exact: true }).click()
    const dialog = page.getByRole('dialog')
    // Registered nodes are named by the Hub, not after their hostname.
    await expect(dialog.getByText(/新节点默认公开，名称为随机的 node-xxxxxx，可在节点设置中修改；/)).toBeVisible()
    await dialog.getByRole('button', { name: '开启一小时窗口', exact: true }).click()
    await expect(dialog.getByText('等待节点注册', { exact: true })).toBeVisible()
    await hub.node('Joined window')
    const window = await hub.request('/api/settings')
    const joined = (await hub.request('/api/nodes')).nodes.find(node => node.name === 'Joined window')
    expect(joined.created_at).toBeGreaterThanOrEqual(Number(window.register_until) - 3600)
    await expect(dialog.locator('.registered-list')).toContainText('Joined window')
    await expect(dialog.locator('.registered-list')).not.toContainText('Before window')
    await page.reload()
    await page.getByRole('button', { name: '批量注册', exact: true }).click()
    await expect(dialog.locator('.registered-list')).toContainText('Joined window')
    await dialog.getByRole('button', { name: '立即关闭', exact: true }).click()
    await expect(dialog.getByRole('button', { name: '开启一小时窗口', exact: true })).toBeVisible()
    expect((await hub.request('/api/settings')).register_key).toBe('')
  } finally { panel.close() }
})

test('the registration dialog says how registered nodes are named, in English too', async ({ page, hub }) => {
  const panel = await securePanel(page, hub)
  try {
    await page.getByRole('button', { name: 'English', exact: true }).click()
    await page.getByRole('button', { name: 'Bulk registration', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText(/New nodes are public by default and get a random name, node-xxxxxx, which you can change in the node's settings\./)).toBeVisible()
  } finally { panel.close() }
})

test('the palette jumps to a node, and its inspector has stable tabs and English copy', async ({ page, hub }) => {
  await hub.node('Tokyo edge', true)
  const panel = await securePanel(page, hub)
  try {
    await page.keyboard.press('ControlOrMeta+k')
    const palette = page.getByRole('dialog', { name: '搜索', exact: true })
    await palette.getByRole('combobox').fill('Tokyo')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/admin\/nodes$/)
    const inspector = page.getByRole('dialog', { name: 'Tokyo edge', exact: true })
    // The palette closes as the inspector opens: wait until the sheet is at rest.
    await expect(page.getByRole('dialog', { name: '搜索', exact: true })).toHaveCount(0)
    let opened
    await expect.poll(async () => {
      await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))))
      const [before, after] = [await inspector.boundingBox(), (await page.waitForTimeout(100), await inspector.boundingBox())]
      opened = after
      return JSON.stringify(before) === JSON.stringify(after)
    }).toBe(true)
    for (const name of ['设置', '账单与流量', '安装', '概览']) {
      await inspector.getByRole('tab', { name, exact: true }).click()
      await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))))
      expect(await inspector.boundingBox()).toEqual(opened)
      // Only the shown panel exists, so only its tab may point at one.
      const dangling = await inspector.getByRole('tab').evaluateAll(tabs => tabs
        .map(tab => tab.getAttribute('aria-controls')).filter(id => id && !document.getElementById(id)))
      expect(dangling).toEqual([])
      await expect(inspector.getByRole('tab', { name, exact: true })).toHaveAttribute('aria-controls', /^inspect-panel-/)
    }
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'English', exact: true }).click()
    await page.getByRole('button', { name: 'Manage Tokyo edge', exact: true }).click()
    for (const name of ['Settings', 'Billing and traffic', 'Install', 'Overview']) {
      await inspector.getByRole('tab', { name, exact: true }).click()
      const text = await inspector.innerText()
      expect(text).not.toMatch(/[㐀-鿿]/)
    }
  } finally { panel.close() }
})

test('unsaved inspector edits survive a change of tab, and leaving with them asks first', async ({ page, hub }) => {
  await hub.node('Tokyo edge', true)
  const panel = await securePanel(page, hub)
  try {
    await page.getByRole('button', { name: '管理 Tokyo edge', exact: true }).click()
    const inspector = page.getByRole('dialog', { name: 'Tokyo edge', exact: true })
    await inspector.getByRole('tab', { name: '设置', exact: true }).click()
    const name = inspector.getByLabel('名称', { exact: true })
    await name.fill('Tokyo edge renamed')
    // The tab that holds the edit says so, and still does from another tab.
    const edited = inspector.getByRole('tab', { name: /^设置/ })
    await expect(edited.getByRole('img', { name: '有未保存的修改' })).toBeVisible()
    await inspector.getByRole('tab', { name: '账单与流量', exact: true }).click()
    await expect(name).toBeHidden()
    await edited.click()
    await expect(name).toHaveValue('Tokyo edge renamed')

    await page.keyboard.press('Escape')
    const ask = page.getByRole('dialog', { name: '放弃未保存的修改？', exact: true })
    await expect(ask).toContainText('「设置」里的修改还没有保存')
    await ask.getByRole('button', { name: '取消', exact: true }).click()
    await expect(name).toHaveValue('Tokyo edge renamed')

    await page.keyboard.press('Escape')
    await ask.getByRole('button', { name: '放弃修改', exact: true }).click()
    await expect(inspector).toBeHidden()
    expect((await hub.request('/api/nodes')).nodes.map(node => node.name)).toEqual(['Tokyo edge'])
  } finally { panel.close() }
})

test('leaving in the instant a save is confirmed is not asked about unsaved edits', async ({ page, hub }) => {
  await hub.node('Tokyo edge', true)
  const panel = await securePanel(page, hub)
  try {
    await page.getByRole('button', { name: '管理 Tokyo edge', exact: true }).click()
    const inspector = page.getByRole('dialog', { name: 'Tokyo edge', exact: true })
    await inspector.getByRole('tab', { name: '设置', exact: true }).click()
    await inspector.getByLabel('名称', { exact: true }).fill('Tokyo edge renamed')
    // Escape in the very turn of the page that shows the confirmation: no key
    // a person presses, on however busy a machine, arrives sooner after a save.
    await page.evaluate(() => {
      new MutationObserver((_, observer) => {
        if (![...document.querySelectorAll('.toast')].some(el => el.textContent.includes('节点已保存'))) return
        observer.disconnect()
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      }).observe(document.body, { childList: true, subtree: true })
    })
    await inspector.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.getByText('节点已保存', { exact: true })).toBeVisible()
    // Neither the inspector nor a question about discarding is left open.
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect((await hub.request('/api/nodes')).nodes.map(node => node.name)).toEqual(['Tokyo edge renamed'])
  } finally { panel.close() }
})

test('a billing-only edit leaves unedited byte counters and allowance exact', async ({ page, hub }) => {
  const id = await hub.node('Exact accounting')
  await hub.request('/api/nodes/' + id, { method: 'PUT', body: { traffic_limit: 1234567 } })
  await hub.request('/api/nodes/' + id + '/traffic', { method: 'PUT', body: { total_rx: 9876543, total_tx: 7654321 } })
  const before = (await hub.request('/api/nodes')).nodes.find(node => node.id === id)
  const panel = await securePanel(page, hub)
  try {
    await page.getByRole('button', { name: '管理 Exact accounting', exact: true }).click()
    const inspector = page.getByRole('dialog', { name: 'Exact accounting' })
    await inspector.getByRole('tab', { name: '账单与流量', exact: true }).click()
    await inspector.getByLabel('价格', { exact: true }).fill('5.25')
    await inspector.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(async () => (await hub.request('/api/nodes')).nodes.find(node => node.id === id).price).toBe(5.25)
    const after = (await hub.request('/api/nodes')).nodes.find(node => node.id === id)
    for (const key of ['traffic_limit', 'total_rx', 'total_tx']) expect(after[key], key).toBe(before[key])
  } finally { panel.close() }
})
