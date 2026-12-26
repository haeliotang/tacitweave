// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from '@playwright/test'
import { enableLock, loadDemo, unlock } from './helpers'

test('five wrong passphrases trigger a delay that survives a restart', async ({ page }) => {
  await loadDemo(page)
  await enableLock(page)
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await unlock(page, `wrong kettle ${attempt}`)
    await expect(page.getByLabel('Unlock passphrase')).toHaveValue('')
    await expect(page.getByRole('alert')).toBeVisible()
  }
  await expect(page.getByText(/Too many attempts/)).toBeVisible()
  await page.reload()
  await expect(page.getByText(/Too many attempts/)).toBeVisible()
  await page.getByLabel('Unlock passphrase').fill('anything')
  await expect(page.getByRole('button', { name: 'Unlock', exact: true })).toBeDisabled()
})
