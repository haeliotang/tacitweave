// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test } from '@playwright/test'

async function resources(page: import('@playwright/test').Page) {
  return page.evaluate(() => performance.getEntriesByType('resource').map(entry => entry.name))
}

test('optional-signal chunks load only after entering research tools', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Load demo field' }).click()
  await page.waitForTimeout(500)
  const initial = await resources(page)
  expect(initial.some(name => name.includes('signal-simulator'))).toBe(false)
  expect(initial.some(name => name.includes('device-signal-panel'))).toBe(false)

  await page.getByRole('button', { name: /Settings$/ }).click()
  await page.getByRole('button', { name: 'Open research tools' }).click()
  await expect(page.getByRole('heading', { name: 'Optional signals (simulation & device)' })).toBeVisible()
  const research = await resources(page)
  expect(research.some(name => name.includes('signal-simulator'))).toBe(true)
  expect(research.some(name => name.includes('device-signal-panel'))).toBe(true)
})

test('the English dictionary loads only when English is used', async ({ page }) => {
  await page.addInitScript(() => { if (!localStorage.getItem('tacitweave.lang')) localStorage.setItem('tacitweave.lang', 'zh') })
  await page.goto('/')
  await expect(page.getByRole('button', { name: '新建内在片段' })).toBeVisible()
  expect((await resources(page)).some(name => name.includes('i18n-en'))).toBe(false)

  await page.getByRole('button', { name: 'EN', exact: true }).click()
  await expect(page.getByRole('button', { name: 'New inner fragment' })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  expect((await resources(page)).some(name => name.includes('i18n-en'))).toBe(true)

  await page.reload()
  await expect(page.getByRole('button', { name: 'New inner fragment' })).toBeVisible()
})

test('the app still opens when the English dictionary cannot load', async ({ page }) => {
  await page.route('**/i18n-en*', route => route.abort())
  await page.addInitScript(() => localStorage.setItem('tacitweave.lang', 'en'))
  await page.goto('/')
  await expect(page.getByRole('button', { name: '新建内在片段' })).toBeVisible()
})

test('fragment details and the symbolic renderer load only when opened', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Load demo field' }).click()
  await page.locator('.recent-item').first().click()
  const initial = await resources(page)
  expect(initial.some(name => name.includes('motif-detail'))).toBe(false)
  expect(initial.some(name => name.includes('symbolic-renderer'))).toBe(false)

  await page.getByRole('button', { name: 'Open fragment details' }).click()
  await expect(page.getByRole('button', { name: 'Customize space' })).toBeVisible()
  expect((await resources(page)).some(name => name.includes('motif-detail'))).toBe(true)

  await page.getByRole('button', { name: 'Enter space' }).click()
  await expect(page.locator('.symbolic-episode')).toBeVisible()
  expect((await resources(page)).some(name => name.includes('symbolic-renderer'))).toBe(true)
})
