// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { lockoutStorageKey } from './app-lock'
import { cryptoPolicy } from './crypto'
import { FakeHost, tauri } from './fake-host.test-helper'
import { completeSnapshot, localDatasetFromSnapshot, parseLocalDataset } from './local-dataset'
import { LocalStore } from './local-store'
import { createRevisit } from './continuity'
import type { StateBackend } from './state-backend'
import { add, enable, kind, motif, Memory, names, nextPassphrase, open, passphrase, places, policy, reopen, secret, type Place } from './store.test-helper'

vi.mock('@tauri-apps/api/core', async () => {
  const { tauri } = await import('./fake-host.test-helper')
  return { invoke: (command: string, args?: Record<string, unknown>) => tauri.invoke(command, args) }
})

vi.setConfig({ testTimeout: 60_000 })
beforeEach(() => { tauri.host = new FakeHost() })

/** Records that arrive while the workspace unmounts, as a running visit or capture does. */
function handOverOnUnmount(store: LocalStore, name: string) {
  let accepted: boolean | null = null
  store.subscribe(() => { if (kind(store) !== 'open' && accepted === null) { accepted = false; accepted = add(store, name) } })
  return () => accepted
}

describe.each(Object.keys(places))('faults: %s', name => {
  let place: Place
  beforeEach(() => { place = places[name]() })
  const vault = async () => {
    const store = await place.open()
    add(store, 'one')
    await enable(store)
    await store.unlock(secret())
    return store
  }

  it.each(['plain', 'vault'])('an import that fails changes nothing: %s', async mode => {
    const store = mode === 'vault' ? await vault() : await place.open()
    add(store, 'precious')
    await store.save()
    const before = names(store)
    place.breakWrites(true)
    await expect(store.replace(completeSnapshot({ motifs: [motif('imported')] }))).rejects.toMatchObject({ code: name === 'web' ? 'quota' : 'disk_full' })
    expect(names(store)).toEqual(before)
    place.breakWrites(false)
    add(store, 'later')
    await store.save()
    expect(names(await reopen(place, secret()))).toEqual([...before, 'later'].sort())
    await store.replace(completeSnapshot({ motifs: [motif('imported')] }))
    expect(names(store)).toEqual(['imported'])
    expect(open(store).save.kind).toBe('saved')
    expect(names(await reopen(place, secret()))).toEqual(['imported'])
  })

  it('another window saves: a visit that ends because of it is there after unlocking', async () => {
    const first = await vault()
    const second = await place.open()
    await second.unlock(secret())
    add(second, 'from the second')
    second.update(snapshot => ({ ...snapshot, motifs: snapshot.motifs.filter(entry => entry.name !== 'one') }))
    await second.save()
    const accepted = handOverOnUnmount(first, 'visit')
    await first.externalChange()
    expect(accepted()).toBe(true)
    expect(first.getState()).toMatchObject({ kind: 'locked', unsaved: true, missed: false })
    expect(() => first.current()).toThrow('locked')
    await expect(first.unlock(secret('wrong horse 7'))).rejects.toMatchObject({ code: 'wrong_secret' })
    await first.unlock(secret())
    // Merged, so what the other window deleted stays deleted.
    expect(names(first)).toEqual(['from the second', 'visit'])
    expect(open(first).save.kind).toBe('saved')
    expect(names(await reopen(place, secret()))).toEqual(['from the second', 'visit'])
  })

  it('another window rotates the key: what cannot be kept is reported', async () => {
    const first = await vault()
    const second = await place.open()
    await second.unlock(secret())
    await enable(second, nextPassphrase, passphrase)
    handOverOnUnmount(first, 'visit')
    await first.externalChange()
    expect(first.getState()).toMatchObject({ kind: 'locked', unsaved: false, missed: true })
    await first.unlock(secret(nextPassphrase))
    expect(names(first)).toEqual(['one'])
  })

  it('a rotation while a visit is held reports the loss and still unlocks', async () => {
    const first = await vault()
    const second = await place.open()
    await second.unlock(secret())
    add(second, 'two')
    await second.save()
    handOverOnUnmount(first, 'visit')
    await first.externalChange()
    await enable(second, nextPassphrase, passphrase)
    await expect(first.unlock(secret(nextPassphrase))).rejects.toMatchObject({ code: 'held_lost' })
    expect(first.getState()).toMatchObject({ kind: 'locked', unsaved: false })
    await first.unlock(secret(nextPassphrase))
    expect(names(first)).toEqual(['one', 'two'])
  })

  it('a held visit joins the records after another window turned encryption off', async () => {
    const first = await vault()
    const second = await place.open()
    await second.unlock(secret())
    add(second, 'two')
    await second.save()
    handOverOnUnmount(first, 'visit')
    await first.externalChange()
    await second.disableVault(passphrase)
    await first.unlock(secret())
    expect(names(first)).toEqual(['one', 'two', 'visit'])
    expect(open(first)).toMatchObject({ mode: 'plain', save: { kind: 'saved' } })
  })

  it('follows a window that turned encryption off or deleted everything without unmounting', async () => {
    const first = await vault()
    const second = await place.open()
    await second.unlock(secret())
    const accepted = handOverOnUnmount(first, 'unexpected')
    await second.disableVault(passphrase)
    await first.externalChange()
    expect(open(first)).toMatchObject({ kind: 'open', mode: 'plain' })
    await second.clear()
    await first.externalChange()
    expect(names(first)).toEqual([])
    expect(accepted()).toBeNull()
    add(first, 'visit')
    await first.save()
    expect(names(await place.open())).toEqual(['visit'])
  })

  it('a lock request during the last step of a recovery is honoured', async () => {
    const store = await place.open()
    add(store, 'one')
    const recoveryKey = await enable(store)
    await store.unlock({ kind: 'recovery', value: recoveryKey })
    const setup = await store.prepareVault(nextPassphrase)
    const committing = setup.commit()
    // Past the check for a cancelled setup, before the write is finished.
    await Promise.resolve()
    await store.lock()
    await committing
    expect(kind(store)).toBe('locked')
    expect(() => store.current()).toThrow('locked')
    await store.unlock(secret(nextPassphrase))
    expect(names(store)).toEqual(['one'])
  })

  it('a vault under a retired suite opens only with a new key', async () => {
    const original = await vault()
    await original.lock()
    const [suite] = policy.suites
    const retired = { ...policy, defaultSuite: 'TW-TEST-2', suites: [{ ...suite, status: 'decrypt-only' as const }, { ...suite, id: 'TW-TEST-2', hash: 'SHA-512' as const }] }
    const store = new LocalStore({ ...(original as unknown as { options: { backend: StateBackend; storage: Memory } }).options, policy: retired })
    await store.load()
    expect(await store.unlock(secret())).toBe('new-passphrase')
    expect(kind(store)).toBe('locked')
    expect(add(store, 'refused')).toBe(false)
    await store.lock()
    expect(await store.unlock(secret())).toBe('new-passphrase')
    await enable(store, nextPassphrase)
    expect(place.dump()).toContain('TW-TEST-2')
    add(store, 'edited')
    await store.save()
    add(store, 'last')
    await store.lock()
    expect(store.getState()).toMatchObject({ kind: 'locked', unsaved: false })
    expect(await store.unlock(secret(nextPassphrase))).toBe('open')
    expect(names(store)).toEqual(['edited', 'last', 'one'])
  })
})

describe('desktop faults', () => {
  let place: Place
  let lost: 'no' | 'from the next commit' | 'yes' = 'no'
  beforeEach(() => {
    place = places.desktop()
    lost = 'no'
    // A commit takes effect, but neither its reply nor any later one arrives.
    tauri.invoke = async (command, args) => {
      const result = await tauri.host.invoke(command, args)
      if (lost !== 'no' && command.startsWith('commit')) lost = 'yes'
      if (lost === 'yes') throw 'database_error: reply lost'
      return result
    }
  })
  const withLostReply = async (run: () => Promise<unknown>) => {
    lost = 'from the next commit'
    await expect(run()).rejects.toBeTruthy()
    lost = 'no'
  }

  it('an import whose reply is lost and that is cancelled does not come back', async () => {
    const store = await place.open()
    add(store, 'precious')
    await store.save()
    await withLostReply(() => store.replace(completeSnapshot({ motifs: [motif('imported')] })))
    expect(names(store)).toEqual(['precious'])
    // It may be stored, so the window says that its own state is not.
    expect(open(store).save.kind).toBe('failed')
    await store.save()
    expect(names(await place.open())).toEqual(['precious'])
  })

  it('goes on after a lost save, a lock and an unlock', async () => {
    const store = await place.open()
    await enable(store)
    await store.unlock(secret())
    add(store, 'a')
    await withLostReply(() => store.save())
    lost = 'from the next commit'
    add(store, 'b')
    await store.lock()
    lost = 'no'
    expect(store.getState()).toMatchObject({ kind: 'locked', unsaved: true })
    await store.unlock(secret())
    expect(open(store).save.kind).toBe('saved')
    expect(names(await reopen(place, secret()))).toEqual(['a', 'b'])
  })

  it('adopts the key of an enable, a rotation or a disable that took effect unnoticed', async () => {
    const store = await place.open()
    add(store, 'one')
    await store.save()
    await withLostReply(() => enable(store))
    expect(open(store).mode).toBe('plain')
    add(store, 'two')
    await store.save()
    expect(open(store)).toMatchObject({ mode: 'vault', save: { kind: 'saved' } })
    expect(tauri.host.dump()).not.toContain('two')
    await withLostReply(() => enable(store, nextPassphrase, passphrase))
    add(store, 'three')
    await store.save()
    expect(names(await reopen(place, secret(nextPassphrase)))).toEqual(['one', 'three', 'two'])
    await withLostReply(() => store.disableVault(nextPassphrase))
    add(store, 'four')
    await store.save()
    expect(open(store).mode).toBe('plain')
    expect(names(await place.open())).toEqual(['four', 'one', 'three', 'two'])
  })

  it('repeats a setup whose first reply was lost', async () => {
    const store = await place.open()
    add(store, 'one')
    const recoveryKey = await enable(store)
    await store.unlock({ kind: 'recovery', value: recoveryKey })
    const setup = await store.prepareVault(nextPassphrase)
    await withLostReply(() => setup.commit())
    expect(kind(store)).toBe('locked')
    await setup.commit()
    expect(names(store)).toEqual(['one'])
    expect(names(await reopen(place, secret(nextPassphrase)))).toEqual(['one'])
  })

  it('never ends in a conflict with itself, whatever fails', async () => {
    let state = 1
    const random = () => { state = (state * 48_271) % 2_147_483_647; return state / 2_147_483_647 }
    for (let seed = 1; seed <= 120; seed += 1) {
      state = seed * 7919
      tauri.host = new FakeHost()
      place = places.desktop()
      let faults = true
      tauri.invoke = async (command, args) => {
        const luck = faults ? random() : 1
        if (luck < 0.15) throw 'database_busy'
        const result = await tauri.host.invoke(command, args)
        if (luck < 0.25) throw 'database_error: reply lost'
        return result
      }
      const store = await place.open()
      const added: string[] = []
      const secrets = [passphrase, nextPassphrase]
      const unlock = async () => {
        for (const value of secrets) {
          place.storage.values.delete(lockoutStorageKey)
          const result = await store.unlock(secret(value)).catch(() => null)
          if (result === 'new-passphrase') await enable(store, passphrase).catch(() => {})
          if (kind(store) === 'open') return
        }
      }
      const steps: Array<() => Promise<unknown>> = [
        async () => { const label = `${seed}-${added.length}`; if (add(store, label)) added.push(label) },
        () => store.save(),
        () => store.lock(),
        unlock,
        async () => { for (const value of secrets) await enable(store, secrets[Math.floor(random() * 2)], value) },
        async () => { for (const value of secrets) await store.disableVault(value) },
      ]
      for (let step = 0; step < 14; step += 1) {
        if (kind(store) === 'problem') await store.load()
        place.storage.values.delete(lockoutStorageKey)
        await steps[Math.floor(random() * steps.length)]().catch(() => {})
      }
      faults = false
      if (kind(store) === 'problem') await store.load()
      for (let attempt = 0; attempt < 3 && kind(store) === 'locked'; attempt += 1) await unlock()
      await store.save()
      expect(open(store), `seed ${seed}`).toMatchObject({ kind: 'open', save: { kind: 'saved' } })
      expect(names(store), `seed ${seed}`).toEqual([...added].sort())
      place.storage.values.delete(lockoutStorageKey)
      expect(names(await reopen(place, secret(), secret(nextPassphrase))), `seed ${seed}`).toEqual([...added].sort())
    }
  })

  it('shows old copies that nobody imported', async () => {
    tauri.host.unimported = ['/data/com.iceptless.tacitweave']
    const store = await place.open()
    expect(open(store).unimported).toEqual(['/data/com.iceptless.tacitweave'])
    add(store, 'one')
    await enable(store)
    await store.unlock(secret())
    expect(open(store)).toMatchObject({ leftovers: [], unimported: ['/data/com.iceptless.tacitweave'] })
  })
})

describe('web upgrade without enough space', () => {
  it('says that a retry cannot work, and the way it names does', async () => {
    const place = places.web()
    place.storage.capacity = 5_000_000
    const old = Array.from({ length: 11_000 }, (_, index) => motif(`old-${index}`))
    place.storage.values.set('tacitweave.motifs.v1', JSON.stringify(old))
    expect(place.dump().length).toBeGreaterThan(2_500_000)
    const store = await place.open()
    expect(open(store).save).toMatchObject({ kind: 'failed', error: { code: 'quota_old_copy' } })
    await expect(store.save()).rejects.toMatchObject({ code: 'quota_old_copy' })
    const exported = JSON.stringify(localDatasetFromSnapshot(store.current()))
    expect(await store.clear()).toEqual({ leftovers: [] })
    await store.replace(completeSnapshot(parseLocalDataset(exported)))
    expect(open(store).save.kind).toBe('saved')
    expect((await place.open()).current().motifs).toHaveLength(11_000)
  })
})

describe('halves of split characters', () => {
  const half = 'abc\ud83d'

  it('desktop refuses them, so import, stored data and notes are repaired and edits are refused', async () => {
    await expect(tauri.host.invoke('commit_plain', { snapshot: { name: half } })).rejects.toContain('invalid args')
    const place = places.desktop()
    const store = await place.open()
    const imported = parseLocalDataset(JSON.stringify(localDatasetFromSnapshot({ motifs: [{ ...motif('one'), name: half }, motif('\\ud83d'), motif('whole \u{1f600}')], relationships: [] })))
    await store.replace(completeSnapshot(imported))
    expect(names(await place.open())).toEqual(['\\ud83d', 'abc\ufffd', 'whole \u{1f600}'].sort())
    expect(store.update(snapshot => ({ ...snapshot, motifs: [{ ...motif('x'), name: half }] }))).toBe(false)
    expect(open(store).rejected).toBe('motifs')
    const revisit = createRevisit(store.current().motifs, store.current().motifs[0].id, { note: `${'n'.repeat(199)}\u{1f600}` })
    expect(revisit.continuity!.note).toBe('n'.repeat(199))
    expect(store.update(snapshot => ({ ...snapshot, motifs: [revisit, ...snapshot.motifs] }))).toBe(true)
    await store.save()
  })
})

it('uses the shipped policy only where the tests say so', () => expect(policy.defaultSuite).toBe(cryptoPolicy.defaultSuite))
