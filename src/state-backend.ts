// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { StoreError } from './store-error'
import type { StorageLike } from './storage-migration'

/**
 * What clean-up in the current database file is still to be done. `traces`: the
 * records are gone from it, but it was not compacted, so parts of old content may
 * be left; this is tried again. `records`: nothing was deleted from it.
 */
export type Remnants = 'none' | 'traces' | 'records' | 'linked'

/** What is left beside the stored records, as far as the host knows. */
export interface Residue {
  /** Old copies that should be gone but could not be deleted. Never the current database. */
  leftovers: string[]
  /** Old locations that may hold something that is not stored here; they are never deleted automatically. */
  unimported: string[]
  remnants: Remnants
}

export interface StoredState extends Partial<Residue> {
  generation: number
  mode: 'empty' | 'plain' | 'vault' | 'legacy-encrypted' | 'conflict'
  snapshot: unknown
  /** Envelope text as stored. */
  envelope: string | null
  legacyEncrypted: string | null
  /** Rows the host could not read; while there are any, nothing may be written. */
  unreadableKeys: string[]
  /** The same rows exactly as stored, so that a raw export is complete. */
  unreadableRows: UnreadableRow[]
}

export interface UnreadableRow { key: string; value: string; encoding: 'text' | 'hex' }

/** With the residue when the write also cleaned up. */
export interface CommitResult extends Partial<Residue> { generation: number }
export interface CommitOptions { leaveVault?: boolean; resolveConflict?: boolean }

/**
 * Where the state lives. Every commit names the generation it was based on and
 * replaces the previous form as one step, or fails and changes nothing.
 */
export interface StateBackend {
  load(): Promise<StoredState>
  commitPlain(expectedGeneration: number, snapshot: Record<string, unknown>, options: CommitOptions): Promise<CommitResult>
  commitVault(expectedGeneration: number, envelope: string, options: CommitOptions): Promise<CommitResult>
  clear(): Promise<CommitResult>
}

export const webStateKey = 'tacitweave.state.v2'
const webStateVersion = 2

type Exclusive = <T>(run: () => T) => Promise<T>

/** Not 1: once the stored value is gone, a new count must not meet the number another tab still holds. */
const firstGeneration = () => Math.ceil(Math.random() * 2 ** 52)

/** Holds a lock across tabs where the browser has one; the generation check covers the rest. */
export const crossTabLock: Exclusive = async run => {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  return locks ? await locks.request('tacitweave-state', async () => run()) : run()
}

/**
 * Web preview. The generation and the data, in either form, are one
 * localStorage value: setItem replaces it entirely or throws and leaves it alone.
 */
export function webBackend(storage: StorageLike, exclusive: Exclusive = crossTabLock): StateBackend {
  const read = (): StoredState => {
    const raw = storage.getItem(webStateKey)
    const state: StoredState = { generation: 0, mode: 'empty', snapshot: null, envelope: null, legacyEncrypted: null, unreadableKeys: [], unreadableRows: [] }
    if (raw === null) return state
    let value: Record<string, unknown>
    try { value = JSON.parse(raw) as Record<string, unknown> } catch { throw new StoreError('corrupt', 'browser storage') }
    if (!value || typeof value !== 'object') throw new StoreError('corrupt', 'browser storage')
    if (value.version !== webStateVersion) throw new StoreError('unsupported', 'browser storage')
    const { generation, mode, snapshot, envelope } = value
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) throw new StoreError('corrupt', 'generation')
    if (mode === 'empty') return { ...state, generation }
    if (mode === 'plain') return { ...state, generation, mode, snapshot }
    if (mode === 'vault' && typeof envelope === 'string') return { ...state, generation, mode, envelope }
    throw new StoreError('corrupt', 'mode')
  }
  const write = (generation: number, content: Record<string, unknown>): CommitResult => {
    const text = JSON.stringify({ version: webStateVersion, generation, ...content })
    storage.setItem(webStateKey, text)
    if (storage.getItem(webStateKey) !== text) throw new StoreError('not_confirmed')
    return { generation }
  }
  const commit = (expected: number, content: Record<string, unknown>, allowed: (stored: StoredState) => boolean) => exclusive(() => {
    const stored = read()
    if (stored.generation !== expected) throw new StoreError('generation_conflict')
    if (!allowed(stored)) throw new StoreError('vault_present')
    return write(expected === 0 ? firstGeneration() : expected + 1, content)
  })
  return {
    load: async () => read(),
    commitPlain: (expected, snapshot, { leaveVault }) => commit(expected, { mode: 'plain', snapshot }, stored => stored.mode !== 'vault' || Boolean(leaveVault)),
    commitVault: (expected, envelope) => commit(expected, { mode: 'vault', envelope }, () => true),
    clear: () => exclusive(() => {
      // Kept as a number without data, so that a tab from before the deletion cannot write its copy back.
      let previous: number
      try { previous = read().generation } catch { previous = firstGeneration() }
      storage.removeItem(webStateKey)
      return write(previous + 1, { mode: 'empty' })
    }),
  }
}
