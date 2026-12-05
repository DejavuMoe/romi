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
        // The row is where layout put the card: the cards rise in one after
        // another, so their painted tops differ until the last has arrived.
        for (const card of cards) (rows[card.offsetTop] ||= []).push(card.getBoundingClientRect().width)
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
    await expect(page.getByRole('heading', { name: '节点', exact: true })).toBeVisible()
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

const asTable = (page) => page.getByRole('radiogroup', { name: '历史显示方式', exact: true }).getByRole('radio', { name: '表格', exact: true }).click()

test('the history table says what it lists and shows 120 more rows on request', async ({ page, hub }) => {
  const id = await hub.node('Table E2E node', true)
  // Five hours of minutes: more than the table lists at once, inside its window.
  const now = Math.floor(Date.now() / 60_000) * 60
  const metrics = Array.from({ length: 300 }, (_, i) => ({
    ts: now - (299 - i) * 60, cpu: i % 100, mem_used: 1024, disk_used: 2048, net_rx: 100, net_tx: 200,
  }))
  await page.route(`**/api/nodes/${id}/metrics?*`, (route) => route.fulfill({ json: { metrics, ping: [], probes: {}, loss: {} } }))
  await page.goto(`/node/${id}`)
  await expect(page.locator('.chart-plot').first()).toBeVisible()
  // The hint is about the charts; the table does not carry it.
  await expect(page.locator('.history-hint')).toBeVisible()
  await asTable(page)
  await expect(page.locator('.history-hint')).toHaveCount(0)

  // Named after its tab and range, with the window, the bucket and the row
  // count in the line above it.
  const table = page.getByRole('region', { name: '资源历史 · 24 小时', exact: true })
  const caption = page.locator('.history-caption')
  const rows = table.locator('tbody tr')
  const more = page.getByRole('button', { name: '再显示 120 行', exact: true })
  // The node reports no swap, so the table has no Swap column.
  await expect(table.locator('thead th')).toHaveCount(8)
  await expect(table.locator('thead th').first()).toHaveText('时间')
  await expect(table.locator('thead th').nth(1)).toHaveText('CPU')
  await expect(caption).toHaveText(/^\S.*–.*\S · 每行为 1 分钟 均值 · 共 300 行，显示最新 120 行$/)
  await expect(rows).toHaveCount(120)
  // Newest first, each time a full date and minute.
  await expect(rows.first().locator('th')).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  await expect(rows.first().locator('td').first()).toHaveText('99.0%')
  await expect(rows.nth(1).locator('td').first()).toHaveText('98.0%')

  await more.click()
  await expect(rows).toHaveCount(240)
  await expect(caption).toHaveText(/ · 共 300 行，显示最新 240 行$/)
  await more.click()
  await expect(rows).toHaveCount(300)
  await expect(caption).toHaveText(/ · 每行为 1 分钟 均值 · 共 300 行$/)
  await expect(more).toHaveCount(0)
  await expect(rows.last().locator('td').first()).toHaveText('0.0%')

  // Another tab's table is its own: named for it, and back to the first rows.
  await page.getByRole('tab', { name: '流量', exact: true }).click()
  const traffic = page.getByRole('region', { name: '流量历史 · 24 小时', exact: true })
  await expect(traffic.locator('thead th')).toHaveText(['时间', '网络速率 · 下载', '网络速率 · 上传'])
  await expect(traffic.locator('tbody tr')).toHaveCount(120)
  await expect(more).toBeVisible()
})

test('the latency table lines probes up by time and lists loss beside each', async ({ page, hub }) => {
  const id = await hub.node('Latency table node', true)
  // Synthetic samples, because nothing in a test Hub runs a probe. The second
  // probe has no bucket in the middle minute, one in which every packet timed
  // out, and one with partial loss.
  const end = Math.floor(Date.now() / 60_000) * 60
  const at = (n) => end - (4 - n) * 60
  const ping = [
    ...[0, 1, 2, 3, 4].map((n) => ({ task_id: 1, ts: at(n), latency: 20 + n })),
    { task_id: 2, ts: at(0), latency: 40 },
    { task_id: 2, ts: at(1), latency: 41 },
    { task_id: 2, ts: at(3), latency: null, loss: 100 },
    { task_id: 2, ts: at(4), latency: 8.5, loss: 25 },
  ]
  await page.route(`**/api/nodes/${id}/metrics?*`, (route) => route.fulfill({
    json: { metrics: [], ping, probes: { 1: '主站', 2: '备用' }, loss: { 2: 25 } },
  }))
  await page.goto(`/node/${id}`)
  await page.getByRole('tab', { name: '监测', exact: true }).click()
  await expect(page.locator('.chart-plot')).toHaveCount(2)
  await asTable(page)

  const table = page.getByRole('region', { name: '监测历史 · 6 小时', exact: true })
  await expect(page.locator('.history-caption')).toHaveText(/ · 每行为 1 分钟 中位值 · 共 5 行$/)
  // Two columns a probe, in the order the probes reported.
  await expect(table.locator('thead th')).toHaveText(['时间', '主站 · 延迟', '主站 · 丢包', '备用 · 延迟', '备用 · 丢包'])
  const rows = table.locator('tbody tr')
  await expect(rows).toHaveCount(5)
  // Newest first. A probe is read at the row's own time: where it has no
  // bucket both its cells are empty, and the other probe's row is not shifted.
  const cells = await rows.evaluateAll((all) => all.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent)))
  expect(cells).toEqual([
    ['24 ms', '0%', '8.5 ms', '25%'],
    ['23 ms', '0%', '—', '100%'],
    ['22 ms', '0%', '—', '—'],
    ['21 ms', '0%', '41 ms', '0%'],
    ['20 ms', '0%', '40 ms', '0%'],
  ])
  const marked = (name) => rows.evaluateAll((all, cls) => all.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.classList.contains(cls))), name)
  const no = [false, false, false, false]
  // A missing figure and a loss are marked as such, cell by cell.
  expect(await marked('is-missing')).toEqual([no, [false, false, true, false], [false, false, true, true], no, no])
  expect(await marked('is-loss')).toEqual([[false, false, false, true], [false, false, false, true], no, no, no])
  // The times are distinct minutes, one a row.
  const times = await rows.locator('th').allTextContents()
  expect(new Set(times).size).toBe(5)
  expect([...times].sort().reverse()).toEqual(times)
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
