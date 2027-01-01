// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * localStorage layouts written up to v0.1.5, read here and nowhere else:
 * one key per collection (also mirrored on desktop), one ciphertext key, a
 * separate PIN record, and the former Familiweave namespace.
 */
export const legacyStoragePrefix = 'familiweave.'
export const storageMigrationMarker = 'tacitweave.storage-migration.v1'
const currentPrefix = 'tacitweave.'

const collectionSuffixes = {
  motifs: 'motifs.v1',
  relationships: 'relationship-triggers.v1',
  field: 'field-layout.v1',
  signals: 'signal-sessions.v1',
  captures: 'captures.v1',
  symbolicSessions: 'symbolic-sessions.v1',
  spaces: 'experience-spaces.v2',
} as const
const encryptedSuffix = 'encrypted-state.v1'
const lockSuffix = 'app-lock.v1'
const dataSuffixes = [...Object.values(collectionSuffixes), encryptedSuffix]
const settingSuffixes = ['app-lock-lockout.v1', 'autolock-ms', 'theme', 'lang']

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Move Familiweave values into missing Tacitweave keys; never overwrite, never drop a value that differs. */
export function migrateLegacyLocalStorage(storage: StorageLike): void {
  if (storage.getItem(storageMigrationMarker) === '1') return
  try {
    for (const suffix of [...dataSuffixes, lockSuffix, ...settingSuffixes]) {
      const value = storage.getItem(`${legacyStoragePrefix}${suffix}`)
      if (value === null) continue
      const currentKey = `${currentPrefix}${suffix}`
      if (storage.getItem(currentKey) === null) storage.setItem(currentKey, value)
      if (storage.getItem(currentKey) === value) storage.removeItem(`${legacyStoragePrefix}${suffix}`)
    }
    storage.setItem(storageMigrationMarker, '1')
  } catch {
    // Storage is full. What is left keeps its old key, and the next start tries again.
  }
}

export interface OldWebState {
  /** Collections in snapshot form, or null when there are none. */
  plain: Record<string, unknown> | null
  /** The v0.1.5 ciphertext exactly as stored. */
  encrypted: string | null
}

export function readOldWebState(storage: StorageLike): OldWebState {
  const parse = (raw: string): unknown => { try { return JSON.parse(raw) } catch { return raw } }
  const plain: Record<string, unknown> = {}
  for (const [name, suffix] of Object.entries(collectionSuffixes)) {
    const raw = storage.getItem(`${currentPrefix}${suffix}`)
    // A value that is not JSON stays a string, which the snapshot reader sets aside.
    if (raw !== null) plain[name] = parse(raw)
  }
  // Values the namespace move left behind because a different one was already in place.
  const quarantine = dataSuffixes.flatMap(suffix => {
    const raw = storage.getItem(`${legacyStoragePrefix}${suffix}`)
    return raw === null ? [] : [{ collection: `${legacyStoragePrefix}${suffix}`, value: parse(raw) }]
  })
  if (quarantine.length) plain.quarantine = quarantine
  return {
    plain: Object.keys(plain).length ? { motifs: [], relationships: [], ...plain } : null,
    encrypted: storage.getItem(`${currentPrefix}${encryptedSuffix}`),
  }
}

const oldKeys = () => [...dataSuffixes, lockSuffix].flatMap(suffix => [`${currentPrefix}${suffix}`, `${legacyStoragePrefix}${suffix}`])

/** Only call this once the same data is confirmed elsewhere, or the user asked to delete everything. */
export function removeOldWebState(storage: StorageLike): void {
  for (const key of oldKeys()) storage.removeItem(key)
}

/** Set while the file below localStorage may still hold what removeOldWebState() deleted. */
export const webTracesMarker = 'tacitweave.old-web-traces.v1'
const keptKeys = [...settingSuffixes.map(suffix => `${currentPrefix}${suffix}`), storageMigrationMarker]

/**
 * A deleted value stays readable in the free pages of the file that WebKit keeps
 * localStorage in, and the page cannot make WebKit compact it. So the host lets
 * the WebView delete all its data, and the settings are written again.
 *
 * It must never run while an old copy is still there: that may be the only one.
 * True only if the marker was seen to disappear.
 */
export async function resetWebStorage(storage: StorageLike, clearWebData: () => Promise<void>, wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })): Promise<boolean> {
  if (oldKeys().some(key => storage.getItem(key) !== null)) return false
  const kept = keptKeys.flatMap(key => { const value = storage.getItem(key); return value === null ? [] : [[key, value]] })
  try {
    storage.setItem(webTracesMarker, '1')
    await clearWebData()
    // The WebView does not tell the host when it is done.
    for (let waited = 0; storage.getItem(webTracesMarker) !== null && waited < 5_000; waited += 50) await wait(50)
    const done = storage.getItem(webTracesMarker) === null
    // A setting changed in the meantime is newer.
    for (const [key, value] of kept) if (storage.getItem(key) === null) storage.setItem(key, value)
    return done
  } catch { return false }
}

/** Every old value as raw text, for export when it cannot be opened. */
export function rawOldWebState(storage: StorageLike): Record<string, string> {
  return Object.fromEntries(oldKeys().flatMap(key => { const raw = storage.getItem(key); return raw === null ? [] : [[key, raw]] }))
}
