// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { chinese, enableLock, expectAccessible, expectOpen, finishSetup, loadDemo, openSettings, passphrase, storageDump, unlock, useDesktopHost, webState } from './helpers'

const importFile = (page: Page, contents: string) => page.locator('input[type="file"]').setInputFiles({ name: 'tacitweave-raw-state.json', mimeType: 'application/json', buffer: Buffer.from(contents) })

test('desktop: closing the dialog while the vault is written is not possible, so a failure is seen', async ({ page }) => {
  const host = await useDesktopHost(page)
  await loadDemo(page)
  await enableLock(page)
  await unlock(page)
  await expectOpen(page)
  await openSettings(page)
  const { envelope } = host
  const invoke = host.invoke.bind(host)
  let fail = () => {}
  host.invoke = (command, args) => command === 'commit_vault' ? new Promise((_, reject) => { fail = () => reject('disk_full') }) : invoke(command, args)
  const dialog = page.getByRole('dialog')

  await page.getByRole('button', { name: 'Change passphrase' }).click()
  await page.getByLabel('Current passphrase').fill(passphrase)
  await finishSetup(page, 'amber lantern 7', 'Change passphrase')
  await expect(dialog.getByRole('button', { name: 'Writing…' })).toBeDisabled()
  await expect.poll(() => { const waiting = fail.toString() !== '() => {}'; return waiting }).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  fail()
  await expect(dialog.getByRole('alert')).toContainText('The disk is full.')
  expect(host.envelope).toBe(envelope)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  host.invoke = invoke
  await page.reload()
  await unlock(page)
  await expectOpen(page)
})

test('desktop: journals are exported and deleted without browser dialogs or downloads', async ({ page }) => {
  const host = await useDesktopHost(page)
  await loadDemo(page)
  for (const [view, file, title] of [['Fragment', 'tacitweave-motifs.json', 'fragments'], ['Relationship', 'tacitweave-relationship-triggers.json', 'relationship moments']]) {
    await page.getByRole('button', { name: new RegExp(`${view}$`) }).click()
    await page.getByRole('button', { name: 'Export JSON' }).click()
    await expect(page.getByText(`Exported to /Downloads/${file}`)).toBeVisible()
    expect(host.exports.get(`/Downloads/${file}`)).toContain('"createdAt"')
    const dialog = page.getByRole('alertdialog', { name: new RegExp(`Delete all local ${title}`) })
    await page.getByRole('button', { name: 'Delete all' }).click()
    await expectAccessible(page)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.locator('.motif-item')).not.toHaveCount(0)
    await page.getByRole('button', { name: 'Delete all' }).click()
    await dialog.getByRole('button', { name: 'Confirm delete' }).click()
    await expect(page.locator('.motif-item')).toHaveCount(0)
  }
  await expect.poll(() => host.dump()).not.toContain('Demo')
})

test('raw data exported from the lock screen opens again with the passphrase or the recovery key', async ({ page }) => {
  await loadDemo(page)
  const recoveryKey = await enableLock(page)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export raw data (not decrypted)' }).click()
  const raw = await readFile((await (await download).path())!, 'utf8')
  expect(raw).not.toContain('Demo')
  const dialog = page.getByRole('dialog')
  for (const value of [passphrase, recoveryKey]) {
    await page.evaluate(() => localStorage.removeItem('tacitweave.state.v2'))
    await page.reload()
    await openSettings(page)
    await importFile(page, raw)
    await dialog.getByLabel('Passphrase or recovery key at the time of the export').fill('wrong kettle 42')
    await expectAccessible(page)
    expect(chinese(await dialog.innerText())).toEqual([])
    await dialog.getByRole('button', { name: 'Open' }).click()
    await expect(dialog.getByRole('alert')).toContainText('incorrect')
    await dialog.getByLabel('Passphrase or recovery key at the time of the export').fill(value)
    await dialog.getByRole('button', { name: 'Open' }).click()
    await dialog.getByRole('button', { name: 'Replace' }).click()
    await expect(page.getByText(/Imported 2/)).toBeVisible()
    expect((await webState(page))!.snapshot!.motifs).toHaveLength(2)
  }
  // With two copies in one file, the user says which one.
  const file = JSON.parse(raw) as { unsaved?: string; main: { envelope: string } }
  await importFile(page, JSON.stringify({ ...file, unsaved: file.main.envelope }))
  await expect(dialog.getByRole('combobox', { name: 'Copy to open' }).locator('option')).toHaveCount(2)
  await expectAccessible(page)
  expect(chinese(await dialog.innerText())).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('desktop: old data that was not imported is reported', async ({ page }) => {
  const host = await useDesktopHost(page)
  host.unimported = ['/data/com.iceptless.tacitweave']
  await page.goto('/')
  await expect(page.locator('.storage-notice')).toContainText('/data/com.iceptless.tacitweave')
  await expectAccessible(page)
  expect(chinese(await page.locator('.storage-notice').innerText())).toEqual([])
  // How to remove it, and at what cost.
  await expect(page.locator('.storage-notice')).toContainText('delete it yourself at these paths')
  await expect(page.locator('.storage-notice')).toContainText('also deletes the current data')
})

test('desktop: the current database is never named as something to delete', async ({ page }) => {
  const host = await useDesktopHost(page)
  Object.assign(host, { vacuumFails: true })
  await loadDemo(page)
  await enableLock(page)
  await unlock(page)
  await expectOpen(page)
  const notice = page.locator('.storage-notice')
  await expect(notice).toHaveCount(1)
  await expect(notice).toContainText('do not delete it')
  await expect(notice).not.toContainText('tacitweave.db')
  await expectAccessible(page)
  expect(chinese(await notice.innerText())).toEqual([])
  const panel = page.locator('.app-lock-panel')
  await openSettings(page)
  await expect(panel).toContainText('may still hold fragments of old plaintext')

  // "Delete everything" while the database cannot be changed, then without compaction.
  const outcome = page.locator('.storage-notice.global')
  const deleteAll = async () => {
    await page.getByRole('button', { name: 'Delete all local data' }).click()
    await page.getByRole('button', { name: 'Confirm delete' }).click()
  }
  host.clearFails = true
  await deleteAll()
  await expect(outcome).toContainText('The current data was not deleted')
  await expectAccessible(page)
  expect(chinese(await outcome.innerText())).toEqual([])
  await expect(page.getByRole('heading', { name: 'App locked' })).toBeVisible()
  await outcome.getByRole('button', { name: 'Close' }).click()
  host.clearFails = 'linked'
  await deleteAll()
  await expect(outcome).toContainText('the database is a link')
  expect(chinese(await outcome.innerText())).toEqual([])
  host.clearFails = false
  await outcome.getByRole('button', { name: 'Close' }).click()
  await deleteAll()
  await expect(outcome).toContainText('fragments may remain in the database file')
  await expect(outcome).not.toContainText('tacitweave.db')
  expect(chinese(await outcome.innerText())).toEqual([])
})

test('desktop: deleting everything from the settings names the old places first', async ({ page }) => {
  const host = await useDesktopHost(page)
  host.unimported = ['/data/local-files']
  await loadDemo(page)
  await openSettings(page)
  await page.getByRole('button', { name: 'Delete all local data' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('/data/local-files')
  await expect(dialog).toContainText('cancel and copy it yourself first')
  await expectAccessible(page)
  expect(chinese(await dialog.innerText())).toEqual([])
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(host.unimported).toEqual(['/data/local-files'])
})

test('desktop: the lock settings do not claim that everything is encrypted while old plaintext is left', async ({ page }) => {
  const host = await useDesktopHost(page)
  await loadDemo(page)
  await enableLock(page)
  const panel = page.locator('.app-lock-panel')
  for (const [left, text] of [
    [{ leftovers: [], unimported: [] }, 'Enabled. Local data is encrypted'],
    [{ leftovers: [], unimported: ['/data/local-files'] }, 'still holds unencrypted data'],
    [{ leftovers: ['/data/familiweave.db'], unimported: [] }, 'still holds unencrypted data'],
  ] as const) {
    Object.assign(host, left)
    await page.reload()
    await unlock(page)
    await expectOpen(page)
    // The host looks again with every vault write.
    await openSettings(page)
    const saves = host.calls.filter(call => call === 'commit_vault').length
    await importFile(page, JSON.stringify({ version: 'local-dataset-v2', motifs: [], relationships: [] }))
    await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Replace' }).click()
    await expect.poll(() => host.calls.filter(call => call === 'commit_vault').length).toBeGreaterThan(saves)
    await expect(panel).toContainText(text)
    expect(chinese(await panel.innerText())).toEqual([])
  }
  const notice = page.locator('.storage-notice')
  await expect(notice).toContainText('/data/familiweave.db')
  await expect(notice).toContainText('Check that they hold no other files')
  expect(chinese(await notice.innerText())).toEqual([])
})

test('desktop: a failed import names every old place, not the empty database, and can be retried', async ({ page }) => {
  const host = await useDesktopHost(page)
  const places = ['/data/com.inceptless.familiweave', '/data/com.iceptless.familiweave', '/web/com.inceptless.familiweave']
  Object.assign(host, { failedImport: `${places[0]}/familiweave.db`, unimported: places })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Old data could not be imported' })).toBeVisible()
  const screen = page.locator('.lock-card')
  for (const place of places) await expect(screen.getByText(place, { exact: true })).toBeVisible()
  await expect(screen).toContainText(`${places[0]}/familiweave.db`)
  await expectAccessible(page)
  await page.getByRole('button', { name: 'Export raw data (not decrypted)' }).click()
  await expect(page.getByText(/Exported to/)).toBeVisible()
  await expect(screen).not.toContainText('tacitweave.db')
  expect(chinese(await screen.innerText())).toEqual([])

  await page.getByRole('button', { name: 'Delete all local data' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('will be deleted as well')
  for (const place of places) await expect(dialog).toContainText(place)
  await expectAccessible(page)
  expect(chinese(await dialog.innerText())).toEqual([])
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(host.calls).not.toContain('clear_state')

  // The user moved the damaged file away.
  Object.assign(host, { failedImport: null, unimported: [] })
  await page.getByRole('button', { name: 'Read again' }).click()
  await expectOpen(page)
})

test('a joined copy with an unencrypted part says so, and how many encrypted records it lacks', async ({ page }) => {
  await loadDemo(page)
  await enableLock(page)
  const { envelope } = (await webState(page))!
  await page.evaluate(() => localStorage.removeItem('tacitweave.state.v2'))
  await page.reload()
  await openSettings(page)
  const forged = { format: 'tacitweave-raw-state-v1', main: { generation: 1, mode: 'plain', snapshot: { motifs: [], relationships: [] } }, unsaved: envelope, unsavedAdded: [], browser: {} }
  await importFile(page, JSON.stringify(forged))
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('combobox').locator('option').first()).toContainText('unencrypted and unverified')
  await dialog.getByRole('button', { name: 'Open' }).click()
  await expect(dialog).toContainText('The current storage in this file is not encrypted')
  await expectAccessible(page)
  expect(chinese(await dialog.innerText())).toEqual([])
  await dialog.getByLabel('Passphrase or recovery key at the time of the export').fill(passphrase)
  await dialog.getByRole('button', { name: 'Open' }).click()
  await expect(dialog).toContainText('is not verified')
  await expect(dialog).toContainText(/missing from the result: [1-9]/)
  await expectAccessible(page)
  expect(chinese(await dialog.innerText())).toEqual([])
})

/** Two open tabs on one vault, with a visit running in the first. */
async function visitWithSecondTab(page: Page, context: BrowserContext) {
  await loadDemo(page)
  await enableLock(page)
  await unlock(page)
  await expectOpen(page)
  const second = await context.newPage()
  await second.goto('/')
  await unlock(second)
  await expectOpen(second)
  await page.locator('.field-node').first().focus()
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: /Enter 75s space/ }).click()
  await page.getByRole('button', { name: 'Come closer' }).click()
  return second
}

test('a visit that ends because storage became unreadable is reported', async ({ page, context }) => {
  const second = await visitWithSecondTab(page, context)
  await second.evaluate(() => localStorage.setItem('tacitweave.state.v2', '{"version":9,"generation":1}'))
  await expect(page.getByRole('heading', { name: 'This version cannot open the data' })).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('a record that had just ended here was not saved')
  await expectAccessible(page)
  expect(chinese(await page.locator('body').innerText())).toEqual([])
})

test('raw data with a held visit opens as one joined copy', async ({ page, context }) => {
  const second = await visitWithSecondTab(page, context)
  await second.getByRole('tab', { name: 'Relationship' }).click()
  await second.locator('.field-user-link').first().dispatchEvent('click')
  await expect(page.getByRole('heading', { name: 'App locked' })).toBeVisible()
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export raw data (not decrypted)' }).click()
  const raw = await readFile((await (await download).path())!, 'utf8')
  await unlock(page)
  await expectOpen(page)
  await openSettings(page)
  await importFile(page, raw)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('combobox').locator('option').first()).toContainText('Current storage plus the records that could not be saved')
  expect(chinese(await dialog.innerText())).toEqual([])
  await dialog.getByRole('button', { name: 'Open' }).click()
  await dialog.getByLabel('Passphrase or recovery key at the time of the export').fill(passphrase)
  await dialog.getByRole('button', { name: 'Open' }).click()
  // The visit, next to the records of the tab that saved first.
  const preview = page.getByRole('alertdialog')
  await expect(preview.getByRole('row', { name: /^Symbolic space sessions/ })).toContainText(/1$/)
  await preview.getByRole('button', { name: 'Replace' }).click()
  await expect(page.getByText(/Imported 2/)).toBeVisible()
})

test('a visit that ends because another tab saved is there after unlocking', async ({ page, context }) => {
  const second = await visitWithSecondTab(page, context)
  await second.getByRole('tab', { name: 'Relationship' }).click()
  await second.locator('.field-user-link').first().dispatchEvent('click')

  await expect(page.getByRole('heading', { name: 'App locked' })).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('held encrypted in memory')
  await unlock(page)
  await expectOpen(page)
  await page.getByRole('button', { name: /Continuity$/ }).click()
  // Which demo fragment comes first depends on the millisecond it was created in.
  const trails = page.getByRole('complementary', { name: 'Experience trails' }).getByRole('button')
  await expect(trails).toHaveCount(2)
  const found: number[] = []
  for (const trail of await trails.all()) {
    const name = (await trail.innerText()).split('\n')[0]
    await trail.click()
    await expect(page.getByRole('heading', { name, level: 2 })).toBeVisible()
    found.push(await page.getByText(/1 sessions/).count())
  }
  expect(found.sort()).toEqual([0, 1])
  expect(await storageDump(page)).not.toContain('approach')
})

test('a stored fingerprint is not presented as verified', async ({ page }) => {
  await page.goto('/')
  await openSettings(page)
  await importFile(page, JSON.stringify({ version: 'local-dataset-v2', motifs: [], relationships: [], captures: [{ version: 'capture-v1', captureId: 'capture-1', rendererKind: 'captured', mimeType: 'video/mp4', durationSec: 60, sha256: 'ab'.repeat(32), synthId: false, createdAt: '2026-01-01T00:00:00.000Z' }] }))
  await page.getByRole('dialog').getByRole('button', { name: 'Replace' }).click()
  await expect(page.locator('.capture-list')).toContainText('recorded fingerprint (not verified) abababababab')
})
