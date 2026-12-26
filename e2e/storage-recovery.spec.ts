// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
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
})

test('a visit that ends because another tab saved is there after unlocking', async ({ page, context }) => {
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
  await second.getByRole('tab', { name: 'Relationship' }).click()
  await second.locator('.field-user-link').first().dispatchEvent('click')

  await expect(page.getByRole('heading', { name: 'App locked' })).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('held encrypted in memory')
  await unlock(page)
  await expectOpen(page)
  await page.getByRole('button', { name: /Continuity$/ }).click()
  await expect(page.getByText(/1 sessions/)).toBeVisible()
  expect(await storageDump(page)).not.toContain('approach')
})

test('a stored fingerprint is not presented as verified', async ({ page }) => {
  await page.goto('/')
  await openSettings(page)
  await importFile(page, JSON.stringify({ version: 'local-dataset-v2', motifs: [], relationships: [], captures: [{ version: 'capture-v1', captureId: 'capture-1', rendererKind: 'captured', mimeType: 'video/mp4', durationSec: 60, sha256: 'ab'.repeat(32), synthId: false, createdAt: '2026-01-01T00:00:00.000Z' }] }))
  await page.getByRole('dialog').getByRole('button', { name: 'Replace' }).click()
  await expect(page.locator('.capture-list')).toContainText('recorded fingerprint (not verified) abababababab')
})
