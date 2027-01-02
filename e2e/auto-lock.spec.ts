// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from '@playwright/test'
import { enableLock, expectOpen, loadDemo, openSettings, unlock } from './helpers'

test('app lock locks again after the inactivity timeout', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('tacitweave.autolock-ms', '1200'))
  await loadDemo(page)
  await enableLock(page)
  await unlock(page)
  await expect(page.locator('.lock-overlay')).toHaveCount(0)
  await expect(page.locator('.lock-overlay')).toBeVisible({ timeout: 5000 })
  await expect(page.locator('.field-node')).toHaveCount(0)
})

test('auto-lock can be turned off, and that is remembered', async ({ page }) => {
  await loadDemo(page)
  await enableLock(page)
  await unlock(page)
  await expectOpen(page)
  await openSettings(page)
  await page.getByLabel('Auto-lock when idle').selectOption('0')
  await page.reload()
  await unlock(page)
  await expectOpen(page)
  await openSettings(page)
  await expect(page.getByLabel('Auto-lock when idle')).toHaveValue('0')
})
