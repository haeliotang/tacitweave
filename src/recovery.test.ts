// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest'
import legacyVectors from './crypto/vectors/legacy-v0.1.5.json'
import { FakeHost, tauri } from './fake-host.test-helper'
import { webStateKey } from './state-backend'
import { add, enable, kind, motif, names, nextPassphrase, open, passphrase, places, problem, reopen, secret, type Place } from './store.test-helper'

vi.mock('@tauri-apps/api/core', async () => {
  const { tauri } = await import('./fake-host.test-helper')
  return { invoke: (command: string, args?: Record<string, unknown>) => tauri.invoke(command, args) }
})

const keys = { motifs: 'tacitweave.motifs.v1', field: 'tacitweave.field-layout.v1', encrypted: 'tacitweave.encrypted-state.v1', lock: 'tacitweave.app-lock.v1' }
const legacy = JSON.stringify(legacyVectors.state.payload)
const pin = legacyVectors.state.secret
const position = legacyVectors.snapshot.field.positions
const oldValues = (place: Place) => [...place.storage.values.keys()].filter(key => key !== webStateKey && key !== 'tacitweave.app-lock-lockout.v1')

// Real key derivation, on machines that also run other suites.
vi.setConfig({ testTimeout: 60_000 })
beforeEach(() => { tauri.host = new FakeHost() })

const legacyPlaces: Record<string, () => Place> = {
  'web copy, web': () => { const place = places.web(); place.storage.values.set(keys.encrypted, legacy); place.storage.values.set(keys.lock, '{"version":"app-lock-v1"}'); return place },
  'web copy, desktop': () => { const place = places.desktop(); place.storage.values.set(keys.encrypted, legacy); return place },
  'host row': () => { const place = places.desktop(); tauri.host.rows.set('encrypted', legacy); tauri.host.generation = 1; return place },
  'the same in both': () => { const place = places.desktop(); tauri.host.rows.set('encrypted', legacy); place.storage.values.set(keys.encrypted, legacy); return place },
}

describe.each(Object.keys(legacyPlaces))('v0.1.5 ciphertext: %s', name => {
  it('opens with the old PIN only to set a new passphrase, and stays until that is confirmed', async () => {
    const place = legacyPlaces[name]()
    const store = await place.open()
    expect(store.getState()).toMatchObject({ kind: 'locked', form: 'legacy' })
    const has = () => place.dump().includes(legacyVectors.state.payload.ciphertext)
    await expect(store.unlock(secret('0000'))).rejects.toMatchObject({ code: 'wrong_secret' })
    expect(await store.unlock(secret(pin))).toBe('new-passphrase')
    expect(kind(store)).toBe('locked')
    await expect(store.prepareVault(pin)).rejects.toMatchObject({ code: 'weak_secret' })
    const setup = await store.prepareVault(passphrase)
    expect(has()).toBe(true)
    await setup.commit()
    expect(open(store)).toMatchObject({ kind: 'open', mode: 'vault' })
    expect(store.current().field.positions).toEqual(position)
    expect(has()).toBe(false)
    expect(oldValues(place)).toEqual([])
    const later = await place.open()
    await expect(later.unlock(secret(pin))).rejects.toMatchObject({ code: 'wrong_secret' })
    await later.unlock(secret())
    expect(later.current().field.positions).toEqual(position)
    await later.lock()
    await later.unlock({ kind: 'recovery', value: setup.recoveryKey })
  })

  it('loses nothing when any step of the change fails', async () => {
    for (const when of ['before', 'after'] as const) for (let step = 1, hit = true; hit; step += 1) {
      tauri.host = new FakeHost()
      const place = legacyPlaces[name]()
      const store = await place.open()
      await store.unlock(secret(pin))
      const finish = place.failAt(step, when)
      await enable(store).catch(() => {})
      hit = finish()
      const later = await place.open()
      const label = `step ${step}, ${when}`
      if (kind(later) === 'problem') {
        // Both forms are still there; the user can keep the new one.
        expect(problem(later).reason, label).toBe('conflict')
        await later.keepSource(problem(later).sources[0])
        await later.unlock(secret())
      } else if ((later.getState() as { form: string }).form === 'legacy') {
        await later.unlock(secret(pin))
        await enable(later)
      } else await later.unlock(secret())
      expect(later.current().field.positions, label).toEqual(position)
      await later.lock()
      expect(oldValues(place), label).toEqual([])
    }
  })
})

describe.each(Object.keys(places))('v0.1.5 plaintext copies: %s', name => {
  let place: Place
  beforeEach(() => {
    place = places[name]()
    place.storage.values.set(keys.motifs, JSON.stringify([motif('old')]))
    place.storage.values.set(keys.field, JSON.stringify({ version: 'field-layout-v1', positions: { 'motif:a': { x: 0.1, y: 0.2 } }, links: [] }))
  })

  it('moves them once and removes them after reading back', async () => {
    const store = await place.open()
    expect(names(store)).toEqual(['old'])
    expect(oldValues(place)).toEqual([])
    const later = await place.open()
    expect(names(later)).toEqual(['old'])
    expect(later.current().field.positions).toEqual({ 'motif:a': { x: 0.1, y: 0.2 } })
  })

  it('keeps them when any step fails, and finishes on a later start', async () => {
    const before = new Map(place.storage.values)
    for (const when of ['before', 'after'] as const) for (let step = 1, hit = true; hit; step += 1) {
      tauri.host = new FakeHost()
      place.storage.values = new Map(before)
      const finish = place.failAt(step, when)
      const store = await place.open()
      hit = finish()
      if (kind(store) === 'open') expect(names(store)).toEqual(['old'])
      const later = await place.open()
      expect(names(later), `step ${step}, ${when}`).toEqual(['old'])
      expect(oldValues(place)).toEqual([])
    }
  })

  it('sets an unreadable old value aside instead of losing it', async () => {
    place.storage.values.set(keys.motifs, 'not json')
    const store = await place.open()
    expect(open(store).snapshot.quarantine).toEqual([{ collection: 'motifs', value: 'not json' }])
    expect((await place.open()).current().quarantine).toEqual([{ collection: 'motifs', value: 'not json' }])
  })

  it('reports different data in both places and changes neither until the user chooses', async () => {
    place.storage.values.delete(keys.motifs)
    place.storage.values.delete(keys.field)
    const first = await place.open()
    add(first, 'main')
    await first.save()
    place.storage.values.set(keys.motifs, JSON.stringify([motif('old')]))
    const before = place.dump()
    const store = await place.open()
    expect(problem(store)).toMatchObject({ kind: 'problem', reason: 'conflict', sources: [{ place: 'main', count: 1 }, { place: 'old-web', count: 1 }] })
    expect(add(store, 'x')).toBe(false)
    await store.save()
    expect(place.dump()).toBe(before)
    const raw = await store.exportRaw()
    expect(raw).toContain('main')
    expect(raw).toContain('old')
    await store.keepSource(problem(store).sources[1])
    expect(names(store)).toEqual(['old'])
    expect(oldValues(place)).toEqual([])
    expect(names(await place.open())).toEqual(['old'])
  })

  it('removes an old copy that the main store already contains', async () => {
    const values = new Map(place.storage.values)
    const store = await place.open()
    add(store, 'newer')
    await store.save()
    for (const [key, value] of values) if (key !== webStateKey) place.storage.values.set(key, value)
    const later = await place.open()
    expect(names(later)).toEqual(['newer', 'old'])
    expect(oldValues(place)).toEqual([])
  })

  it('never puts an old plaintext copy over a vault, nor removes it unasked', async () => {
    const values = new Map(place.storage.values)
    const store = await place.open()
    await enable(store)
    for (const [key, value] of values) if (key !== webStateKey) place.storage.values.set(key, value)
    const later = await place.open()
    expect(problem(later).reason).toBe('conflict')
    await later.keepSource(problem(later).sources.find(source => source.form === 'vault')!)
    expect(kind(later)).toBe('locked')
    expect(oldValues(place).length).toBeGreaterThan(0)
    await later.unlock(secret())
    expect(names(later)).toEqual(['old'])
    expect(oldValues(place)).toEqual([])
  })
})

describe('desktop conflicts', () => {
  it('settles an envelope next to plaintext rows, keeping the chosen one', async () => {
    for (const keep of ['vault', 'plain'] as const) {
      tauri.host = new FakeHost()
      const place = places.desktop()
      const store = await place.open()
      add(store, 'sealed')
      await enable(store)
      tauri.host.rows.set('motifs', JSON.stringify([motif('row')]))
      tauri.host.rows.set('relationships', '[]')
      const later = await place.open()
      const before = tauri.host.dump()
      expect(problem(later).sources.map(source => source.form)).toEqual(['plain', 'vault'])
      await later.keepSource(problem(later).sources.find(source => source.form === keep)!)
      if (keep === 'vault') {
        expect(tauri.host.dump()).toBe(before)
        await later.unlock(secret())
      }
      expect(names(later)).toEqual([keep === 'vault' ? 'sealed' : 'row'])
      expect(kind(await place.open())).toBe(keep === 'vault' ? 'locked' : 'open')
    }
  })
})

describe('deleting', () => {
  it('lists what could not be deleted', async () => {
    const place = places.desktop()
    const store = await place.open()
    add(store, 'one')
    await store.save()
    tauri.host.leftovers = ['/data/familiweave.db']
    expect(await store.clear()).toEqual({ leftovers: ['/data/familiweave.db'], remnants: 'none' })
    add(store, 'two')
    await store.save()
    tauri.host.fault = { at: 1, when: 'before', error: 'database_busy' }
    expect((await store.clear()).leftovers.join()).toContain('database_busy')
    // The records are still there, and are shown rather than hidden.
    expect(names(store)).toEqual(['two'])
  })

  it('says whether the current database still holds records, and never names it as a leftover', async () => {
    const place = places.desktop()
    const store = await place.open()
    add(store, 'one')
    await store.save()
    tauri.host.clearFails = true
    expect(await store.clear()).toEqual({ leftovers: [], remnants: 'records' })
    expect(names(store)).toEqual(['one'])
    tauri.host.clearFails = 'linked'
    expect(await store.clear()).toEqual({ leftovers: [], remnants: 'linked' })
    Object.assign(tauri.host, { clearFails: false, vacuumFails: true })
    expect(await store.clear()).toEqual({ leftovers: [], remnants: 'traces' })
    expect(names(store)).toEqual([])
    tauri.host.vacuumFails = false
    expect(await store.clear()).toEqual({ leftovers: [], remnants: 'none' })
  })

  it('works on a locked vault without the passphrase', async () => {
    for (const name of Object.keys(places)) {
      tauri.host = new FakeHost()
      const place = places[name]()
      const store = await place.open()
      add(store, 'one')
      await enable(store)
      expect(await store.clear()).toEqual({ leftovers: [], remnants: 'none' })
      expect(place.dump()).not.toContain('tacitweave-envelope')
      expect(names(await place.open())).toEqual([])
    }
  })
})

describe('replies that never arrive', () => {
  it('continues from a write that took effect although even the check failed', async () => {
    const place = places.desktop()
    const store = await place.open()
    await enable(store)
    await store.unlock(secret())
    const { invoke } = tauri
    let cut = false
    tauri.invoke = async (command, args) => {
      const result = await invoke(command, args)
      if (cut) throw new Error('connection lost')
      return result
    }
    cut = true
    add(store, 'first')
    await expect(store.save()).rejects.toBeTruthy()
    expect(open(store).save.kind).toBe('failed')
    cut = false
    add(store, 'second')
    await store.save()
    expect(names(await reopen(place, secret(), secret(nextPassphrase)))).toEqual(['first', 'second'])
    tauri.invoke = (command, args) => tauri.host.invoke(command, args)
  })
})
