import steady from '../scripts/steady.cjs'
import { test, expect, signIn } from './fixtures.mjs'

// A pressed switch stays under the pointer, and a page that loads does not move
// what is already on screen. The same probes measure the prototype
// (designs/romi-next/tools/exercise.cjs, check 9).

const NAMES = ['Tokyo', 'Singapore', 'Frankfurt', 'Los Angeles', 'Amsterdam', 'Seoul', 'San Jose', 'Sydney', 'Standby']

test.beforeEach(async ({ hub }) => {
  await hub.request('/api/settings', { method: 'PUT', body: { public_page: 'on', site_name: 'E2E' } })
})

// Enough nodes that the cards run past the screen and the list does not.
async function fleet(hub) {
  const ids = []
  for (const name of NAMES) ids.push(await hub.node(name, true))
  return ids
}

async function settled(page) {
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))))
}

test('the status page loads without shifting', async ({ page, hub }, testInfo) => {
  // On a wide screen the hero's placeholder is taller than the hero, so the
  // list below moves up when the nodes arrive. Placeholders the size of what
  // they stand for come with the redesigned hero.
  test.fail(testInfo.project.name === 'desktop', 'the hero placeholder is not the size of the hero yet')
  await fleet(hub)
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Tokyo', exact: true })).toBeVisible()
  await settled(page)
  const shifts = await page.evaluate(steady.loadShifts)
  expect(shifts.score, `layout shift while loading: ${shifts.sources.join(', ')}`).toBeLessThan(0.01)
})

test('the status page keeps its switches under the pointer', async ({ page, hub }) => {
  await fleet(hub)
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Tokyo', exact: true })).toBeVisible()
  await settled(page)
  const report = await page.evaluate(steady.pressInPlace, {})
  expect(report.pressed).toBeGreaterThan(0)
  expect(report.failures).toEqual([])
})

test('a node page loads without shifting and its history switches stay under the pointer', async ({ page, hub }) => {
  const [id] = await fleet(hub)
  await page.goto(`/node/${id}`)
  await expect(page.getByRole('heading', { name: 'Tokyo', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '资源' })).toBeVisible()
  await settled(page)
  const shifts = await page.evaluate(steady.loadShifts)
  expect(shifts.score, `layout shift while loading: ${shifts.sources.join(', ')}`).toBeLessThan(0.01)
  const report = await page.evaluate(steady.pressInPlace, {})
  expect(report.pressed).toBeGreaterThan(2)
  expect(report.failures).toEqual([])
})

test('the panel node list and a node page keep their switches under the pointer', async ({ page, hub }) => {
  const [id] = await fleet(hub)
  await signIn(page)
  await expect(page.getByText('Tokyo', { exact: true }).first()).toBeVisible()
  await settled(page)
  const list = await page.evaluate(steady.pressInPlace, {})
  expect(list.pressed).toBeGreaterThan(0)
  expect(list.failures).toEqual([])
  await page.goto(`/admin/node/${id}`)
  await expect(page.getByRole('tab', { name: '资源' })).toBeVisible()
  await settled(page)
  const detail = await page.evaluate(steady.pressInPlace, {})
  expect(detail.failures).toEqual([])
})
