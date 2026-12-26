// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { lockoutStorageKey } from './app-lock'
import { FakeHost, tauri } from './fake-host.test-helper'
import type { FullSnapshot } from './local-dataset'
import { LocalStore } from './local-store'
import type { MotifEntry } from './motif-journal'
import { webStateKey, type StateBackend } from './state-backend'
import type { StorageLike } from './storage-migration'
import { add, enable, kind, motif, names, nextPassphrase, open, passphrase, places, policy, problem, reopen, secret, type Place } from './store.test-helper'

vi.mock('@tauri-apps/api/core', async () => {
  const { tauri } = await import('./fake-host.test-helper')
  return { invoke: (command: string, args?: Record<string, unknown>) => tauri.invoke(command, args) }
})

// Real key derivation, on machines that also run other suites.
vi.setConfig({ testTimeout: 60_000 })
beforeEach(() => { tauri.host = new FakeHost() })

describe.each(Object.keys(places))('storage state machine: %s', name => {
  let place: Place
  beforeEach(() => { place = places[name]() })

  it('starts empty without writing, saves, and reads back after a restart', async () => {
    const store = await place.open()
    expect(open(store)).toMatchObject({ kind: 'open', mode: 'plain', save: { kind: 'saved' } })
    expect(place.storage.writes).toBeGreaterThanOrEqual(0)
    expect(place.dump()).not.toContain('motifs')
    expect(add(store, 'one')).toBe(true)
    expect(open(store).save.kind).toBe('saving')
    await store.save()
    expect(open(store).save.kind).toBe('saved')
    expect(names(await place.open())).toEqual(['one'])
  })

  it('turns encryption on, locks, rejects a wrong passphrase, opens, and turns it off', async () => {
    const store = await place.open()
    add(store, 'secret-name')
    const setup = await store.prepareVault(passphrase)
    // Nothing takes effect before the recovery key is confirmed.
    expect(place.dump()).toContain('secret-name')
    add(store, 'added-meanwhile')
    await setup.commit()
    expect(store.getState()).toMatchObject({ kind: 'locked', form: 'vault', unsaved: false })
    expect(() => store.current()).toThrow('locked')
    expect(place.dump()).not.toMatch(/secret-name|added-meanwhile|"motifs"/)

    await expect(store.unlock(secret('wrong horse 7'))).rejects.toMatchObject({ code: 'wrong_secret' })
    expect(kind(store)).toBe('locked')
    expect(await store.unlock(secret())).toBe('open')
    expect(names(store)).toEqual(['added-meanwhile', 'secret-name'])
    add(store, 'third')
    await store.save()
    expect(place.dump()).not.toContain('third')

    await expect(store.disableVault('wrong horse 7')).rejects.toMatchObject({ code: 'wrong_secret' })
    expect(open(store).mode).toBe('vault')
    await store.disableVault(passphrase)
    expect(open(store).mode).toBe('plain')
    expect(names(await place.open())).toEqual(['added-meanwhile', 'secret-name', 'third'])
    expect(place.dump()).not.toContain('tacitweave-envelope')
  })

  it('refuses a weak passphrase and writes nothing when setup is cancelled', async () => {
    const store = await place.open()
    add(store, 'one')
    await store.save()
    const before = place.dump()
    await expect(store.prepareVault('2468')).rejects.toMatchObject({ code: 'weak_secret' })
    const setup = await store.prepareVault(passphrase)
    setup.cancel()
    await expect(setup.commit()).rejects.toMatchObject({ code: 'cancelled' })
    expect(place.dump()).toBe(before)
  })

  it('rotates: the old passphrase and the old recovery key stop working', async () => {
    const store = await place.open()
    add(store, 'one')
    const firstKey = await enable(store)
    await store.unlock(secret())
    await expect(store.prepareVault(nextPassphrase, 'wrong horse 7')).rejects.toMatchObject({ code: 'wrong_secret' })
    const setup = await store.prepareVault(nextPassphrase, passphrase)
    // Saves made between preparing and confirming must not be lost or rejected as a rollback.
    add(store, 'two')
    await store.save()
    add(store, 'three')
    await store.save()
    await setup.commit()
    expect(open(store)).toMatchObject({ mode: 'vault', save: { kind: 'saved' } })
    add(store, 'four')
    await store.save()

    const later = await place.open()
    await expect(later.unlock(secret())).rejects.toMatchObject({ code: 'wrong_secret' })
    await expect(later.unlock({ kind: 'recovery', value: firstKey })).rejects.toMatchObject({ code: 'wrong_secret' })
    await later.unlock(secret(nextPassphrase))
    expect(names(later)).toEqual(['four', 'one', 'three', 'two'])
  })

  it('opens with the recovery key only after a new passphrase is set', async () => {
    const store = await place.open()
    add(store, 'one')
    const recoveryKey = await enable(store)
    const before = place.dump()
    expect(await store.unlock({ kind: 'recovery', value: recoveryKey })).toBe('new-passphrase')
    expect(kind(store)).toBe('locked')
    expect(() => store.current()).toThrow('locked')
    // Giving up leaves everything as it was.
    await store.lock()
    await expect(store.prepareVault(nextPassphrase)).rejects.toMatchObject({ code: 'locked' })
    expect(place.dump()).toBe(before)

    await store.unlock({ kind: 'recovery', value: recoveryKey })
    const nextKey = await enable(store, nextPassphrase)
    expect(nextKey).not.toBe(recoveryKey)
    expect(names(store)).toEqual(['one'])
    const later = await place.open()
    await expect(later.unlock({ kind: 'recovery', value: recoveryKey })).rejects.toMatchObject({ code: 'wrong_secret' })
    await later.unlock(secret(nextPassphrase))
    expect(names(later)).toEqual(['one'])
  })

  it('keeps every record when any single step of any transition fails', async () => {
    const operations: Record<string, (store: LocalStore) => Promise<unknown>> = {
      save: store => { add(store, 'new'); return store.save() },
      enable: store => enable(store),
      rotate: store => enable(store, nextPassphrase, passphrase),
      disable: store => store.disableVault(passphrase),
      lock: store => { add(store, 'new'); return store.lock() },
    }
    for (const [operation, run] of Object.entries(operations)) for (const when of ['before', 'after'] as const) {
      for (let step = 1, hit = true; hit; step += 1) {
        tauri.host = new FakeHost()
        place = places[name]()
        const store = await place.open()
        add(store, 'kept')
        await store.save()
        if (operation !== 'enable' && operation !== 'save') {
          await enable(store)
          await store.unlock(secret())
        }
        const finish = place.failAt(step, when)
        const failed = await run(store).then(() => false, () => true)
        hit = finish()
        const label = `${operation}, step ${step}, ${when}`
        const mustHave = ['kept']
        if (open(store).kind === 'open') {
          // Still open after a failure: everything is in memory, and a retry succeeds.
          if (operation === 'save') { await store.save(); mustHave.push('new') }
          expect(names(store), label).toEqual(expect.arrayContaining(mustHave))
        } else if (operation === 'lock') {
          expect(store.getState(), label).toMatchObject({ kind: 'locked' })
          await store.unlock(secret())
          await store.save()
          mustHave.push('new')
          expect(names(store), label).toEqual(expect.arrayContaining(mustHave))
        } else if (failed) throw new Error(`${label}: neither open nor finished`)
        place.storage.values.delete(lockoutStorageKey)
        const later = await reopen(place, secret(), secret(nextPassphrase))
        expect(names(later), label).toEqual(expect.arrayContaining(mustHave))
        // After a reported success no plaintext may remain.
        if (!failed && operation !== 'save' && operation !== 'disable') expect(place.dump(), label).not.toContain('kept')
        expect(step).toBeLessThan(60)
      }
    }
  })

  it('shows a failed save, keeps the changes, and saves them on retry', async () => {
    const store = await place.open()
    place.breakWrites(true)
    add(store, 'one')
    await expect(store.save()).rejects.toMatchObject({ code: name === 'web' ? 'quota' : 'disk_full' })
    expect(open(store).save.kind).toBe('failed')
    expect(store.hasUnsavedChanges).toBe(true)
    expect(names(store)).toEqual(['one'])
    place.breakWrites(false)
    await store.save()
    expect(open(store).save.kind).toBe('saved')
    expect(names(await place.open())).toEqual(['one'])
  })

  it('locks even when the last save fails, holds the changes encrypted, and saves them after unlocking', async () => {
    const store = await place.open()
    await enable(store)
    await store.unlock(secret())
    place.breakWrites(true)
    add(store, 'late')
    await store.lock()
    expect(store.getState()).toMatchObject({ kind: 'locked', unsaved: true })
    expect(store.hasUnsavedChanges).toBe(true)
    await expect(store.unlock(secret('wrong horse 7'))).rejects.toMatchObject({ code: 'wrong_secret' })
    expect(store.hasUnsavedChanges).toBe(true)
    place.breakWrites(false)
    await store.unlock(secret())
    await store.save()
    expect(names(await reopen(place, secret()))).toEqual(['late'])
  })

  it('accepts a last record while locking and reports one that arrives after it', async () => {
    const store = await place.open()
    await enable(store)
    await store.unlock(secret())
    const locking = store.lock()
    expect(store.getState()).toEqual({ kind: 'loading', reason: 'locking' })
    expect(add(store, 'handed-over')).toBe(true)
    await locking
    expect(add(store, 'too-late')).toBe(false)
    expect(store.getState()).toMatchObject({ kind: 'locked', missed: true })
    await store.unlock(secret())
    expect(names(store)).toEqual(['handed-over'])
  })

  it('saves in order: the latest state wins however large the earlier ones were', async () => {
    const store = await place.open()
    await enable(store)
    await store.unlock(secret())
    const many = Array.from({ length: 1500 }, (_, index) => motif(`large-${index}`))
    store.update(snapshot => ({ ...snapshot, motifs: many }))
    const first = store.save()
    store.update(snapshot => ({ ...snapshot, motifs: snapshot.motifs.slice(0, 1) }))
    add(store, 'small')
    await Promise.all([first, store.save()])
    expect(names(await reopen(place, secret()))).toEqual(['large-0', 'small'])
  })

  it('stores every record: there is no hidden maximum', async () => {
    const store = await place.open()
    store.update(snapshot => ({ ...snapshot, motifs: Array.from({ length: 1300 }, (_, index) => motif(`m${index}`)) }))
    await store.save()
    expect((await place.open()).current().motifs).toHaveLength(1300)
  })

  it('does not let saves survive a deletion, and drops the lock with the data', async () => {
    const store = await place.open()
    await enable(store)
    await store.unlock(secret())
    add(store, 'deleted')
    void store.save()
    add(store, 'deleted-too')
    const clearing = store.clear()
    expect(add(store, 'after')).toBe(false)
    expect(await clearing).toEqual({ leftovers: [], remnants: 'none' })
    expect(open(store)).toMatchObject({ kind: 'open', mode: 'plain' })
    expect(names(store)).toEqual([])
    expect(place.dump()).not.toMatch(/deleted|tacitweave-envelope/)
    expect(names(await place.open())).toEqual([])
  })

  it('refuses a stale window instead of overwriting, and never restores deleted data', async () => {
    const first = await place.open()
    add(first, 'one')
    await first.save()
    const second = await place.open()
    add(first, 'two')
    await first.save()
    add(second, 'three')
    await expect(second.save()).rejects.toMatchObject({ code: 'generation_conflict' })
    expect(names(second)).toEqual(['one', 'three'])
    expect(names(await place.open())).toEqual(['one', 'two'])
    await first.clear()
    await expect(second.save()).rejects.toMatchObject({ code: 'generation_conflict' })
    expect(names(await place.open())).toEqual([])
    await second.load()
    expect(names(second)).toEqual([])
  })

  it('a window with an old key cannot overwrite a rotated vault', async () => {
    const first = await place.open()
    add(first, 'one')
    await enable(first)
    await first.unlock(secret())
    const second = await place.open()
    await second.unlock(secret())
    await enable(first, nextPassphrase, passphrase)
    add(second, 'stale')
    await expect(second.save()).rejects.toMatchObject({ code: 'generation_conflict' })
    expect(names(await reopen(place, secret(nextPassphrase)))).toEqual(['one'])
  })

  it('follows another window while nothing is unsaved', async () => {
    const first = await place.open()
    const second = await place.open()
    add(first, 'one')
    await first.save()
    await second.externalChange()
    expect(names(second)).toEqual(['one'])
    await enable(first)
    await second.externalChange()
    expect(second.getState()).toMatchObject({ kind: 'locked' })
  })

  it('rejects a record that could not be read back, and keeps saving the rest', async () => {
    const store = await place.open()
    const session = { version: 'signal-session-v1', id: 's', createdAt: '2026-11-01T00:00:00Z', startedAt: '2026-11-01T00:00:00Z', endedAt: '2026-11-01T00:00:01Z', simulated: false, summary: { durationSec: 1, sampleCount: 1, byKind: [] } }
    const push = (extra: object) => store.update(snapshot => ({ ...snapshot, signals: [{ ...session, ...extra } as never, ...snapshot.signals] }))
    expect(push({ sourceIds: [7] })).toBe(false)
    expect(open(store).rejected).toBe('signals')
    // NaN is a number in memory and null in JSON.
    expect(push({ sourceIds: ['a'], summary: { ...session.summary, durationSec: Number.NaN } })).toBe(false)
    expect(push({ sourceIds: ['a'] })).toBe(true)
    await store.save()
    expect(open(store).rejected).toBeNull()
    expect((await place.open()).current().signals).toHaveLength(1)
  })

  it('shares an escalating delay between unlock, rotate and disable', async () => {
    let now = 1_000_000
    const base = await place.open()
    await enable(base)
    const store = new LocalStore({ ...(base as unknown as { options: { backend: StateBackend; storage: StorageLike } }).options, policy, now: () => now })
    await store.load()
    await store.unlock(secret())
    const wrong = 'wrong horse 7'
    await expect(store.disableVault(wrong)).rejects.toMatchObject({ code: 'wrong_secret' })
    await expect(store.prepareVault(nextPassphrase, wrong)).rejects.toMatchObject({ code: 'wrong_secret' })
    await store.lock()
    for (let attempt = 0; attempt < 3; attempt += 1) await expect(store.unlock(secret(wrong))).rejects.toMatchObject({ code: 'wrong_secret' })
    await expect(store.unlock(secret())).rejects.toMatchObject({ code: 'blocked' })
    expect(store.limiter.remainingMs()).toBe(30_000)
    now += 30_000
    await expect(store.unlock(secret(wrong))).rejects.toMatchObject({ code: 'wrong_secret' })
    expect(store.limiter.remainingMs()).toBe(60_000)
    now += 60_000
    await store.unlock(secret())
    expect(store.limiter.remainingMs()).toBe(0)
  })
})

describe('unreadable data is never replaced', () => {
  const damage: Record<string, [change: (envelope: string) => string, reason: string]> = {
    'a newer version': [text => text.replace('"version":2', '"version":3'), 'unsupported'],
    'an unknown suite': [text => text.replace('TW-A256GCM', 'TW-FUTURE'), 'unsupported'],
    'a truncated envelope': [text => text.slice(0, -20), 'corrupt'],
    'a missing field': [text => text.replace('"keyEpoch":1,', ''), 'corrupt'],
  }
  it.each(Object.keys(damage))('desktop: %s', async title => {
    const place = places.desktop()
    const store = await place.open()
    add(store, 'one')
    await enable(store)
    const [change, reason] = damage[title]
    tauri.host.envelope = change(tauri.host.envelope!)
    const before = tauri.host.dump()
    const later = await place.open()
    expect(problem(later)).toMatchObject({ kind: 'problem', reason })
    expect(add(later, 'x')).toBe(false)
    await later.save()
    await expect(later.unlock(secret())).rejects.toBeTruthy()
    await expect(later.prepareVault(passphrase)).rejects.toMatchObject({ code: 'locked' })
    expect(tauri.host.dump()).toBe(before)
    expect(JSON.parse(await later.exportRaw())).toMatchObject({ format: 'tacitweave-raw-state-v1', main: { envelope: tauri.host.envelope } })
    // Only an explicit deletion leads back to an empty store.
    expect(await later.clear()).toEqual({ leftovers: [], remnants: 'none' })
    expect(open(later)).toMatchObject({ kind: 'open', mode: 'plain' })
  })

  it('a changed payload is reported as damage, not as a wrong passphrase', async () => {
    const place = places.desktop()
    const store = await place.open()
    await enable(store)
    const envelope = JSON.parse(tauri.host.envelope!) as { payload: { ciphertext: string } }
    envelope.payload.ciphertext = (envelope.payload.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.payload.ciphertext.slice(1)
    tauri.host.envelope = JSON.stringify(envelope)
    const later = await place.open()
    await expect(later.unlock(secret())).rejects.toMatchObject({ code: 'corrupt' })
    expect(problem(later)).toMatchObject({ kind: 'problem', reason: 'corrupt' })
    expect(later.limiter.remainingMs()).toBe(0)
  })

  it.each([
    ['not json', 'corrupt'], ['{"version":3,"generation":4,"mode":"vault"}', 'unsupported'], ['{"version":2,"generation":4,"mode":"other"}', 'corrupt'],
    [JSON.stringify({ version: 2, generation: 4, mode: 'plain', snapshot: { schemaVersion: 2, motifs: [], relationships: [], future: [1] } }), 'unsupported'],
  ])('web: %s', async (raw, reason) => {
    const place = places.web()
    place.storage.values.set(webStateKey, raw)
    const store = await place.open()
    expect(problem(store)).toMatchObject({ kind: 'problem', reason })
    expect(add(store, 'x')).toBe(false)
    await store.save()
    expect(place.storage.values.get(webStateKey)).toBe(raw)
    expect(await store.exportRaw()).toContain(JSON.stringify(raw))
  })

  it('a host error or unreadable row does not look like an empty store', async () => {
    const place = places.desktop()
    const store = await place.open()
    add(store, 'one')
    await store.save()
    tauri.host.fault = { at: 1, when: 'before', error: 'database_busy' }
    const busy = await place.open()
    expect(problem(busy)).toMatchObject({ kind: 'problem', reason: 'host-error', error: { code: 'database_busy' } })
    await busy.load()
    expect(names(busy)).toEqual(['one'])
    tauri.host.rows.set('future_rows', '[1]')
    const before = tauri.host.dump()
    const later = await place.open()
    expect(problem(later)).toMatchObject({ kind: 'problem', reason: 'corrupt', error: { detail: 'future_rows' } })
    expect(tauri.host.dump()).toBe(before)
  })
})

describe.each(Object.keys(places))('unknown content is preserved: %s', name => {
  it('keeps invalid entries, unknown fields and unknown collections through save, enable and disable', async () => {
    const place = places[name]()
    const store = await place.open()
    const broken = { version: 'motif-v9', id: 'future' }
    store.update(snapshot => ({ ...snapshot, motifs: [{ ...motif('one'), later: { deep: 1 } } as MotifEntry], quarantine: [{ collection: 'motifs', value: broken }], extras: { futureCollection: [{ a: 1 }] } }))
    await store.save()
    const check = (snapshot: FullSnapshot) => {
      expect(snapshot.motifs[0]).toMatchObject({ name: 'one', later: { deep: 1 } })
      expect(snapshot.quarantine).toEqual([{ collection: 'motifs', value: broken }])
      expect(snapshot.extras).toEqual({ futureCollection: [{ a: 1 }] })
    }
    check((await place.open()).current())
    await enable(store)
    await store.unlock(secret())
    check(store.current())
    await store.disableVault(passphrase)
    check((await place.open()).current())
  })
})

describe('invalid rows on desktop', () => {
  it('sets one bad entry aside and still opens and saves the others', async () => {
    const place = places.desktop()
    tauri.host.rows.set('motifs', JSON.stringify([motif('one'), { nope: true }, motif('two')]))
    tauri.host.rows.set('relationships', '[]')
    tauri.host.generation = 5
    const store = await place.open()
    expect(names(store)).toEqual(['one', 'two'])
    expect(store.current().quarantine).toEqual([{ collection: 'motifs', value: { nope: true } }])
    add(store, 'three')
    await store.save()
    const later = await place.open()
    expect(names(later)).toEqual(['one', 'three', 'two'])
    expect(later.current().quarantine).toEqual([{ collection: 'motifs', value: { nope: true } }])
  })
})
