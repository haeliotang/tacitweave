// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { migrateLegacyLocalStorage, rawOldWebState, readOldWebState, removeOldWebState, storageMigrationMarker } from './storage-migration'

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    dump: () => Object.fromEntries(values),
  }
}

describe('legacy localStorage migration', () => {
  it('copies missing values from Familiweave to Tacitweave keys', () => {
    const storage = memoryStorage({ 'familiweave.theme': 'dark', 'familiweave.lang': 'en' })
    migrateLegacyLocalStorage(storage)
    expect(storage.dump()).toMatchObject({ 'tacitweave.theme': 'dark', 'tacitweave.lang': 'en', [storageMigrationMarker]: '1' })
    expect(storage.getItem('familiweave.theme')).toBeNull()
    expect(storage.getItem('familiweave.lang')).toBeNull()
  })

  it('never overwrites newer Tacitweave values and runs once', () => {
    const storage = memoryStorage({ 'familiweave.theme': 'dark', 'tacitweave.theme': 'light' })
    migrateLegacyLocalStorage(storage)
    expect(storage.getItem('tacitweave.theme')).toBe('light')
    storage.setItem('familiweave.lang', 'en')
    migrateLegacyLocalStorage(storage)
    expect(storage.getItem('tacitweave.lang')).toBeNull()
  })

  it('keeps a value that differs, and offers it for the user to keep', () => {
    const storage = memoryStorage({ 'familiweave.motifs.v1': '[{"old":1}]', 'tacitweave.motifs.v1': '[]' })
    migrateLegacyLocalStorage(storage)
    expect(storage.getItem('tacitweave.motifs.v1')).toBe('[]')
    expect(readOldWebState(storage).plain).toMatchObject({ motifs: [], quarantine: [{ collection: 'familiweave.motifs.v1', value: [{ old: 1 }] }] })
  })

  it('tries again when storage was full', () => {
    const storage = memoryStorage({ 'familiweave.theme': 'dark' })
    const full = { ...storage, setItem: () => { throw new Error('quota') } }
    migrateLegacyLocalStorage(full)
    expect(storage.getItem('familiweave.theme')).toBe('dark')
    migrateLegacyLocalStorage(storage)
    expect(storage.getItem('tacitweave.theme')).toBe('dark')
  })
})

describe('old browser copies', () => {
  it('reads, exports and removes them without touching settings', () => {
    const storage = memoryStorage({ 'tacitweave.motifs.v1': '[]', 'tacitweave.encrypted-state.v1': 'cipher', 'tacitweave.app-lock.v1': '{}', 'tacitweave.theme': 'dark' })
    expect(readOldWebState(storage)).toEqual({ plain: { motifs: [], relationships: [] }, encrypted: 'cipher' })
    expect(rawOldWebState(storage)).toEqual({ 'tacitweave.motifs.v1': '[]', 'tacitweave.encrypted-state.v1': 'cipher', 'tacitweave.app-lock.v1': '{}' })
    removeOldWebState(storage)
    expect(storage.dump()).toEqual({ 'tacitweave.theme': 'dark' })
    expect(readOldWebState(storage)).toEqual({ plain: null, encrypted: null })
  })
})
