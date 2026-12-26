// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import envelopeVector from './crypto/vectors/envelope-v2.json'
import legacyVectors from './crypto/vectors/legacy-v0.1.5.json'
import { FakeHost, tauri } from './fake-host.test-helper'
import { datasetToSnapshot, maxImportBytes } from './local-dataset'
import { openRawPart, rawStateParts, type RawPart } from './raw-state'
import { webStateKey } from './state-backend'
import { add, enable, handOverOnUnmount, motif, names, nextPassphrase, passphrase, places, policy, problem, secret } from './store.test-helper'

vi.mock('@tauri-apps/api/core', async () => {
  const { tauri } = await import('./fake-host.test-helper')
  return { invoke: (command: string, args?: Record<string, unknown>) => tauri.invoke(command, args) }
})

vi.setConfig({ testTimeout: 60_000 })
beforeEach(() => { tauri.host = new FakeHost() })

const parts = async (raw: string) => (await rawStateParts(JSON.parse(raw)))!
const recordNames = async (part: RawPart, value = '') => (await openRawPart(part, value, policy)).snapshot.motifs.map(entry => entry.name).sort()
const shape = (list: RawPart[]) => list.map(({ place, form }) => `${place} ${form}`)

describe.each(Object.keys(places))('raw export and import: %s', name => {
  it('opens a vault with its passphrase or recovery key, the unsaved copy first', async () => {
    const place = places[name]()
    const store = await place.open()
    add(store, 'saved')
    const recoveryKey = await enable(store)
    await store.unlock(secret())
    place.breakWrites(true)
    add(store, 'unsaved')
    await store.lock()
    const raw = await store.exportRaw()
    expect(raw).not.toMatch(/"saved"|motifs"/)
    const found = await parts(raw)
    expect(shape(found)).toEqual(['unsaved vault', 'main vault'])
    expect(await recordNames(found[0], passphrase)).toEqual(['saved', 'unsaved'])
    expect(await recordNames(found[1], recoveryKey)).toEqual(['saved'])
    await expect(openRawPart(found[1], 'wrong horse 7', policy)).rejects.toMatchObject({ code: 'wrong_secret' })
    // The whole way: export, delete, import.
    place.breakWrites(false)
    await store.clear()
    await store.replace((await openRawPart(found[0], passphrase, policy)).snapshot)
    expect(names(await place.open())).toEqual(['saved', 'unsaved'])
  })

  it.each(['vault', 'plain', 'empty'])('joins a held visit to what another window saved since: %s', async then => {
    const place = places[name]()
    const first = await place.open()
    add(first, 'one')
    const recoveryKey = await enable(first)
    await first.unlock(secret())
    const second = await place.open()
    await second.unlock(secret())
    add(second, 'from b')
    await second.save()
    handOverOnUnmount(first, 'visit')
    await first.externalChange()
    if (then === 'plain') await second.disableVault(passphrase)
    if (then === 'empty') await second.clear()
    const all = then === 'empty' ? ['visit'] : ['from b', 'one', 'visit']
    const found = await parts(await first.exportRaw())
    expect(shape(found)).toEqual(['unsaved vault', ...then === 'empty' ? [] : [`main ${then}`]])
    expect(found.map(part => part.newest)).toEqual(then === 'empty' ? [true] : [true, false])
    for (const key of [passphrase, recoveryKey]) expect(await recordNames(found[0], key)).toEqual(all)
    expect(found[0].join!.unverified).toBe(then === 'plain')
    // 'one' was in the envelope too, but the other window deleted it.
    expect((await openRawPart(found[0], passphrase, policy)).missing).toBe(then === 'empty' ? 1 : 0)
    await first.clear()
    await first.replace((await openRawPart(found[0], passphrase, policy)).snapshot)
    expect(names(await place.open())).toEqual(all)
  })

  it('does not call a copy the newest when the other one may hold more', async () => {
    const place = places[name]()
    const first = await place.open()
    await enable(first)
    await first.unlock(secret())
    const second = await place.open()
    await second.unlock(secret())
    place.breakWrites(true)
    add(first, 'from a')
    await first.lock()
    const alone = await first.exportRaw()
    expect((await parts(alone)).map(part => part.newest)).toEqual([true, false])
    // A file from before the marker says nothing about it.
    expect((await parts(alone.replace('"unsavedAdded":null,', ''))).map(part => part.newest)).toEqual([false, false])
    place.breakWrites(false)
    add(second, 'from b')
    await second.save()
    const diverged = await parts(await first.exportRaw())
    expect(diverged.map(part => part.newest)).toEqual([false, false])
    expect(await recordNames(diverged[0], passphrase)).toEqual(['from a'])
    expect(await recordNames(diverged[1], passphrase)).toEqual(['from b'])
  })

  it('keeps a held visit apart when the key changed since', async () => {
    const place = places[name]()
    const first = await place.open()
    await enable(first)
    await first.unlock(secret())
    const second = await place.open()
    await second.unlock(secret())
    add(second, 'from b')
    await second.save()
    handOverOnUnmount(first, 'visit')
    await first.externalChange()
    await enable(second, nextPassphrase, passphrase)
    const found = await parts(await first.exportRaw())
    expect(found.map(part => part.newest)).toEqual([false, false])
    expect(await recordNames(found[0], passphrase)).toEqual(['visit'])
    expect(await recordNames(found[1], nextPassphrase)).toEqual(['from b'])
  })

  it('offers both copies of a conflict', async () => {
    const place = places[name]()
    const store = await place.open()
    add(store, 'main')
    await store.save()
    place.storage.values.set('tacitweave.motifs.v1', JSON.stringify([motif('old')]))
    const conflicted = await place.open()
    expect(problem(conflicted).reason).toBe('conflict')
    const found = await parts(await conflicted.exportRaw())
    expect(shape(found)).toEqual(['main plain', 'old-web plain'])
    expect(await recordNames(found[0])).toEqual(['main'])
    expect(await recordNames(found[1])).toEqual(['old'])
  })

  it('opens a v0.1.5 ciphertext with its PIN', async () => {
    const place = places[name]()
    place.storage.values.set('tacitweave.encrypted-state.v1', JSON.stringify(legacyVectors.state.payload))
    const found = await parts(await (await place.open()).exportRaw())
    expect(shape(found)).toEqual(['old-web legacy'])
    expect((await openRawPart(found[0], legacyVectors.state.secret)).snapshot.field.positions).toEqual(legacyVectors.snapshot.field.positions)
  })
})

it('contains rows the host cannot read, and brings them back as unreadable entries', async () => {
  const place = places.desktop()
  const damaged = '[{"name":"SECRET-ONLY-COPY"'
  tauri.host.rows.set('motifs', damaged)
  tauri.host.rows.set('relationships', '[]')
  tauri.host.rows.set('future_rows', '[1]')
  const store = await place.open()
  expect(problem(store)).toMatchObject({ kind: 'problem', reason: 'corrupt' })
  const raw = await store.exportRaw()
  expect(JSON.parse(raw).main).toMatchObject({ unreadableKeys: ['future_rows', 'motifs'], unreadableRows: [{ key: 'future_rows', value: '[1]' }, { key: 'motifs', value: damaged, encoding: 'text' }] })
  const [part] = await parts(raw)
  await store.clear()
  await store.replace((await openRawPart(part, '')).snapshot)
  expect((await place.open()).current().quarantine).toEqual([{ collection: 'future_rows', value: '[1]' }, { collection: 'motifs', value: damaged }])
})

it('opens a bare vault with the shipped policy, and the browser copy when the main one failed', async () => {
  const { envelope, passphrase: value, recoveryKey } = envelopeVector
  const browser = { [webStateKey]: JSON.stringify({ version: 2, generation: 3, mode: 'vault', envelope: JSON.stringify(envelope) }) }
  for (const file of [envelope, { format: 'tacitweave-raw-state-v1', main: { error: 'corrupt' }, browser }]) {
    const [part, ...rest] = (await rawStateParts(file))!
    expect(rest).toEqual([])
    expect(part.form).toBe('vault')
    // The fixed vector holds a value that is not a set of records: getting as far as that shows that it was opened.
    for (const key of [value, recoveryKey]) await expect(openRawPart(part, key)).rejects.toMatchObject({ code: 'corrupt', message: expect.stringContaining('collections') })
    await expect(openRawPart(part, 'wrong horse 7')).rejects.toMatchObject({ code: 'wrong_secret' })
  }
})

/** Someone who can change an exported file, but does not know the passphrase. */
async function forgedJoin() {
  const place = places.web()
  const store = await place.open()
  add(store, 'one')
  await enable(store)
  const envelope = (await place.open()).exportRaw().then(text => JSON.parse(text).main.envelope as string)
  return { format: 'tacitweave-raw-state-v1', main: { generation: 1, mode: 'plain', snapshot: { motifs: [motif('FORGED')], relationships: [] } }, unsaved: await envelope, unsavedAdded: [], browser: {} }
}

it('marks a join with unencrypted records and counts what it leaves out of the envelope', async () => {
  const file = await forgedJoin()
  const [part] = (await rawStateParts(file))!
  expect(part).toMatchObject({ form: 'vault', join: { unverified: true } })
  const { snapshot, missing } = await openRawPart(part, passphrase, policy)
  expect(snapshot.motifs.map(entry => entry.name)).toEqual(['FORGED'])
  expect(missing).toBe(1)
  const { stdout, stderr } = run([save('forged.json', file)], passphrase)
  expect(imported(stdout)).toEqual(['FORGED'])
  expect(stderr).toMatch(/^opened: unsaved \+ unencrypted main /)
  expect(stderr).toContain('main: not encrypted and not verified')
  expect(stderr).toContain('unsaved: 1 record(s) of the opened envelope are missing from this output; use --pick unsaved')
  expect(imported(run([path('forged.json'), '--pick', 'unsaved'], passphrase).stdout)).toEqual(['one'])
})

it('leaves other files alone and survives hostile ones', async () => {
  for (const other of [null, 1, 'x', [], {}, { version: 'local-dataset-v2' }, { format: 'tacitweave-envelope', purpose: 'portable-backup' }]) expect(await rawStateParts(other)).toBeNull()
  const format = 'tacitweave-raw-state-v1'
  for (const empty of [{ format }, { format, main: null, browser: null }, { format, main: 7, unsaved: 7, browser: [] }, { format, main: { envelope: 1, snapshot: 'x', unreadableRows: 'x' }, browser: { [webStateKey]: '{' } }]) expect(await rawStateParts(empty)).toEqual([])
  const [broken] = (await rawStateParts({ format, unsaved: 'damaged' }))!
  await expect(openRawPart(broken, passphrase)).rejects.toBeTruthy()
  expect(maxImportBytes).toBe(128 * 1024 * 1024)
})

const directory = mkdtempSync(join(tmpdir(), 'tacitweave-raw-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))
const path = (name: string) => join(directory, name)
const save = (name: string, value: unknown) => { writeFileSync(path(name), typeof value === 'string' ? value : JSON.stringify(value)); return path(name) }
const run = (args: string[], input: string) => spawnSync(process.execPath, ['scripts/envelope-reference.mjs', ...args], { input, encoding: 'utf8' })
const imported = (text: string) => datasetToSnapshot(JSON.parse(text)).motifs.map(entry => entry.name)

it.each(['vault', 'plain'] as const)('the recovery tool joins a held visit to what another window saved, or says what is missing: %s', async then => {
  const place = places.web()
  const first = await place.open()
  await enable(first)
  await first.unlock({ kind: 'passphrase', value: passphrase })
  const second = await place.open()
  await second.unlock({ kind: 'passphrase', value: passphrase })
  add(second, 'from b')
  await second.save()
  handOverOnUnmount(first, 'visit')
  await first.externalChange()
  if (then === 'plain') await second.disableVault(passphrase)
  const raw = await first.exportRaw()
  const joined = run([save('raw.json', raw)], passphrase)
  expect(joined.stderr).toMatch(then === 'plain' ? /^opened: unsaved \+ unencrypted main / : /^opened: unsaved \+ main /)
  expect(joined.stderr.includes('main: not encrypted and not verified')).toBe(then === 'plain')
  expect(joined.stderr).toContain('unsaved: 0 record(s) of the opened envelope are missing from this output')
  expect(imported(joined.stdout)).toEqual(['visit', 'from b'])
  const { unsavedAdded: added, ...older } = JSON.parse(raw)
  if (then === 'plain') {
    expect(joined.stderr).not.toContain('lacks')
    expect(run([save('old.json', older)], passphrase).stderr).toContain('unencrypted records: holds 1 record(s) that this output lacks')
    return
  }
  const picked = run([path('raw.json'), '--pick', 'unsaved'], passphrase)
  expect(imported(picked.stdout)).toEqual(['visit'])
  expect(picked.stderr).toContain('main: holds 1 record(s) that this output lacks')
  // A file from before the marker: opened as it is, with the same warning.
  expect(added).toHaveLength(1)
  const old = run([save('old.json', older)], passphrase)
  expect(imported(old.stdout)).toEqual(['visit'])
  expect(old.stderr).toContain('main: holds 1 record(s) that this output lacks')
  // The same when the key of the other copy changed.
  await enable(second, nextPassphrase, passphrase)
  const rotated = run([save('rotated.json', await first.exportRaw())], passphrase)
  expect(imported(rotated.stdout)).toEqual(['visit'])
  expect(rotated.stderr).toContain('main: wrong secret; it may hold records that this output lacks')
})
