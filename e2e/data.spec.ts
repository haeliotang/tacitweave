// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { chinese, expectAccessible, webState } from './helpers'

test('exports a v2 dataset and imports it back', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Load demo field' }).click()
  await page.getByRole('button', { name: /Settings$/ }).click()

  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export all local data' }).click()
  const download = await downloadPromise
  const filePath = await download.path()
  expect(filePath).not.toBeNull()
  const dataset = JSON.parse(await readFile(filePath!, 'utf8')) as { version: string; motifs: unknown[]; relationships: unknown[]; field?: { positions: Record<string, unknown> }; signals?: unknown[] }
  expect(dataset.version).toBe('local-dataset-v2')
  expect(dataset.motifs.length).toBe(2)
  expect(dataset.relationships.length).toBe(1)
  expect(Object.keys(dataset.field?.positions ?? {}).length).toBeGreaterThan(0)
  expect(Array.isArray(dataset.signals)).toBe(true)

  await page.locator('input[type="file"]').setInputFiles({
    name: 'tacitweave-local-dataset.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(dataset)),
  })
  const preview = page.getByRole('alertdialog')
  await expect(preview.locator('tbody tr').first().locator('td')).toHaveText(['2', '2'])
  await expectAccessible(page)
  expect(chinese(await preview.innerText())).toEqual([])
  await preview.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByText(/Imported/)).toHaveCount(0)
  await page.locator('input[type="file"]').setInputFiles({ name: 'empty.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...dataset, relationships: [] })) })
  await preview.getByRole('button', { name: 'Replace' }).click()
  await expect(page.getByText(/Imported/)).toBeVisible()
  await expect.poll(async () => (await webState(page))?.snapshot?.relationships.length).toBe(0)

  await page.locator('input[type="file"]').setInputFiles({
    name: 'broken.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ version: 'local-dataset-v2', motifs: 'nope', relationships: [] })),
  })
  await expect(page.getByText(/Import failed/)).toBeVisible()
})


test('imports a legacy v1 dataset', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: /Settings$/ }).click()
  await page.locator('input[type="file"]').setInputFiles({
    name: 'legacy-v1.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      version: 'local-dataset-v1',
      motifs: [{
        version: 'motif-v1',
        id: 'legacy-motif',
        createdAt: '2026-01-01T00:00:00.000Z',
        name: 'Legacy motif',
        capture: { region: 'chest', sensation: 'pressure', intensity: 3, breath: 'held', fragments: ['wet-corridor'] },
      }],
      relationships: [],
    })),
  })
  await page.getByRole('dialog').getByRole('button', { name: 'Replace' }).click()
  await expect(page.getByText(/Imported 1/)).toBeVisible()
  await page.getByRole('button', { name: /Field$/ }).click()
  await expect(page.locator('.field-node')).toHaveCount(1)
})

test('exports and imports an encrypted backup', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Load demo field' }).click()
  await page.getByRole('button', { name: /Settings$/ }).click()

  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export encrypted backup' }).click()
  const fill = async (value: string) => {
    await page.getByLabel(/^Backup passphrase/).fill(value)
    await page.getByLabel('Repeat the backup passphrase').fill(value)
    await page.getByRole('button', { name: 'Encrypt and export' }).click()
  }
  await fill('fourteen chars')
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('too short')
  await fill('correct horse battery')
  const download = await downloadPromise
  const filePath = await download.path()
  expect(filePath).not.toBeNull()
  const backupText = await readFile(filePath!, 'utf8')
  const backup = JSON.parse(backupText) as { format: string }
  expect(backup.format).toBe('tacitweave-envelope')
  expect(backupText).not.toMatch(/Demo|motif/)

  await page.locator('input[type="file"]').setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(backupText),
  })
  const open = async (value: string) => {
    await page.getByLabel('Backup passphrase', { exact: true }).fill(value)
    await page.getByRole('button', { name: 'Open', exact: true }).click()
  }
  await open('wrong horse battery')
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('incorrect')
  await open('correct horse battery')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Replace' }).click()
  await expect(page.getByText(/Imported 2/)).toBeVisible()
})

test('exports persisted capture provenance from the web fallback', async ({ page }) => {
  const capture = {
    version: 'capture-v1', captureId: 'capture-e2e', rendererKind: 'captured', mimeType: 'video/mp4',
    durationSec: 75, sha256: 'b'.repeat(64), synthId: false, createdAt: '2026-11-01T00:00:00.000Z',
  }
  await page.addInitScript(value => localStorage.setItem('tacitweave.captures.v1', JSON.stringify([value])), capture)
  await page.goto('/')
  await page.getByRole('button', { name: /Settings$/ }).click()
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export all local data' }).click()
  const download = await downloadPromise
  const text = await readFile((await download.path())!, 'utf8')
  expect(JSON.parse(text).captures).toEqual([capture])
  await page.locator('.capture-list').getByRole('button', { name: 'Retract' }).click()
  await expect(page.locator('.capture-list')).toHaveCount(0)
})

test('exports an LSM-0 fixture from local motifs', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Load demo field' }).click()
  await page.getByRole('button', { name: /Settings$/ }).click()
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export LSM-0 sessions' }).click()
  await page.getByRole('dialog').getByRole('textbox').fill('P01')
  await page.getByRole('dialog').getByRole('button', { name: 'Export', exact: true }).click()
  const download = await downloadPromise
  const text = await readFile((await download.path())!, 'utf8')
  const records = JSON.parse(text) as Array<{ version: string; participantId: string; somatic: unknown }>
  expect(records).toHaveLength(2)
  expect(records[0]).toMatchObject({ version: 'lsm0-session-v1', participantId: 'P01' })
})

test('retracting a capture keeps symbolic session history', async ({ page }) => {
  const capture = {
    version: 'capture-v1', captureId: 'capture-e2e', rendererKind: 'captured', mimeType: 'video/mp4',
    durationSec: 75, sha256: 'a'.repeat(64), synthId: false, createdAt: '2026-11-04T00:00:00.000Z',
  }
  const session = {
    version: 'symbolic-session-v1', id: 'session-e2e', createdAt: '2026-11-04T00:00:00.000Z', encounterId: 'encounter-e2e',
    format: 'encounter', durationSec: 75, completed: false, leftEarly: true, agency: [{ atSec: 3, action: 'leave' }],
  }
  await page.addInitScript(([captures, sessions]) => {
    localStorage.setItem('tacitweave.captures.v1', captures)
    localStorage.setItem('tacitweave.symbolic-sessions.v1', sessions)
  }, [JSON.stringify([capture]), JSON.stringify([session])])
  await page.goto('/')
  await page.getByRole('button', { name: /Settings$/ }).click()
  await page.locator('.capture-list').getByRole('button', { name: 'Retract' }).click()
  await expect.poll(async () => (await webState(page))?.snapshot?.captures).toEqual([])
  expect((await webState(page))!.snapshot!.symbolicSessions).toEqual([session])
})
