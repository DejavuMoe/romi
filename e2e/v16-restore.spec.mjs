import { test, expect, signIn, navigateAdmin, PASSWORD } from './fixtures.mjs'

// The v16 restore dialog confirms the current password before anything is
// uploaded. Every request here reaches the disposable real Hub: the password
// check, its lockout and the restore itself. Routes only count or hold requests.

async function openRestore(page, buffer = Buffer.alloc(32, 1)) {
  await navigateAdmin(page, '数据')
  await page.locator('input[type="file"]').setInputFiles({ name: 'romi-backup.tar.gz', mimeType: 'application/gzip', buffer })
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: '用备份覆盖当前数据？', exact: true })).toBeVisible()
  return {
    dialog,
    password: dialog.getByLabel('当前密码', { exact: true }),
    kept: dialog.getByRole('checkbox', { name: '我已保留当前数据的备份', exact: true }),
    confirm: dialog.getByRole('button', { name: '确认恢复', exact: true }),
  }
}

// Chunks are counted, never answered: a chunk that reached the Hub would be a
// password check that let an upload through.
async function countChunks(page) {
  const chunks = []
  await page.route('**/api/db/restore?**', route => {
    chunks.push(route.request().url())
    return route.continue()
  })
  return chunks
}

test('the restore dialog asks for the current password before it can be confirmed', async ({ page }) => {
  await signIn(page)
  const { dialog, password, kept, confirm } = await openRestore(page)
  await expect(password).toBeFocused()
  await expect(password).toHaveAttribute('autocomplete', 'current-password')
  await expect(dialog.getByText('恢复后账号和密码也会换成备份里的，因此需要先验证当前密码。', { exact: true })).toBeVisible()
  await expect(confirm).toBeDisabled()
  await kept.check()
  await expect(confirm).toBeDisabled()
  await password.fill('x')
  await expect(confirm).toBeEnabled()
  await password.fill('')
  await expect(confirm).toBeDisabled()
  await kept.uncheck()
  await password.fill('x')
  await expect(confirm).toBeDisabled()
  await kept.check()

  // Keyboard order: password, its reveal button, the checkbox, cancel, confirm.
  await password.focus()
  await page.keyboard.press('Tab')
  await expect(dialog.getByRole('button', { name: '显示密码', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(kept).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(confirm).toBeFocused()

  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toHaveCount(0)
})

test('a wrong current password is a field error that keeps the entry and uploads nothing', async ({ page }) => {
  const urls = []
  page.on('request', request => urls.push(request.url()))
  await signIn(page)
  const chunks = await countChunks(page)
  const { dialog, password, kept, confirm } = await openRestore(page)
  await password.fill('not-the-password')
  await kept.check()
  await confirm.click()

  const message = dialog.getByRole('alert').filter({ hasText: '当前密码不正确' })
  await expect(message).toBeVisible()
  await expect(password).toHaveAttribute('aria-invalid', 'true')
  await expect(password).toHaveAttribute('aria-describedby', await message.getAttribute('id'))
  await expect(password).toBeFocused()
  await expect(password).toHaveValue('not-the-password')
  await expect(dialog.getByText('恢复后账号和密码也会换成备份里的，因此需要先验证当前密码。', { exact: true })).toHaveCount(0)
  await expect(confirm).toBeEnabled()
  expect(chunks).toEqual([])
  expect(urls.some(url => url.includes('not-the-password'))).toBe(false)

  // Changing the entry clears the error and brings the hint back.
  await password.press('End')
  await page.keyboard.type('!')
  await expect(message).toHaveCount(0)
  await expect(password).not.toHaveAttribute('aria-invalid', 'true')
  await expect(dialog.getByText('恢复后账号和密码也会换成备份里的，因此需要先验证当前密码。', { exact: true })).toBeVisible()
})

test('a locked-out password check is a notice under the checkbox, cleared when submitted again', async ({ page, hub }) => {
  await signIn(page)
  // Five wrong passwords from this address lock it out, as at sign-in.
  for (let attempt = 0; attempt < 5; attempt++) {
    await expect(hub.request('/api/db/restore/authorize', { method: 'POST', body: { current_password: 'wrong' } }))
      .rejects.toThrow(/HTTP 403/)
  }
  const chunks = await countChunks(page)
  const { dialog, password, kept, confirm } = await openRestore(page)
  await password.fill(PASSWORD)
  await kept.check()
  await confirm.click()

  const notice = dialog.locator('.notice[role="alert"]')
  await expect(notice).toHaveText('尝试次数过多，请 15 分钟后再试')
  // Below the checkbox, outside the field: the password is not marked wrong.
  expect(await notice.evaluate(node => node.previousElementSibling?.tagName)).toBe('FORM')
  await expect(password).not.toHaveAttribute('aria-invalid', 'true')
  await expect(dialog.getByText('当前密码不正确', { exact: true })).toHaveCount(0)
  await expect(password).toBeFocused()
  await expect(password).toHaveValue(PASSWORD)
  await expect(confirm).toBeEnabled()

  // Submitting again: while the Hub is asked, the notice is gone and the form waits.
  let release
  const held = new Promise(resolve => { release = resolve })
  await page.route('**/api/db/restore/authorize', async route => { await held; await route.continue() })
  await password.press('Enter')
  await expect(dialog.getByRole('button', { name: '正在验证密码…', exact: true })).toBeDisabled()
  await expect(notice).toHaveCount(0)
  await expect(password).toBeDisabled()
  await expect(kept).toBeDisabled()
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeEnabled()
  release()
  await expect(notice).toHaveText('尝试次数过多，请 15 分钟后再试')
  expect(chunks).toEqual([])
})

test('a restore with the right password brings back the backup and ends the other sessions', async ({ page, hub }) => {
  test.setTimeout(90_000)
  await hub.request('/api/settings', { method: 'PUT', body: { site_name: 'before restore' } })
  await hub.node('Kept node')
  await signIn(page)

  // The archive the panel's own download link serves, taken with this session.
  const backup = await page.request.get('/api/db/backup')
  expect(backup.ok()).toBe(true)
  const archive = await backup.body()
  expect(archive.length).toBeGreaterThan(0)

  // Changes after the backup, which the restore must undo.
  await hub.request('/api/settings', { method: 'PUT', body: { site_name: 'after backup' } })
  await hub.node('Added after backup')

  const { dialog, password, kept } = await openRestore(page, archive)
  await kept.check()
  await password.fill(PASSWORD)
  const reloaded = page.waitForEvent('load', { timeout: 60_000 })
  await password.press('Enter')
  await expect(dialog).toHaveCount(0, { timeout: 60_000 })
  await reloaded

  // Every session from before the restore is gone; the operator who ran it
  // is issued a new one and stays in the panel.
  await expect(hub.request('/api/settings')).rejects.toThrow(/HTTP 401/)
  await expect(page.getByRole('heading', { name: '备份与恢复', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '登录', exact: true })).toHaveCount(0)

  await hub.request('/api/auth/login', { method: 'POST', body: { username: 'admin', password: PASSWORD } })
  expect((await hub.request('/api/settings')).site_name).toBe('before restore')
  expect((await hub.request('/api/nodes')).nodes.map(node => node.name)).toEqual(['Kept node'])
  // The panel's new session and the one just signed in; nothing older.
  expect(await hub.request('/api/sessions')).toHaveLength(2)
})
