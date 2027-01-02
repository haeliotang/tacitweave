// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, it, vi } from 'vitest'
import { lockoutStorageKey } from './app-lock'
import { FakeHost, tauri } from './fake-host.test-helper'
import { completeSnapshot } from './local-dataset'
import type { LocalStore, VaultSetup } from './local-store'
import { openRawPart, rawStateParts } from './raw-state'
import { webStateKey } from './state-backend'
import { add, kind, motif, names, nextPassphrase, passphrase, places, policy, secret, settled, type Place } from './store.test-helper'

vi.mock('@tauri-apps/api/core', async () => {
  const { tauri } = await import('./fake-host.test-helper')
  return { invoke: (command: string, args?: Record<string, unknown>) => tauri.invoke(command, args) }
})

/**
 * Random users of LocalStore. The model knows only what a user can see: which
 * records were accepted, what each window shows, and what was asked for.
 */
interface Window {
  store: LocalStore
  /** Accepted here and not yet shown as saved. */
  waiting: Set<string>
  /** Another window changed storage and the event has not arrived. */
  event: boolean
  /** No event is outstanding since the last change by another window. */
  informed: boolean
  setup: VaultSetup | null
  /** The user asked to drop what is not saved. */
  discarding: boolean
  /** A record that ended with the workspace was refused. */
  refused: boolean
  /** The notice about a lost record was already there. */
  missed: boolean
  /** The workspace closed since the last check, so a notice is shown anew. */
  closed: boolean
}

const passphrases = [passphrase, nextPassphrase]
type Break = (store: LocalStore, place: Place) => void

/** Runs one sequence and returns what went wrong, or null. */
async function run(name: string, windowCount: number, seed: number, breakStore?: Break): Promise<string | null> {
  let state = seed * 2_654_435_761 >>> 0
  const random = () => {
    state = state + 0x6d2b79f5 >>> 0
    let mixed = Math.imul(state ^ state >>> 15, state | 1)
    mixed ^= mixed + Math.imul(mixed ^ mixed >>> 7, mixed | 61)
    return ((mixed ^ mixed >>> 14) >>> 0) / 4_294_967_296
  }
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]

  tauri.host = new FakeHost()
  const place = places[name]()
  const { storage } = place
  let faults = false
  const [getItem, setItem] = [storage.getItem.bind(storage), storage.setItem.bind(storage)]
  // A failing read directly after a write is the lost reply of the browser backend.
  storage.getItem = key => { if (faults && key === webStateKey && random() < 0.08) throw new DOMException('no access', 'SecurityError'); return getItem(key) }
  storage.setItem = (key, value) => { if (faults && key === webStateKey && random() < 0.12) throw new DOMException('full', 'QuotaExceededError'); setItem(key, value) }
  tauri.invoke = async (command, args) => {
    const luck = faults ? random() : 1
    if (luck < 0.1) throw 'database_busy'
    const result = await tauri.host.invoke(command, args)
    if (luck < 0.2) throw 'database_error: reply lost'
    return result
  }
  const raw = () => name === 'web' ? storage.values.get(webStateKey) ?? '' : JSON.stringify([tauri.host.generation, tauri.host.dump()])
  const isVault = () => name === 'web' ? raw().includes('"mode":"vault"') : tauri.host.envelope !== null

  let count = 0
  /** Shown as saved in some window, and not deleted or replaced since. */
  let durable = new Set<string>()
  const recoveryKeys: string[] = []
  const label = () => `rec-${seed}-${count += 1}`
  const openWindow = async (): Promise<Window> => {
    const store = await place.open()
    breakStore?.(store, place)
    const window: Window = { store, waiting: new Set(), event: false, informed: true, setup: null, discarding: false, refused: false, missed: false, closed: false }
    let mounted = kind(store) === 'open'
    store.subscribe(() => {
      const before = mounted
      mounted = kind(store) === 'open'
      // A running visit hands over its record while the workspace unmounts.
      if (!before || mounted) return
      window.closed = true
      if (random() < 0.4) return
      const visit = label()
      if (add(store, visit)) window.waiting.add(visit)
      else if (!window.discarding) window.refused = true
    })
    return window
  }
  const windows: Window[] = []
  for (let index = 0; index < windowCount; index += 1) windows.push(await openWindow())

  const user = (window: Window) => {
    const { store } = window
    const clearLockout = () => { storage.values.delete(lockoutStorageKey) }
    /** False once the store says that it cannot give the record back. */
    const unlock = async (value: Parameters<LocalStore['unlock']>[0]) => {
      clearLockout()
      return store.unlock(value).catch((error: { code?: string }) => { if (error.code === 'held_lost') window.waiting.clear(); return null })
    }
    const prepare = async (current?: string) => {
      const setup = await store.prepareVault(pick(passphrases), current)
      recoveryKeys.push(setup.recoveryKey)
      return setup
    }
    const finish = async () => {
      const setup = await prepare().catch(() => null)
      // The lock screen drops what was opened when the user gives up.
      if (!await setup?.commit().then(() => true, () => false)) { await store.lock(); setup?.cancel() }
    }
    const discard = async (work: () => Promise<unknown>) => {
      window.waiting.clear()
      window.discarding = true
      try { return await work() } finally { window.discarding = false }
    }
    const actions = {
      add: async () => { if (kind(store) === 'open') { const record = label(); if (add(store, record)) window.waiting.add(record) } },
      save: () => store.save(),
      lock: () => store.lock(),
      external: async () => { if (window.event) { window.event = false; await store.externalChange(); window.informed = true } },
      unlock: async () => {
        for (const value of passphrases) {
          const result = kind(store) === 'locked' ? await unlock(secret(value)) : null
          if (result === 'new-passphrase') await finish()
          if (result) return
        }
      },
      recover: async () => {
        for (const value of [...recoveryKeys].reverse()) if (kind(store) === 'locked' && await unlock({ kind: 'recovery', value })) {
          // At times the passphrase comes back to mind before the new one is set.
          if (random() < 0.3) await actions.unlock()
          else await finish()
          return
        }
      },
      prepare: async () => {
        if (kind(store) !== 'open') return
        for (const value of passphrases) {
          clearLockout()
          window.setup = await prepare(value).catch(() => null)
          if (window.setup) return
        }
      },
      commit: async () => { const { setup } = window; if (setup) try { await setup.commit(); window.setup = null } catch { if (random() < 0.7) { window.setup = null; setup.cancel() } } },
      cancel: async () => { window.setup?.cancel(); window.setup = null },
      disable: async () => { for (const value of passphrases) { clearLockout(); await store.disableVault(value).catch(() => {}) } },
      load: () => discard(() => store.load()),
      restart: async () => {
        if (window.waiting.size && !store.hasUnsavedChanges) throw new Error('closing would lose a record without a warning')
        windows[windows.indexOf(window)] = await openWindow()
      },
      import: async () => {
        const [before, record] = [raw(), label()]
        const importing = store.replace(completeSnapshot({ motifs: [motif(record)] }))
        const replaced = new Set(window.waiting)
        await Promise.resolve()
        await actions.add()
        try {
          await importing
          for (const old of replaced) window.waiting.delete(old)
          durable = new Set([record])
        } catch (error) {
          // It may have taken effect; then this window has to write the old records again.
          if (raw() !== before) { for (const old of durable) window.waiting.add(old); durable = new Set() }
          throw error
        }
      },
      clear: () => discard(async () => { const before = raw(); await store.clear(); if (raw() !== before) durable = new Set() }),
      export: async () => {
        const quiet = faults
        faults = false
        const parts = (await rawStateParts(JSON.parse(await store.exportRaw())))!
        for (const part of parts.filter(entry => entry.newest)) for (const value of passphrases) {
          const opened = await openRawPart(part, value, policy).catch(() => null)
          const found = new Set(opened?.snapshot.motifs.map(entry => entry.name))
          if (opened) for (const record of [...durable, ...window.waiting]) if (!found.has(record)) throw new Error(`${record} is missing from the copy called the newest`)
        }
        faults = quiet
      },
    }
    return actions
  }
  type Action = keyof ReturnType<typeof user>

  /** What must be true whenever nothing is running. */
  const check = () => {
    for (const window of windows) {
      const current = window.store.getState()
      if (current.kind === 'loading') throw new Error('stuck while loading')
      const lossShown = current.missed && (!window.missed || window.closed)
      if (window.refused && !lossShown) throw new Error(`a refused visit is not reported (${current.kind})`)
      window.refused = false
      window.missed = current.missed
      window.closed = false
      if (current.kind === 'open') {
        const shown = new Set(names(window.store))
        for (const record of window.waiting) if (!shown.has(record)) {
          if (!lossShown) throw new Error(`${record} disappeared from an open window`)
          window.waiting.delete(record)
        }
        if (current.save.kind === 'saved') {
          for (const record of window.waiting) durable.add(record)
          window.waiting.clear()
          if (window.informed && !window.setup) for (const record of durable) if (!shown.has(record)) throw new Error(`an informed window does not show ${record}`)
        }
      } else {
        if (lossShown || current.kind === 'problem') {
          if (window.waiting.size && !lossShown) throw new Error('a problem hides a lost record')
          window.waiting.clear()
        }
        // The final check opens the storage and finds out whether that is true.
        if (current.kind === 'locked' && !current.unsaved) { for (const record of window.waiting) durable.add(record); window.waiting.clear() }
      }
      if (window.waiting.size && !window.store.hasUnsavedChanges) throw new Error('unsaved records without a warning')
    }
    if (isVault() && place.dump().includes('rec-')) throw new Error('plaintext beside a vault')
  }

  const trace: string[] = []
  const step = async (index: number, actions: Action[]) => {
    const window = windows[index]
    trace.push(`${index}:${actions.join('+')}`)
    const [before, sealed] = [raw(), isVault()]
    const running = user(window)
    const results = await Promise.allSettled(actions.map(action => running[action]()))
    for (const { store } of windows) await settled(store)
    const failure = results.map(result => result.status === 'rejected' ? result.reason as unknown : null).find(reason => reason instanceof Error && reason.constructor === Error)
    if (failure) throw failure
    if (raw() !== before) for (const other of windows) if (other !== window) { other.event = true; other.informed = false }
    if (sealed && !isVault() && !actions.some(action => action === 'disable' || action === 'clear')) throw new Error('a vault was replaced by plaintext without a request')
    check()
  }

  try {
    faults = true
    const alone: Action[] = ['unlock', 'unlock', 'recover', 'prepare', 'prepare', 'disable', 'load', 'restart', 'import', 'clear', 'export']
    const together: Action[] = ['add', 'add', 'add', 'save', 'lock', 'external']
    for (let round = 0; round < 22; round += 1) {
      const index = Math.floor(random() * windows.length)
      const window = windows[index]
      const state = window.store.getState()
      // A modal dialog leaves only its own buttons, locking and other windows.
      if (window.setup) await step(index, [pick<Action>(['commit', 'commit', 'cancel', 'external', 'lock'])])
      else if (window.event && random() < 0.6) await step(index, ['external'])
      else if (state.kind === 'locked') await step(index, [pick<Action>(['unlock', 'unlock', 'unlock', 'recover', 'export', 'external', 'restart'])])
      else if (state.kind === 'problem') await step(index, [pick<Action>(['load', 'load', 'restart', 'external'])])
      else if (random() < 0.55) await step(index, Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(together)))
      else await step(index, [pick(alone)])
    }

    // Without faults every window must become usable again by what its screen offers.
    faults = false
    for (let index = 0; index < windows.length; index += 1) {
      const window = windows[index]
      await step(index, ['cancel'])
      await step(index, ['external'])
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const state = window.store.getState()
        if (state.kind === 'locked') await step(index, ['unlock'])
        else if (state.kind === 'problem') await step(index, ['load'])
        else if (state.kind === 'open' && state.save.kind === 'failed') await step(index, [attempt < 3 ? 'save' : 'load'])
      }
      await step(index, ['add'])
      const state = window.store.getState()
      if (state.kind !== 'open' || state.save.kind !== 'saved') throw new Error(`stuck: ${JSON.stringify(state).slice(0, 200)}`)
    }
    windows.splice(0, windows.length, await openWindow())
    if (kind(windows[0].store) === 'locked') await step(0, ['unlock'])
    if (kind(windows[0].store) !== 'open') throw new Error('nothing opens the storage')
    const stored = new Set(names(windows[0].store))
    for (const record of durable) if (!stored.has(record)) throw new Error(`${record} was shown as saved and is not stored`)
    return null
  } catch (error) { return `${name}, ${windowCount} window(s), seed ${seed}: ${(error as Error).message}\n${trace.join(' ')}` }
}

const setups = Object.keys(places).flatMap(name => [1, 2].map(windows => [name, windows] as const))
/** A longer search: STORE_MODEL_SEEDS=2000 vitest run src/store-model.test.ts */
const seeds = Number(process.env.STORE_MODEL_SEEDS ?? 60)
vi.setConfig({ testTimeout: 60_000 + seeds * 500 })

it.each(setups)('no silent loss, no plaintext beside a vault, never stuck: %s, %i window(s)', async (name, windows) => {
  const failures: string[] = []
  for (let seed = 1; seed <= seeds; seed += 1) { const failure = await run(name, windows, seed); if (failure) failures.push(failure) }
  expect(failures.slice(0, 5), `${failures.length} of ${seeds}`).toEqual([])
})

/** The model is worth something only if it notices a store that is wrong. */
type Inside = { held: unknown; behind: boolean; pending: unknown; session: unknown; uncertain: unknown[]; reportMissed(): void; reloadLocked(stored: unknown): Promise<void>; write(next?: unknown): Promise<void> }
const inside = (store: LocalStore) => store as unknown as Inside
const defects: Record<string, [Break, string]> = {
  'a held record is dropped': [store => {
    const reload = inside(store).reloadLocked.bind(store)
    inside(store).reloadLocked = async stored => { await reload(stored); inside(store).held = null; const state = store.getState(); if (state.kind === 'locked') state.unsaved = false }
  }, 'is not stored|does not show'],
  'a loss is not reported': [store => { inside(store).reportMissed = () => {} }, 'hides a lost record|is not reported|disappeared'],
  'a change during a setup is forgotten': [store => { Object.defineProperty(store, 'behind', { get: () => false, set: () => {} }) }, 'does not show'],
  'plaintext is copied beside the vault': [(store, place) => { store.subscribe(() => { const state = store.getState(); if (state.kind === 'open') place.storage.values.set('cache', JSON.stringify(state.snapshot.motifs)) }) }, 'plaintext beside'],
  'a refused save counts as saved': [store => {
    const write = inside(store).write.bind(store)
    inside(store).write = next => write(next).catch(() => { Object.assign(store, { savedVersion: (store as unknown as { version: number }).version }) })
  }, 'is not stored|does not show|disappeared'],
  'unlocking does nothing': [store => { store.unlock = async () => 'open' }, 'stuck'],
}

it.each(Object.keys(defects))('notices when %s', async defect => {
  const [breakStore, message] = defects[defect]
  for (let seed = 1; seed <= 200; seed += 1) for (const name of Object.keys(places)) {
    const failure = await run(name, 2, seed, breakStore)
    if (failure) { expect(failure).toMatch(new RegExp(message)); return }
  }
  expect.unreachable('the model did not notice')
})
