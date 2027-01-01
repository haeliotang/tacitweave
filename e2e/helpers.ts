// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page } from '@playwright/test'
import { FakeHost } from '../src/fake-host.test-helper'

export const passphrase = 'violet kettle 42'

export interface WebState { version: number; generation: number; mode: string; envelope?: string; snapshot?: Record<string, unknown[]> & { field: { positions: Record<string, unknown>; links: unknown[] } } }

export const webState = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('tacitweave.state.v2') ?? 'null') as WebState | null)
export const storageDump = (page: Page) => page.evaluate(() => JSON.stringify({ ...localStorage }))

export const openSettings = (page: Page) => page.getByRole('button', { name: /Settings$/ }).click()

export async function loadDemo(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Load demo field' }).click()
  await expect(page.locator('.field-node')).toHaveCount(2)
}

/** Fills the new passphrase, confirms the recovery key and returns it. */
export async function finishSetup(page: Page, value: string, submit: string) {
  await page.getByLabel(/^New passphrase/).fill(value)
  await page.getByLabel('Repeat the new passphrase').fill(value)
  await page.getByRole('button', { name: 'Next step' }).click()
  const recoveryKey = await page.locator('.recovery-key').innerText()
  await expect(page.getByRole('button', { name: submit, exact: true }).last()).toBeDisabled()
  await page.getByLabel('I have saved the recovery key').check()
  await page.getByRole('button', { name: submit, exact: true }).last().click()
  return recoveryKey
}

export async function enableLock(page: Page, value = passphrase) {
  await openSettings(page)
  await page.getByRole('button', { name: 'Enable app lock' }).click()
  const recoveryKey = await finishSetup(page, value, 'Enable and lock')
  await expect(page.getByRole('heading', { name: 'App locked' })).toBeVisible()
  return recoveryKey
}

export async function unlock(page: Page, value = passphrase) {
  await page.getByLabel('Unlock passphrase').fill(value)
  await page.getByRole('button', { name: 'Unlock', exact: true }).click()
}

export async function expectOpen(page: Page) {
  await expect(page.locator('.lock-overlay')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Settings$/ })).toBeVisible()
}

export async function expectAccessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
  expect(violations).toEqual([])
}

export const chinese = (text: string) => (text.match(/[\u4e00-\u9fff]+/g) ?? []).filter(token => token !== '中文')

/** Runs the page as the desktop app, with an in-memory host that outlives reloads. */
export async function useDesktopHost(page: Page, host = new FakeHost()) {
  await page.exposeFunction('fakeHostInvoke', (command: string, args: Record<string, unknown>) => host.invoke(command, args).then(value => ({ value }), (error: unknown) => ({ error: String(error) })))
  await page.addInitScript(() => {
    const { fakeHostInvoke } = window as unknown as { fakeHostInvoke: (command: string, args: unknown) => Promise<{ value: unknown; error?: string }> }
    Object.assign(window, { __TAURI_INTERNALS__: { invoke: async (command: string, args: unknown) => {
      const result = await fakeHostInvoke(command, args ?? {})
      if (result.error !== undefined) throw result.error
      if (command === 'clear_web_data') localStorage.clear()
      return result.value
    } } })
  })
  return host
}
