// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from 'vitest'
import { migrateLegacyLocalStorage, rawOldWebState, readOldWebState, removeOldWebState, storageMigrationMarker, webTracesMarker } from './storage-migration'
import { resetWebStorage } from './web-storage-reset'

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

describe('resetting what the WebView stores', () => {
  const settings = { 'tacitweave.theme': 'dark', 'tacitweave.lang': 'en', 'tacitweave.autolock-ms': '60000', 'tacitweave.app-lock-lockout.v1': '{"failed":3}', [storageMigrationMarker]: '1' }
  const wait = async () => {}
  const clearOf = (storage: ReturnType<typeof memoryStorage>) => () => { for (const key of Object.keys(storage.dump())) storage.removeItem(key) }

  it('writes the settings again once the WebView has deleted everything', async () => {
    const storage = memoryStorage(settings)
    const clear = clearOf(storage)
    let waits = 0
    // The WebView finishes some time after the host replied.
    const late = async () => { if ((waits += 1) === 3) clear() }
    expect(await resetWebStorage(storage, async () => {}, late)).toBe(true)
    expect(waits).toBe(3)
    expect(storage.dump()).toEqual(settings)
  })

  it('keeps a setting that changed in the meantime', async () => {
    const storage = memoryStorage(settings)
    const clear = async () => { clearOf(storage)(); storage.setItem('tacitweave.theme', 'light') }
    expect(await resetWebStorage(storage, clear, wait)).toBe(true)
    expect(storage.dump()).toEqual({ ...settings, 'tacitweave.theme': 'light' })
  })

  it.each(['tacitweave.motifs.v1', 'familiweave.encrypted-state.v1', 'tacitweave.app-lock.v1'])('never runs while %s is still there', async key => {
    const storage = memoryStorage({ ...settings, [key]: 'maybe the only copy' })
    const clear = vi.fn(async () => {})
    expect(await resetWebStorage(storage, clear, wait)).toBe(false)
    expect(clear).not.toHaveBeenCalled()
    expect(storage.dump()).toEqual({ ...settings, [key]: 'maybe the only copy' })
  })

  it('leaves the marker for the next start if nothing was deleted', async () => {
    for (const clear of [async () => {}, async () => { throw new Error('refused') }]) {
      const storage = memoryStorage(settings)
      expect(await resetWebStorage(storage, clear, wait)).toBe(false)
      expect(storage.dump()).toEqual({ ...settings, [webTracesMarker]: '1' })
    }
  })
})
