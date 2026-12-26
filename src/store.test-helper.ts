// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { lockoutStorageKey } from './app-lock'
import { cryptoPolicy } from './crypto'
import { tauri } from './fake-host.test-helper'
import { hostBackend } from './host'
import { LocalStore, type StoreState } from './local-store'
import { createMotif, type MotifEntry } from './motif-journal'
import { webBackend, type StateBackend } from './state-backend'
import type { StorageLike } from './storage-migration'

// Test-only cost; the shipped cost is covered by the crypto tests and the browser tests.
const cheap = { memoryKiB: 256, passes: 1, lanes: 1 }
export const policy = { ...cryptoPolicy, suites: cryptoPolicy.suites.map(suite => ({ ...suite, defaults: cheap, accepted: { ...suite.accepted, min: cheap } })) }

export const passphrase = 'correct horse 7'
export const nextPassphrase = 'another horse 8'
export const secret = (value = passphrase) => ({ kind: 'passphrase' as const, value })

export class Memory implements StorageLike {
  values = new Map<string, string>()
  writes = 0
  /** Throw on the n-th change from now. */
  failAt = 0
  capacity = Infinity
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) {
    this.step()
    const used = [...this.values].reduce((sum, [name, text]) => sum + (name === key ? 0 : name.length + text.length), key.length + value.length)
    if (used > this.capacity) throw new DOMException('full', 'QuotaExceededError')
    this.values.set(key, value)
  }
  removeItem(key: string) { this.step(); this.values.delete(key) }
  private step() {
    this.writes += 1
    if (this.failAt > 0 && (this.failAt -= 1) === 0) throw new DOMException('full', 'QuotaExceededError')
  }
  dump() { return JSON.stringify([...this.values]) }
}

export const motif = (name: string): MotifEntry => createMotif({ name, capture: { region: 'chest', sensation: 'pressure', intensity: 3, breath: 'held', fragments: ['wet-corridor'] } })
export const add = (store: LocalStore, name: string) => store.update(snapshot => ({ ...snapshot, motifs: [motif(name), ...snapshot.motifs] }))
export const kind = (store: LocalStore) => store.getState().kind
export const names = (store: LocalStore) => store.current().motifs.map(entry => entry.name).sort()
export const open = (store: LocalStore) => store.getState() as Extract<StoreState, { kind: 'open' }>
export const problem = (store: LocalStore) => store.getState() as Extract<StoreState, { kind: 'problem' }>

/** Records that arrive while the workspace unmounts, as a running visit or capture does. */
export function handOverOnUnmount(store: LocalStore, name: string) {
  let accepted: boolean | null = null
  store.subscribe(() => { if (kind(store) !== 'open' && accepted === null) { accepted = false; accepted = add(store, name) } })
  return () => accepted
}

/** Waits for everything the store has queued, including what those operations queue. */
export async function settled(store: LocalStore) {
  const running = store as unknown as { queue: Promise<unknown> }
  for (let last: unknown = null; last !== running.queue;) await (last = running.queue)
}

/** One place that holds state, seen by any number of windows. */
export interface Place {
  storage: Memory
  open(): Promise<LocalStore>
  dump(): string
  /** Makes the n-th storage step from now fail; returns false once the operation had fewer steps. */
  failAt(step: number, when: 'before' | 'after'): () => boolean
  breakWrites(broken: boolean): void
}

const makeStore = async (backend: StateBackend, storage: StorageLike) => {
  const store = new LocalStore({ backend, storage, policy })
  await store.load()
  return store
}
export const places: Record<string, () => Place> = {
  web: () => {
    const storage = new Memory()
    return {
      storage,
      open: () => makeStore(webBackend(storage), storage),
      dump: () => storage.dump(),
      failAt: step => { storage.failAt = step; return () => { const hit = storage.failAt === 0; storage.failAt = 0; return hit } },
      breakWrites: broken => { storage.capacity = broken ? 0 : Infinity },
    }
  },
  desktop: () => {
    const storage = new Memory()
    let broken = false
    tauri.invoke = (command, args) => broken && command.startsWith('commit') ? Promise.reject('disk_full') : tauri.host.invoke(command, args)
    return {
      storage,
      open: () => makeStore(hostBackend, storage),
      dump: () => storage.dump() + tauri.host.dump(),
      failAt: (step, when) => { tauri.host.fault = { at: step, when }; return () => { const hit = tauri.host.fault === null; tauri.host.fault = null; return hit } },
      breakWrites: value => { broken = value },
    }
  },
}

export async function enable(store: LocalStore, value = passphrase, current?: string) {
  const setup = await store.prepareVault(value, current)
  await setup.commit()
  return setup.recoveryKey
}

/** Restart and open whatever is there with any of the secrets. */
export async function reopen(place: Place, ...secrets: Array<{ kind: 'passphrase' | 'recovery'; value: string }>) {
  const store = await place.open()
  if (kind(store) !== 'locked') return store
  for (const candidate of secrets) {
    const result = await store.unlock(candidate).catch(() => null)
    if (result === 'new-passphrase') await (await store.prepareVault('restored horse 9')).commit()
    if (result) return store
    place.storage.values.delete(lockoutStorageKey)
  }
  throw new Error(`none of the secrets opened it: ${kind(store)}`)
}
