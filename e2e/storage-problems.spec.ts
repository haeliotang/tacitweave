// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test, type Page } from '@playwright/test'
import { chinese, enableLock, expectAccessible, expectOpen, loadDemo, openSettings, storageDump, unlock, useDesktopHost, webState } from './helpers'

const key = 'tacitweave.state.v2'
const setState = async (page: Page, raw: string) => {
  await page.evaluate(([name, value]) => localStorage.setItem(name, value), [key, raw])
  await page.reload()
}

test('unsupported and damaged data is shown as such and left alone', async ({ page }) => {
  await loadDemo(page)
  for (const [raw, heading] of [['{"version":9,"generation":1}', 'This version cannot open the data'], ['{"version":2,', 'The data is damaged']]) {
    await setState(page, raw)
    await expect(page.getByRole('heading', { name: heading })).toBeVisible()
    await expect(page.locator('.field-view, .field-node')).toHaveCount(0)
    await expectAccessible(page)
    expect(chinese(await page.locator('body').innerText())).toEqual([])
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export raw data (not decrypted)' }).click()
    await download
    await page.getByRole('button', { name: 'Read again' }).click()
    await expect(page.getByRole('heading', { name: heading })).toBeVisible()
    expect(await page.evaluate(name => localStorage.getItem(name), key)).toBe(raw)
  }
})

test('two different copies are a choice, not a merge', async ({ page }) => {
  await loadDemo(page)
  const old = [{ version: 'motif-v1', id: 'old', createdAt: '2026-01-01T00:00:00.000Z', name: 'Old copy', capture: { region: 'chest', sensation: 'pressure', intensity: 3, breath: 'held', fragments: ['wet-corridor'] } }]
  await page.evaluate(value => localStorage.setItem('tacitweave.motifs.v1', value), JSON.stringify(old))
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Two different copies were found' })).toBeVisible()
  await expectAccessible(page)
  expect(chinese(await page.locator('body').innerText())).toEqual([])
  await page.getByRole('button', { name: /^Keep.*1 / }).click()
  await page.getByRole('button', { name: 'Keep this copy' }).click()
  await expectOpen(page)
  await expect(page.locator('.field-node')).toHaveCount(1)
  expect(await page.evaluate(() => localStorage.getItem('tacitweave.motifs.v1'))).toBeNull()
})

test('the desktop app empties the browser storage of v0.1.5, but not while it may hold the only copy', async ({ page }) => {
  const host = await useDesktopHost(page)
  await loadDemo(page)
  await page.getByRole('button', { name: 'Switch to dark' }).click()
  const old = [{ version: 'motif-v1', id: 'old', createdAt: '2026-01-01T00:00:00.000Z', name: 'Old copy', capture: { region: 'chest', sensation: 'pressure', intensity: 3, breath: 'held', fragments: ['wet-corridor'] } }]
  await page.evaluate(value => {
    localStorage.setItem('tacitweave.motifs.v1', value)
    localStorage.setItem('tacitweave.old-web-traces.v1', '1')
    localStorage.setItem('tacitweave.lang', 'en')
  }, JSON.stringify(old))
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Two different copies were found' })).toBeVisible()
  expect(host.calls).not.toContain('clear_web_data')
  expect(await storageDump(page)).toContain('Old copy')
  await page.getByRole('button', { name: /^Keep.*1 / }).click()
  await page.getByRole('button', { name: 'Keep this copy' }).click()
  await expectOpen(page)
  await expect.poll(() => host.calls).toContain('clear_web_data')
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).sort())).toEqual(['tacitweave.lang', 'tacitweave.storage-migration.v1', 'tacitweave.theme'])
  await page.reload()
  await expectOpen(page)
  await expect(page.getByRole('button', { name: 'Switch to light' })).toBeVisible()
  await expect(page.locator('.field-node')).toHaveCount(1)
})

test('browser storage that could not be emptied is reported once the data is encrypted', async ({ page }) => {
  const host = await useDesktopHost(page)
  const invoke = host.invoke.bind(host)
  host.invoke = (command, args) => command === 'clear_web_data' ? Promise.reject('web_data_not_cleared') : invoke(command, args)
  await loadDemo(page)
  await page.evaluate(() => localStorage.setItem('tacitweave.old-web-traces.v1', '1'))
  await page.reload()
  await enableLock(page)
  await unlock(page)
  await expectOpen(page)
  await expect(page.locator('.storage-notice')).toContainText('fragments may remain in its file')
  await openSettings(page)
  await expect(page.locator('.app-lock-panel')).toContainText('the browser storage file that earlier versions used')
  await expectAccessible(page)
  expect(chinese(await page.locator('body').innerText())).toEqual([])
})

test('unreadable entries are announced and kept', async ({ page }) => {
  await loadDemo(page)
  const state = (await webState(page))!
  state.snapshot!.motifs.push({ version: 'motif-v9' })
  await setState(page, JSON.stringify(state))
  await expect(page.locator('.storage-notice')).toContainText('1')
  await expect(page.locator('.field-node')).toHaveCount(2)
  await expectAccessible(page)
  await openSettings(page)
  await expect(page.locator('.quarantine-note')).toBeVisible()
})

test('a full browser storage keeps the change visible and retryable', async ({ page }) => {
  await loadDemo(page)
  await page.evaluate(() => {
    const { setItem } = Storage.prototype
    Storage.prototype.setItem = function (name, value) {
      if (name === 'tacitweave.state.v2') {
        Object.assign(window, { refused: ((window as unknown as { refused?: number }).refused ?? 0) + 1 })
        throw new DOMException('full', 'QuotaExceededError')
      }
      setItem.call(this, name, value)
    }
    Object.assign(window, { restoreStorage: () => { Storage.prototype.setItem = setItem } })
  })
  await page.locator('.field-user-link').first().dispatchEvent('click')
  const notice = page.locator('.storage-notice.failed')
  await expect(notice).toBeVisible()
  await expectAccessible(page)
  expect(chinese(await notice.innerText())).toEqual([])
  expect((await webState(page))!.snapshot!.field.links).toHaveLength(2)
  const refused = () => page.evaluate(() => (window as unknown as { refused: number }).refused)
  const before = await refused()
  await notice.getByRole('button', { name: 'Save again' }).click()
  // The retry runs later than the click; restoring the storage first would let it succeed.
  await expect.poll(refused).toBeGreaterThan(before)
  await expect(notice).toBeVisible()
  await page.evaluate(() => (window as unknown as { restoreStorage(): void }).restoreStorage())
  await notice.getByRole('button', { name: 'Save again' }).click()
  await expect(notice).toHaveCount(0)
  expect((await webState(page))!.snapshot!.field.links).toHaveLength(1)
})

test('two tabs follow each other and never overwrite', async ({ page, context }) => {
  await loadDemo(page)
  const second = await context.newPage()
  await second.goto('/')
  // Links to a relationship moment show only in this perspective.
  await second.getByRole('tab', { name: 'Relationship' }).click()
  await expect(second.locator('.field-user-link')).toHaveCount(2)
  await page.locator('.field-user-link').first().dispatchEvent('click')
  await expect(second.locator('.field-user-link')).toHaveCount(1)
  await openSettings(page)
  await page.getByRole('button', { name: 'Delete all local data' }).click()
  await page.getByRole('button', { name: 'Confirm delete' }).click()
  await expect(second.locator('.field-node')).toHaveCount(0)
  expect(await storageDump(second)).not.toContain('Demo')
})

test('desktop: the host is the only store, exports go through it, and a restart asks for the passphrase', async ({ page }) => {
  const host = await useDesktopHost(page)
  await loadDemo(page)
  await expect.poll(() => host.dump()).toContain('Demo')
  expect(await storageDump(page)).not.toContain('Demo')
  await openSettings(page)
  await page.getByRole('button', { name: 'Export all local data' }).click()
  await expect(page.getByText('/Downloads/tacitweave-local-dataset.json')).toBeVisible()
  expect(host.exports.get('/Downloads/tacitweave-local-dataset.json')).toContain('Demo')
  await enableLock(page)
  expect(host.dump()).not.toContain('Demo')
  expect(host.rows.size).toBe(0)
  await page.reload()
  await unlock(page)
  await expectOpen(page)
  await expect(page.locator('.field-node')).toHaveCount(2)

  host.leftovers = ['/data/familiweave.db']
  await openSettings(page)
  await page.getByRole('button', { name: 'Delete all local data' }).click()
  await page.getByRole('button', { name: 'Confirm delete' }).click()
  await expect(page.getByText('/data/familiweave.db')).toBeVisible()
  expect(host.envelope).toBeNull()
})

test('desktop: a failing database never looks like an empty app', async ({ page }) => {
  const host = await useDesktopHost(page)
  await loadDemo(page)
  await expect.poll(() => host.dump()).toContain('Demo')
  const before = host.dump()
  const load = host.invoke.bind(host)
  host.invoke = (command, args) => command === 'load_state' ? Promise.reject('database_busy') : load(command, args)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Read again' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Load demo field' })).toHaveCount(0)
  host.invoke = load
  await page.getByRole('button', { name: 'Read again' }).click()
  await expect(page.locator('.field-node')).toHaveCount(2)
  expect(host.dump()).toBe(before)
})
