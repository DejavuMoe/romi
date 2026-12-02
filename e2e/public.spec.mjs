import { test, expect } from './fixtures.mjs'

test.beforeEach(async ({ hub }) => {
  await hub.request('/api/settings', { method: 'PUT', body: { public_page: 'on', site_name: 'E2E' } })
})

test('anonymous visitors see public nodes only, including direct links', async ({ page, hub }) => {
  const publicId = await hub.node('Public E2E node', true)
  const privateId = await hub.node('Private E2E node')
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Public E2E node' })).toBeVisible()
  await expect(page.getByText('Private E2E node')).toHaveCount(0)
  const response = await page.request.get('/api/nodes')
  const body = await response.json()
  expect(body.admin).toBe(false)
  expect(body.nodes.map((node) => node.id)).toEqual([publicId])
  for (const node of body.nodes) {
    // Even a regression must not print an exposed credential in the report.
    expect(Object.hasOwn(node, 'token')).toBe(false)
    expect(Object.hasOwn(node, 'token_hash')).toBe(false)
  }
  await page.goto(`/node/${privateId}`)
  await expect(page.getByText('节点不存在', { exact: true })).toBeVisible()
  await expect(page.getByText('Private E2E node')).toHaveCount(0)
})

test('public cards keep their resource meters and fill the grid at responsive widths', async ({ page, hub }) => {
  for (const name of ['Tokyo', 'Singapore', 'Frankfurt']) await hub.node(name, true)
  for (const theme of ['light', 'dark']) {
    await page.goto('/')
    await page.evaluate(value => localStorage.setItem('theme', value), theme)
    await page.reload()
    await expect(page.getByRole('link', { name: 'Tokyo', exact: true })).toBeVisible()
    for (const width of [320, 390, 818, 1601]) {
      await page.setViewportSize({ width, height: 900 })
      const layout = await page.evaluate(() => {
        const grid = document.querySelector('.card-grid')
        const cards = [...grid.children]
        const rows = {}
        for (const card of cards) (rows[Math.round(card.getBoundingClientRect().top)] ||= []).push(card.getBoundingClientRect().width)
        return {
          overflow: document.documentElement.scrollWidth > innerWidth,
          grid: grid.getBoundingClientRect().width,
          gap: parseFloat(getComputedStyle(grid).columnGap),
          perRow: Object.values(rows).map((widths) => widths.length),
          widths: new Set(cards.map((card) => Math.round(card.getBoundingClientRect().width))).size,
          meters: [...document.querySelectorAll('.nc-meters .meter')].map(el => ({ tone: el.dataset.tone, width: el.querySelector('.meter-fill').getBoundingClientRect().width })),
        }
      })
      expect(layout.overflow).toBe(false)
      // As many 320px columns as fit, all of one width; three cards at most.
      const fit = Math.max(1, Math.floor((layout.grid + layout.gap) / (320 + layout.gap)))
      expect(layout.perRow[0]).toBe(Math.min(3, fit))
      expect(layout.widths).toBe(1)
      // Nodes that have not reported draw empty, neutral meters.
      expect(layout.meters).toHaveLength(9)
      expect(layout.meters.every(m => m.tone === 'unknown' && m.width === 0)).toBe(true)
    }
    await page.getByRole('link', { name: 'Tokyo', exact: true }).focus()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('heading', { name: 'Tokyo', level: 1 })).toBeVisible()
    await page.getByRole('link', { name: '全部节点', exact: true }).click()
    await expect(page.getByRole('heading', { name: '节点状态', exact: true })).toBeVisible()
  }
})

test('node deep links, reload and browser history preserve navigation', async ({ page, hub }) => {
  const id = await hub.node('Linked E2E node', true)
  await page.goto(`/node/${id}`)
  await expect(page.getByRole('heading', { name: 'Linked E2E node', level: 1 })).toBeVisible()
  await page.reload()
  await expect(page).toHaveTitle('Linked E2E node · E2E')
  await page.getByRole('link', { name: 'E2E', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Linked E2E node', level: 3 })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/node/${id}$`))
  await expect(page.getByRole('heading', { name: 'Linked E2E node', level: 1 })).toBeVisible()
  await page.goForward()
  await expect(page.getByRole('heading', { name: 'Linked E2E node', level: 3 })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

function history() {
  const now = Math.floor(Date.now() / 60_000) * 60
  return {
    metrics: Array.from({ length: 3 }, (_, i) => ({
      ts: now - (2 - i) * 60, cpu: 10 + i, mem_used: 1024, disk_used: 2048, net_rx: 100, net_tx: 200,
    })),
    ping: [], probes: {}, loss: {},
  }
}

test('history retries initial errors and retains the plot after a refresh error', async ({ page, hub }) => {
  const id = await hub.node('History E2E node', true)
  await page.clock.install()
  let requests = 0
  await page.route(`**/api/nodes/${id}/metrics?*`, (route) => ++requests % 2
    ? route.fulfill({ status: 503, body: 'Temporary history failure' })
    : route.fulfill({ json: history() }))
  await page.goto(`/node/${id}`)
  await expect(page.getByRole('alert')).toContainText('Temporary history failure')
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.locator('.chart-plot').first()).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.clock.fastForward(61_000)
  await expect(page.getByRole('alert')).toContainText('当前显示上次成功读取的数据')
  await expect(page.locator('.chart-plot').first()).toBeVisible()
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(requests).toBe(4)
})

test('history polling waits for responses and stops after leaving the detail page', async ({ page, hub }) => {
  const id = await hub.node('Polling E2E node', true)
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now() + 1000))
  let requests = 0
  let first
  await page.route(`**/api/nodes/${id}/metrics?*`, async (route) => {
    if (++requests === 1) first = route
    else await route.fulfill({ json: history() })
  })
  await page.goto(`/node/${id}`)
  await expect.poll(() => requests).toBe(1)
  await page.clock.fastForward(180_000)
  expect(requests).toBe(1)
  await expect(page.getByRole('status', { name: '正在加载' })).toBeVisible()
  await first.fulfill({ json: { metrics: [], ping: [], probes: {}, loss: {} } })
  await expect(page.getByText('暂无历史数据').first()).toBeVisible()
  await page.clock.fastForward(60_000)
  await expect(page.locator('.chart-plot').first()).toBeVisible()
  expect(requests).toBe(2)
  await page.getByRole('link', { name: 'E2E', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Polling E2E node', level: 3 })).toBeVisible()
  await page.clock.fastForward(120_000)
  expect(requests).toBe(2)
})

test('every history tab that names a panel names one in the document', async ({ page, hub }) => {
  const id = await hub.node('Tabs E2E node', true)
  await page.route(`**/api/nodes/${id}/metrics?*`, (route) => route.fulfill({ json: history() }))
  await page.goto(`/node/${id}`)
  const tabs = page.getByRole('tablist', { name: '历史类型', exact: true }).getByRole('tab')
  await expect(tabs).toHaveCount(3)
  for (const name of ['流量', '监测', '资源']) {
    await tabs.filter({ hasText: name }).click()
    const links = await page.locator('[role="tab"]').evaluateAll((all) => all.map((tab) => ({
      selected: tab.getAttribute('aria-selected') === 'true',
      controls: tab.getAttribute('aria-controls'),
      present: !!tab.getAttribute('aria-controls') && !!document.getElementById(tab.getAttribute('aria-controls')),
    })))
    expect(links.filter((l) => l.controls && !l.present), `dangling aria-controls after ${name}`).toEqual([])
    expect(links.filter((l) => l.selected).every((l) => l.present)).toBe(true)
  }
})
