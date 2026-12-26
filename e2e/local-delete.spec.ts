// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from '@playwright/test'
import { enableLock, loadDemo, openSettings, storageDump, webState } from './helpers'

test('delete all local data uses an in-app confirmation and stays deleted after reload', async ({ page }) => {
  await loadDemo(page)
  await openSettings(page)
  await page.getByRole('button', { name: 'Delete all local data' }).click()
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  expect(await storageDump(page)).toContain('Demo')
  await page.getByRole('button', { name: 'Delete all local data' }).click()
  await page.getByRole('button', { name: 'Confirm delete' }).click()
  await expect(page.getByText('All local data deleted')).toBeVisible()
  expect(await storageDump(page)).not.toContain('Demo')
  await page.reload()
  await expect(page.locator('.field-empty')).toBeVisible()
  expect(await webState(page)).toMatchObject({ mode: 'empty' })
})

test('a locked vault can be exported unread and deleted', async ({ page }) => {
  await loadDemo(page)
  await enableLock(page)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export raw data (not decrypted)' }).click()
  expect((await download).suggestedFilename()).toBe('tacitweave-raw-state.json')
  await page.getByRole('button', { name: 'Delete all local data' }).click()
  await page.getByRole('button', { name: 'Confirm delete' }).click()
  await expect(page.locator('.field-empty')).toBeVisible()
  expect(await storageDump(page)).not.toContain('tacitweave-envelope')
})
