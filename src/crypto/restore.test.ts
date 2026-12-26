// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeHost, tauri } from '../fake-host.test-helper'
import { datasetToSnapshot, localDatasetFromSnapshot } from '../local-dataset'
import { encryptBackup } from '../secure-backup'
import { add, enable, kind, nextPassphrase, passphrase, places } from '../store.test-helper'
import envelopeVector from './vectors/envelope-v2.json'

vi.mock('@tauri-apps/api/core', async () => {
  const { tauri } = await import('../fake-host.test-helper')
  return { invoke: (command: string, args?: Record<string, unknown>) => tauri.invoke(command, args) }
})
vi.setConfig({ testTimeout: 60_000 })

const tool = resolve('scripts/envelope-reference.mjs')
let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'tacitweave-restore-')); tauri.host = new FakeHost() })
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const path = (name: string) => join(directory, name)
const save = (name: string, value: unknown) => { writeFileSync(path(name), typeof value === 'string' ? value : JSON.stringify(value)); return path(name) }
const run = (args: string[], secret: string, script = tool) => spawnSync(process.execPath, [script, ...args], { cwd: directory, input: `${secret}\n`, encoding: 'utf8' })
/** What the app's own import makes of a restored file. */
const imported = (text: string) => datasetToSnapshot(JSON.parse(text)).motifs.map(entry => entry.name)

/** An encrypted vault with one saved record, one that could not be written, and its raw export. */
async function lockedWithUnsaved(name: keyof typeof places) {
  const place = places[name]()
  const store = await place.open()
  add(store, 'saved')
  const recoveryKey = await enable(store)
  if (kind(store) === 'locked') await store.unlock({ kind: 'passphrase', value: passphrase })
  add(store, 'unsaved')
  place.breakWrites(true)
  await store.lock()
  expect(store.getState()).toMatchObject({ kind: 'locked', unsaved: true })
  return { raw: await store.exportRaw(), recoveryKey }
}

describe('restoring without the app', () => {
  it.each(['web', 'desktop'] as const)('opens the raw export of a %s vault, newest copy first, in the form the app imports', async name => {
    const { raw, recoveryKey } = await lockedWithUnsaved(name)
    const file = save('raw.json', raw)
    const newest = run([file], passphrase)
    expect(newest.stderr).toMatch(/^opened: unsaved \(local-vault, .*\n.*--pick: main\n$/)
    expect(imported(newest.stdout)).toEqual(['unsaved', 'saved'])
    const stored = run([file, '--pick', 'main', '--recovery'], recoveryKey)
    expect(stored.stderr).toContain('opened: main')
    expect(imported(stored.stdout)).toEqual(['saved'])
  })

  it('falls back past a damaged copy, says so, and fails when nothing opens', async () => {
    const raw = JSON.parse((await lockedWithUnsaved('desktop')).raw)
    const file = save('raw.json', { ...raw, unsaved: 'damaged' })
    const result = run([file], passphrase)
    expect(result.stderr).toMatch(/^unsaved: damaged envelope\nopened: main/)
    expect(imported(result.stdout)).toEqual(['saved'])
    expect(run([file], 'wrong horse 7')).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('main: wrong secret') })
    const plain = save('plain.json', { format: raw.format, main: { mode: 'plain', snapshot: {} }, browser: {} })
    expect(run([plain], passphrase)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('no v2 envelope') })
  })

  it('works through a symlinked path', () => {
    const file = save('vault.json', envelopeVector.envelope)
    symlinkSync(resolve('scripts'), path('scripts'))
    const result = run([file], envelopeVector.passphrase, path('scripts/envelope-reference.mjs'))
    expect(result.stderr).toContain('opened: file')
    expect(JSON.parse(result.stdout)).toMatchObject(envelopeVector.value)
  })

  it('reads the recovery key letters that the app reads', () => {
    const file = save('vault.json', envelopeVector.envelope)
    const handwritten = envelopeVector.recoveryKey.replace(/0/g, 'O').replace(/1/g, 'l').toLowerCase()
    expect(handwritten).toMatch(/[ol]/)
    expect(run([file, '--recovery'], handwritten)).toMatchObject({ status: 0 })
    for (const bad of ['', 'U'.repeat(56), `${envelopeVector.recoveryKey}0`]) expect(run([file, '--recovery'], bad)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('mistyped recovery key') })
  })

  it('never prints records when a file was asked for', () => {
    const file = save('vault.json', envelopeVector.envelope)
    for (const args of [[file, '--out'], [file, '--out='], ['--out', '--recovery', file], [file, '--output', 'x'], []]) expect(run(args, envelopeVector.passphrase), args.join(' ')).toMatchObject({ status: 2, stdout: '' })
    expect(run([file, '--out', 'result.json'], envelopeVector.passphrase)).toMatchObject({ status: 0, stdout: '' })
    if (process.platform !== 'win32') expect(statSync(path('result.json')).mode & 0o777).toBe(0o600)
    expect(run([file, '--out', 'result.json'], envelopeVector.passphrase)).toMatchObject({ status: 1, stdout: '' })
  })

  it.skipIf(process.platform === 'win32')('runs every command in docs/restore-without-app.md', async () => {
    const { raw, recoveryKey } = await lockedWithUnsaved('desktop')
    save('tacitweave-raw-state.json', raw)
    const dataset = localDatasetFromSnapshot(datasetToSnapshot(JSON.parse(run([path('tacitweave-raw-state.json')], passphrase).stdout)))
    const backupPassphrase = `${nextPassphrase} for backups`
    save('tacitweave-encrypted-backup.json', await encryptBackup(dataset, backupPassphrase))
    // Loaded at run time: the bundler behind the test runner does not know this module.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const database = new DatabaseSync(path('tacitweave.db'))
    database.exec('CREATE TABLE vault_state (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL, envelope TEXT)')
    database.prepare('INSERT INTO vault_state VALUES (1, 2, ?)').run(JSON.parse(raw).main.envelope)
    database.close()
    copyFileSync(tool, path('envelope-reference.mjs'))

    const commands = [...readFileSync('docs/restore-without-app.md', 'utf8').matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1])
    const expected = [
      [passphrase, 'restored.json', ['unsaved', 'saved']],
      [recoveryKey, 'restored-by-key.json', ['unsaved', 'saved']],
      [backupPassphrase, 'restored-backup.json', ['unsaved', 'saved']],
      [passphrase, 'restored-database.json', ['saved']],
    ] as const
    expect(commands).toHaveLength(expected.length)
    for (const [index, [secret, output, names]] of expected.entries()) {
      const result = spawnSync('bash', ['-c', commands[index]], { cwd: directory, input: `${secret}\n`, encoding: 'utf8', env: { ...process.env, PATH: `${join(process.execPath, '..')}:${process.env.PATH}` } })
      expect(result.stderr, commands[index]).toContain('opened: ')
      expect(result.stdout).toBe('')
      expect(imported(readFileSync(path(output), 'utf8'))).toEqual(names)
    }
  })
})
