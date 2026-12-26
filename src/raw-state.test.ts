// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest'
import envelopeVector from './crypto/vectors/envelope-v2.json'
import legacyVectors from './crypto/vectors/legacy-v0.1.5.json'
import { FakeHost, tauri } from './fake-host.test-helper'
import { maxImportBytes } from './local-dataset'
import { openRawPart, rawStateParts, type RawPart } from './raw-state'
import { webStateKey } from './state-backend'
import { add, enable, motif, names, passphrase, places, policy, problem, secret } from './store.test-helper'

vi.mock('@tauri-apps/api/core', async () => {
  const { tauri } = await import('./fake-host.test-helper')
  return { invoke: (command: string, args?: Record<string, unknown>) => tauri.invoke(command, args) }
})

vi.setConfig({ testTimeout: 60_000 })
beforeEach(() => { tauri.host = new FakeHost() })

const parts = async (raw: string) => (await rawStateParts(JSON.parse(raw)))!
const recordNames = async (part: RawPart, value = '') => (await openRawPart(part, value, policy)).motifs.map(entry => entry.name).sort()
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
    await store.replace(await openRawPart(found[0], passphrase, policy))
    expect(names(await place.open())).toEqual(['saved', 'unsaved'])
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
    expect((await openRawPart(found[0], legacyVectors.state.secret)).field.positions).toEqual(legacyVectors.snapshot.field.positions)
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
  await store.replace(await openRawPart(part, ''))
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

it('leaves other files alone and survives hostile ones', async () => {
  for (const other of [null, 1, 'x', [], {}, { version: 'local-dataset-v2' }, { format: 'tacitweave-envelope', purpose: 'portable-backup' }]) expect(await rawStateParts(other)).toBeNull()
  const format = 'tacitweave-raw-state-v1'
  for (const empty of [{ format }, { format, main: null, browser: null }, { format, main: 7, unsaved: 7, browser: [] }, { format, main: { envelope: 1, snapshot: 'x', unreadableRows: 'x' }, browser: { [webStateKey]: '{' } }]) expect(await rawStateParts(empty)).toEqual([])
  const [broken] = (await rawStateParts({ format, unsaved: 'damaged' }))!
  await expect(openRawPart(broken, passphrase)).rejects.toBeTruthy()
  expect(maxImportBytes).toBe(128 * 1024 * 1024)
})
