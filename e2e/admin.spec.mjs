import { test, expect, signIn, navigateAdmin, PASSWORD } from './fixtures.mjs'

test('login, logout and anonymous access use real sessions', async ({ page }) => {
  await signIn(page)
  const menu = page.getByRole('button', { name: '打开导航', exact: true })
  if (await menu.isVisible()) await menu.click()
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  // Signing out on purpose needs no explanation on the card.
  await expect(page.locator('.login-card .notice')).toHaveCount(0)
  const response = await page.request.get('/api/settings')
  expect(response.status()).toBe(401)
})

test('revoking the current session returns an open panel to login', async ({ page }) => {
  await signIn(page)
  expect((await page.request.post('/api/auth/logout')).ok()).toBeTruthy()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: '后台导航' })).toHaveCount(0)
})

test('a session that ended elsewhere is explained on the login card, once', async ({ page }) => {
  await signIn(page)
  expect((await page.request.post('/api/auth/logout')).ok()).toBeTruthy()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  // A reason, not a refusal: an informational notice above the fields, with
  // the error line under them left empty.
  const notice = page.locator('.login-card .notice')
  await expect(notice).toHaveText('登录已失效，请重新登录')
  await expect(notice).toHaveAttribute('data-tone', 'info')
  await expect(notice).not.toHaveAttribute('role', 'alert')
  await expect(page.locator('.login-error')).toHaveText('')

  // It belongs to that one ending: a reload starts a card with nothing to explain.
  await page.reload()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await expect(notice).toHaveCount(0)
  await signIn(page)
  await expect(page.locator('.notice').filter({ hasText: '登录已失效' })).toHaveCount(0)
})

test('a locked-out sign-in says how long the lockout lasts', async ({ page, hub }) => {
  // Five wrong passwords from this address lock it out; the Hub then answers
  // without checking, whether the next password is right or not.
  for (let attempt = 0; attempt < 5; attempt++) {
    await expect(hub.request('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'wrong' } }))
      .rejects.toThrow(/HTTP 401/)
  }
  await page.goto('/admin/')
  await page.getByLabel('账号', { exact: true }).fill('admin')
  await page.getByLabel('密码', { exact: true }).fill(PASSWORD)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.locator('.login-error')).toHaveText('尝试次数过多，请 15 分钟后再试')
  await expect(page.locator('.login-error')).toHaveAttribute('role', 'alert')
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: '后台导航' })).toHaveCount(0)
})

// Each with something only the loaded section shows, and what it says when it cannot load.
for (const [section, role, loaded, failed] of [
  ['设置', 'heading', '站点', '暂时无法加载设置'], ['通知', 'heading', '提醒规则', '暂时无法加载通知'],
  ['安全', 'button', '保存', '暂时无法加载安全'],
]) {
  test(`${section} recovers from a failed settings request`, async ({ page }) => {
    await signIn(page)
    let requests = 0
    await page.route('**/api/settings', (route) => ++requests === 1
      ? route.fulfill({ status: 503, body: 'Temporary settings failure' })
      : route.continue())
    await navigateAdmin(page, section)
    await expect(page.getByRole('alert')).toContainText('Temporary settings failure')
    await expect(page.getByRole('alert')).toContainText(failed)
    await expect(page.getByRole(role, { name: loaded, exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.getByRole(role, { name: loaded, exact: true })).toBeVisible()
    await expect(page.getByRole('alert').filter({ hasText: 'Temporary settings failure' })).toHaveCount(0)
    expect(requests).toBe(2)
  })
}

test('saving settings survives a page reload', async ({ page }) => {
  await signIn(page)
  await navigateAdmin(page, '设置')
  await page.getByLabel('站点名称', { exact: true }).fill('Saved E2E site')
  await page.getByRole('region', { name: '站点', exact: true }).getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByText('站点设置已保存', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByLabel('站点名称', { exact: true })).toHaveValue('Saved E2E site')
  await expect(page).toHaveTitle('Saved E2E site · 管理')
})

test('a failed probe list is not presented as an empty list', async ({ page }) => {
  await signIn(page)
  let requests = 0
  await page.route('**/api/ping-tasks', (route) => ++requests === 1
    ? route.fulfill({ status: 503, body: 'Temporary probe failure' })
    : route.continue())
  await navigateAdmin(page, '监测')
  await expect(page.getByRole('alert')).toContainText('Temporary probe failure')
  await expect(page.getByRole('alert')).toContainText('暂时无法加载监测')
  await expect(page.getByText(/还没有监测任务/)).toHaveCount(0)
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await expect(page.getByText(/还没有监测任务/)).toBeVisible()
  expect(requests).toBe(2)
})

for (const [section, endpoint, heading] of [['数据', 'db', '数据库']]) {
  test(`${section} shows loading failures and retries the real resource`, async ({ page }) => {
    await signIn(page)
    let requests = 0
    await page.route(`**/api/${endpoint}`, route => ++requests === 1
      ? route.fulfill({ status: 503, body: 'Temporary resource failure' }) : route.continue())
    await navigateAdmin(page, section)
    await expect(page.getByRole('alert')).toContainText('Temporary resource failure')
    await expect(page.getByRole('alert')).toContainText('暂时无法加载数据')
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
    await expect(page.getByRole('alert').filter({ hasText: 'Temporary resource failure' })).toHaveCount(0)
    if (section === '数据') await expect(page.locator('input[type="file"]')).toHaveAttribute('accept', /\.gz/)
    expect(requests).toBe(2)
  })
}


test('v7 node settings, card navigation and maintenance persist through real APIs', async ({page,hub})=>{
  const id=await hub.node('V7 settings',true)
  await signIn(page)
  await page.setViewportSize({width:320,height:831})
  await expect(page.getByRole('button',{name:'卡片',exact:true})).toHaveCount(0)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
  await page.getByRole('button',{name:'管理 V7 settings',exact:true}).click()
  await page.getByRole('button',{name:'编辑设置',exact:true}).click()
  await expect(page.getByText('公开显示',{exact:true})).toHaveCount(0)
  await page.getByLabel('展示优先级',{exact:true}).fill('-1')
  await expect(page.getByLabel('展示优先级',{exact:true})).toHaveAttribute('aria-invalid','true')
  await expect(page.getByRole('button',{name:'保存',exact:true})).toBeDisabled()
  await page.getByLabel('展示优先级',{exact:true}).fill('123')
  await page.getByLabel('可用带宽',{exact:true}).fill('500')
  await page.getByRole('button',{name:'保存',exact:true}).click()
  await expect(page.getByText('节点已保存',{exact:true})).toBeVisible()
  await page.keyboard.press('Escape')
  const saved=(await hub.request('/api/nodes')).nodes.find(n=>n.id===id)
  expect(saved.priority).toBe(123);expect(saved.bandwidth_up).toBe(500);expect(saved.bandwidth_down).toBe(500)
  await page.getByRole('link',{name:'V7 settings',exact:true}).click()
  await expect(page.locator('main').getByRole('heading',{name:'V7 settings',exact:true})).toBeVisible()
  await expect(page.locator('.readings .reading')).toHaveCount(8)
  await expect(page.locator('.readings').getByText('待上报',{exact:true})).toHaveCount(8)
  const controls=()=>page.locator('.history-bar').evaluate(el=>({y:el.getBoundingClientRect().top+scrollY,height:el.getBoundingClientRect().height,range:el.querySelector('[aria-label="时间范围"]').getBoundingClientRect().x}))
  const before=await controls()
  for (const name of ['监测','流量','资源']) {await page.getByRole('tab',{name,exact:true}).click();expect(await controls()).toEqual(before)}
  await page.getByRole('link',{name:'全部节点',exact:true}).click()
  await expect(page.getByRole('table',{name:'节点列表',exact:true})).toBeVisible()
  await navigateAdmin(page,'数据')
  const schedule=page.getByRole('combobox',{name:'自动维护周期',exact:true})
  await expect(schedule).toHaveText('关闭')
  await schedule.click()
  await page.getByRole('listbox').getByRole('option',{name:'每 7 天',exact:true}).click()
  await expect(schedule).toHaveText('每 7 天')
  await page.getByRole('region',{name:'维护',exact:true}).getByRole('button',{name:'保存',exact:true}).click()
  await expect.poll(async()=>(await hub.request('/api/settings')).maintenance_days).toBe('7')
  await page.reload()
  await expect(page.getByRole('combobox',{name:'自动维护周期',exact:true})).toHaveText('每 7 天')
})

test('local login requires both the configured account and password',async({page,hub})=>{
  // Renaming the account is a credential change, so it carries the password it
  // is proven with.
  await hub.request('/api/settings',{method:'PUT',body:{admin_username:'operator',current_password:PASSWORD}})
  await page.goto('/admin/')
  await page.getByLabel('账号',{exact:true}).fill('admin')
  await page.getByLabel('密码',{exact:true}).fill(PASSWORD)
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await expect(page.getByRole('alert')).toHaveText('账号或密码不正确')
  await page.getByLabel('账号',{exact:true}).fill('operator')
  await page.getByRole('button',{name:'登录',exact:true}).click()
  await expect(page.getByRole('heading',{name:'节点',exact:true})).toBeVisible()
  await expect(page.getByRole('button',{name:'主题',exact:true})).toHaveCount(0)
})


test('GeoLite state recovers after a transient read failure',async({page})=>{
  await signIn(page)
  let requests=0
  await page.route('**/api/geolite',route=>++requests===1?route.fulfill({status:503,body:'Temporary GeoLite state failure'}):route.continue())
  await navigateAdmin(page,'设置')
  await expect(page.getByRole('alert')).toContainText('Temporary GeoLite state failure')
  await expect(page.getByText('未配置',{exact:true})).toBeVisible()
  await expect(page.getByRole('alert').filter({hasText:'Temporary GeoLite state failure'})).toHaveCount(0)
  expect(requests).toBeGreaterThanOrEqual(2)
})


test('keyboard focus remains visible when the pointer hovers the focused button',async({page})=>{
  await page.goto('/admin/')
  await page.getByLabel('密码',{exact:true}).fill('unused-test-input')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button',{name:'显示密码',exact:true})).toBeFocused()
  await page.keyboard.press('Tab')
  const button=page.getByRole('button',{name:'登录',exact:true})
  await expect(button).toBeFocused()
  await button.hover()
  await expect.poll(()=>button.evaluate(el=>({visible:el.matches(':focus-visible'),outline:getComputedStyle(el).outlineStyle,width:getComputedStyle(el).outlineWidth}))).toEqual({visible:true,outline:'solid',width:'2px'})
})


test('billing rejects invalid amounts and calendar dates without silent correction',async({page,hub})=>{
  const id=await hub.node('Billing validation',true)
  await signIn(page)
  await page.getByRole('button',{name:'管理 Billing validation',exact:true}).click()
  await page.getByRole('button',{name:'账单与流量',exact:true}).click()
  await page.getByLabel('价格',{exact:true}).fill('-1')
  await expect(page.getByRole('alert')).toContainText('非负数')
  await expect(page.getByRole('button',{name:'保存',exact:true})).toBeDisabled()
  await page.getByLabel('价格',{exact:true}).fill('5.25')
  await page.getByLabel('到期日期',{exact:true}).evaluate(el => { el.value = '2027-02-30'; el.dispatchEvent(new Event('input',{bubbles:true})) })
  expect(await page.getByLabel('到期日期',{exact:true}).inputValue()).toBe('')
  await page.getByLabel('到期日期',{exact:true}).fill('2028-02-29')
  await page.getByRole('button',{name:'保存',exact:true}).click()
  await expect(page.getByText('账单与流量已保存',{exact:true})).toBeVisible()
  await page.keyboard.press('Escape')
  const saved=(await hub.request('/api/nodes')).nodes.find(n=>n.id===id)
  expect(saved.price).toBe(5.25);expect(saved.expires_at).toBe('2028-02-29')
})


test('GeoLite polling does not erase a rejected update error',async({page})=>{
  await signIn(page)
  let reads=0
  await page.route('**/api/geolite',route=>{if(route.request().method()==='GET')reads++;return route.continue()})
  await navigateAdmin(page,'设置')
  await page.getByLabel('HTTPS 数据库直链',{exact:true}).fill('https://example.com/country.mmdb#fragment')
  await page.getByRole('button',{name:'下载并更新',exact:true}).click()
  await expect(page.getByRole('alert')).toContainText('HTTPS')
  const before=reads
  await expect.poll(()=>reads).toBeGreaterThan(before)
  await expect(page.getByRole('alert')).toContainText('HTTPS')
})

test('a probe interval is refused on its field, in the approved wording', async ({ page }) => {
  await signIn(page)
  await navigateAdmin(page, '监测')
  await page.getByRole('button', { name: '添加监测', exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('名称', { exact: true }).fill('间隔校验')
  await dialog.getByLabel('目标地址', { exact: true }).fill('192.0.2.1:443')
  const interval = dialog.getByLabel('间隔（秒）', { exact: true })

  // None of these reaches the hub: each is answered on the field itself.
  let posted = 0
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/api/ping-tasks')) posted += 1
  })
  for (const [typed, message] of [['', '请填写此项'], ['4', '不能小于 5'], ['3601', '不能大于 3600'], ['5.5', '请输入非负整数']]) {
    await interval.fill(typed)
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog.getByRole('alert')).toHaveText(message)
    await expect(interval).toHaveAttribute('aria-invalid', 'true')
  }
  expect(posted, 'no refused interval was sent').toBe(0)

  // Correcting it clears the message while typing, and the probe saves.
  await interval.fill('30')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('heading', { name: '间隔校验', exact: true })).toBeVisible()
  expect(posted).toBe(1)
})

// The drawn select: a button that shows the value and a listbox in the top
// layer, driven like the native control it replaced.
test('the drawn select opens, moves and chooses from the keyboard', async ({ page, hub }) => {
  await signIn(page)
  await navigateAdmin(page, '数据')
  const card = page.getByRole('region', { name: '维护', exact: true })
  const schedule = card.getByRole('combobox', { name: '自动维护周期', exact: true })
  const save = card.getByRole('button', { name: '保存', exact: true })
  const list = page.getByRole('listbox')
  const active = list.locator('[role="option"].is-active')
  await expect(schedule).toHaveText('关闭')
  await expect(schedule).toHaveAttribute('aria-expanded', 'false')
  await expect(schedule).toHaveAttribute('aria-haspopup', 'listbox')
  await expect(list).toHaveCount(0)

  // The first arrow opens the list on the current value and moves nothing.
  await schedule.focus()
  await page.keyboard.press('ArrowDown')
  await expect(schedule).toHaveAttribute('aria-expanded', 'true')
  await expect(list.getByRole('option')).toHaveText(['关闭', '每 7 天', '每 30 天', '每 90 天', '每 180 天'])
  await expect(schedule).toHaveAttribute('aria-controls', await list.getAttribute('id'))
  await expect(list.getByRole('option', { selected: true })).toHaveText(['关闭'])
  await expect(active).toHaveText(['关闭'])
  await expect(schedule).toHaveAttribute('aria-activedescendant', await active.getAttribute('id'))

  // Arrows move the active option and wrap; Home and End take the ends. The
  // button keeps the focus throughout, and nothing is chosen yet.
  await page.keyboard.press('ArrowDown')
  await expect(active).toHaveText(['每 7 天'])
  await expect(schedule).toHaveAttribute('aria-activedescendant', await active.getAttribute('id'))
  await page.keyboard.press('End')
  await expect(active).toHaveText(['每 180 天'])
  await page.keyboard.press('ArrowDown')
  await expect(active).toHaveText(['关闭'])
  await page.keyboard.press('ArrowUp')
  await expect(active).toHaveText(['每 180 天'])
  await page.keyboard.press('Home')
  await expect(active).toHaveText(['关闭'])
  await expect(schedule).toBeFocused()
  await expect(schedule).toHaveText('关闭')

  // Escape closes the list and keeps the value.
  await page.keyboard.press('ArrowDown')
  await expect(active).toHaveText(['每 7 天'])
  await page.keyboard.press('Escape')
  await expect(list).toHaveCount(0)
  await expect(schedule).toHaveAttribute('aria-expanded', 'false')
  await expect(schedule).toHaveText('关闭')
  await expect(schedule).toBeFocused()
  await expect(save).toBeDisabled()

  // Enter chooses the active option, closes the list and leaves the focus.
  await page.keyboard.press('ArrowDown')
  await expect(active).toHaveText(['关闭'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(active).toHaveText(['每 30 天'])
  await page.keyboard.press('Enter')
  await expect(list).toHaveCount(0)
  await expect(schedule).toHaveText('每 30 天')
  await expect(schedule).toBeFocused()
  await expect(card.getByText('有未保存的修改', { exact: true })).toBeVisible()

  // The choice is the card's unsaved input: discarded, then made again with
  // the pointer and saved.
  await card.getByRole('button', { name: '放弃', exact: true }).click()
  await expect(schedule).toHaveText('关闭')
  await schedule.click()
  await expect(list.getByRole('option', { selected: true })).toHaveText(['关闭'])
  await list.getByRole('option', { name: '每 30 天', exact: true }).click()
  await expect(list).toHaveCount(0)
  await expect(schedule).toBeFocused()
  await save.click()
  await expect.poll(async () => (await hub.request('/api/settings')).maintenance_days).toBe('30')
  await expect(schedule).toHaveText('每 30 天')
  await expect(save).toBeDisabled()
})

test('a select inside the inspector closes on Escape before the inspector does', async ({ page, hub }) => {
  await hub.node('Select in sheet', true)
  await signIn(page)
  await page.getByRole('button', { name: '管理 Select in sheet', exact: true }).click()
  const inspector = page.getByRole('dialog', { name: 'Select in sheet', exact: true })
  await inspector.getByRole('tab', { name: '账单与流量', exact: true }).click()
  const cycle = inspector.getByRole('combobox', { name: '付款周期', exact: true })
  const list = page.getByRole('listbox')
  const shown = await cycle.innerText()

  await cycle.click()
  await expect(list).toBeVisible()
  // Drawn in the top layer, so the sheet's scrolling body cannot clip it.
  expect(await list.evaluate((el) => el.matches(':popover-open'))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(list).toHaveCount(0)
  await expect(inspector).toBeVisible()
  await expect(cycle).toBeFocused()
  await expect(cycle).toHaveText(shown)

  // With no list open, the same key belongs to the inspector again.
  await page.keyboard.press('Escape')
  await expect(inspector).toHaveCount(0)
})

test('a unit select shows GiB and TiB and submits the stored GB and TB', async ({ page, hub }) => {
  const id = await hub.node('Unit select', true)
  await signIn(page)
  const sent = []
  page.on('request', (request) => {
    if (request.method() === 'PUT' && new URL(request.url()).pathname === `/api/nodes/${id}`) sent.push(request.postDataJSON())
  })
  await page.getByRole('button', { name: '管理 Unit select', exact: true }).click()
  const inspector = page.getByRole('dialog', { name: 'Unit select', exact: true })
  await inspector.getByRole('tab', { name: '账单与流量', exact: true }).click()

  const unit = inspector.getByRole('combobox', { name: '额度单位', exact: true })
  await expect(unit).toHaveText('GiB')
  await unit.click()
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText(['GiB', 'TiB'])
  await page.getByRole('listbox').getByRole('option', { name: 'TiB', exact: true }).click()
  await expect(unit).toHaveText('TiB')
  await inspector.getByLabel('本期流量额度', { exact: true }).fill('2')

  // A first letter typed on the closed control chooses, as on a native select.
  const currency = inspector.getByRole('combobox', { name: '货币', exact: true })
  await expect(currency).toHaveText('USD')
  await currency.focus()
  await page.keyboard.press('j')
  await expect(currency).toHaveText('JPY')
  await expect(page.getByRole('listbox')).toHaveCount(0)

  await inspector.getByRole('button', { name: '保存', exact: true }).click()
  await expect(page.getByText('账单与流量已保存', { exact: true })).toBeVisible()
  // The wire and the store keep the unit's own value, counted in powers of 1024.
  expect(sent).toEqual([{ currency: 'JPY', traffic_unit: 'TB', traffic_limit: 2 * 1024 ** 4 }])
  const saved = (await hub.request('/api/nodes')).nodes.find((n) => n.id === id)
  expect(saved.traffic_unit).toBe('TB')
  expect(saved.traffic_limit).toBe(2 * 1024 ** 4)
  expect(saved.currency).toBe('JPY')

  await page.reload()
  await page.getByRole('button', { name: '管理 Unit select', exact: true }).click()
  await inspector.getByRole('tab', { name: '账单与流量', exact: true }).click()
  await expect(unit).toHaveText('TiB')
  await expect(inspector.getByLabel('本期流量额度', { exact: true })).toHaveValue('2')
})

// Where a control sits inside its form, so a scroll between two readings is
// not mistaken for a shift.
const placed = (control) => control.evaluate((el) => {
  const box = el.getBoundingClientRect()
  const frame = el.closest('form').getBoundingClientRect()
  return [box.left - frame.left, box.top - frame.top, box.width, box.height].map((v) => Math.round(v * 100) / 100)
})
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations()
  .filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))))

test('a field error takes its reserved line and moves nothing below it', async ({ page, hub }) => {
  await hub.node('Steady form', true)

  // The login card: both fields refuse at once, and the card keeps its size.
  await page.goto('/admin/')
  const password = page.getByLabel('密码', { exact: true })
  const submit = page.getByRole('button', { name: '登录', exact: true })
  await expect(submit).toBeVisible()
  await settled(page)
  const card = () => page.locator('.login-card').boundingBox()
  const before = { card: await card(), password: await placed(password), submit: await placed(submit) }
  await submit.click()
  await expect(page.getByRole('alert').filter({ hasText: '请填写账号' })).toBeVisible()
  await expect(page.getByRole('alert').filter({ hasText: '请填写密码' })).toBeVisible()
  expect({ card: await card(), password: await placed(password), submit: await placed(submit) }).toEqual(before)

  // A node form: an error with no hint to replace still has its line.
  await signIn(page)
  await page.getByRole('button', { name: '管理 Steady form', exact: true }).click()
  const inspector = page.getByRole('dialog', { name: 'Steady form', exact: true })
  await inspector.getByRole('tab', { name: '设置', exact: true }).click()
  const name = inspector.getByLabel('名称', { exact: true })
  const priority = inspector.getByLabel('展示优先级', { exact: true })
  const below = [inspector.getByLabel('备注'), priority, inspector.getByLabel('可用带宽', { exact: true }), inspector.getByRole('button', { name: '保存', exact: true })]
  await expect(name).toHaveValue('Steady form')
  await settled(page)
  const read = () => Promise.all(below.map(placed))
  const steady = await read()
  await name.fill('')
  await expect(inspector.getByRole('alert').filter({ hasText: '请填写节点名称' })).toBeVisible()
  expect(await read()).toEqual(steady)
  // And one whose hint the error replaces.
  await priority.fill('-1')
  await expect(priority).toHaveAttribute('aria-invalid', 'true')
  await expect(inspector.getByRole('alert')).toHaveCount(2)
  expect(await read()).toEqual(steady)
})
