// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { envelopeFormat, openEnvelope, openLegacy, parseRecoveryKey, type cryptoPolicy } from './crypto'
import { canonicalJson, completeSnapshot, listCollections, mergeAdded, parseImportJson, readSnapshot, storedSnapshot, type FullSnapshot, type QuarantinedEntry } from './local-dataset'
import { webBackend, type StoredState } from './state-backend'
import { readOldWebState } from './storage-migration'

/** One copy of the records inside a raw export (LocalStore.exportRaw). */
export interface RawPart {
  place: 'unsaved' | 'main' | 'old-web'
  form: 'plain' | 'vault' | 'legacy'
  /** Text for ciphertext, otherwise the snapshot. */
  value: unknown
  /** Rows the host could not read; they are kept as unreadable entries. */
  unreadable: QuarantinedEntry[]
  /** Known to hold everything that the other copies hold. */
  newest: boolean
  /**
   * Only the entries `added` of this copy count; they join the records of `base`.
   * `unverified`: the base is not encrypted, so nothing shows who wrote its records.
   */
  join?: { base: RawPart; added: string[]; unverified: boolean }
}

export interface OpenedPart {
  snapshot: FullSnapshot
  /** Records of the opened envelope that `snapshot` does not hold in the same form. */
  missing: number
}

const countMissing = (whole: FullSnapshot, part: FullSnapshot) => [...listCollections, 'quarantine' as const].reduce((sum, name) => {
  const known = new Set((whole[name] as unknown[]).map(canonicalJson))
  return sum + (part[name] as unknown[]).filter(entry => !known.has(canonicalJson(entry))).length
}, 0)

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** The key that sealed a vault. After a rotation the secret of one copy does not open the other. */
const vaultKey = (text: unknown) => {
  try {
    const { vaultId, keyEpoch } = JSON.parse(text as string) as Record<string, unknown>
    return `${vaultId} ${keyEpoch}`
  } catch { return null }
}

/** Every copy in a raw export or a bare vault, the unsaved one first. Null for any other file. */
export async function rawStateParts(file: unknown): Promise<RawPart[] | null> {
  if (!isRecord(file)) return null
  if (file.format === envelopeFormat && file.purpose === 'local-vault') return [{ place: 'main', form: 'vault', value: JSON.stringify(file), unreadable: [], newest: true }]
  if (file.format !== 'tacitweave-raw-state-v1') return null
  const parts: RawPart[] = []
  const add = (place: RawPart['place'], form: RawPart['form'], value: unknown, unreadable: QuarantinedEntry[] = []) => {
    if (form === 'plain' ? isRecord(value) : typeof value === 'string') parts.push({ place, form, value, unreadable, newest: false })
  }
  const browser = isRecord(file.browser) ? file.browser : {}
  const storage = { getItem: (key: string) => Object.hasOwn(browser, key) && typeof browser[key] === 'string' ? browser[key] : null, setItem: () => {}, removeItem: () => {} }
  // The browser state is `main` again, unless that could not be read.
  const main = isRecord(file.main) && file.main.error === undefined ? file.main as Partial<StoredState> : await webBackend(storage).load().catch(() => null)
  add('main', 'vault', main?.envelope)
  add('main', 'legacy', main?.legacyEncrypted)
  add('main', 'plain', main?.snapshot, (Array.isArray(main?.unreadableRows) ? main.unreadableRows : []).map(({ key, value, encoding }) => ({ collection: String(key), value: encoding === 'hex' ? { hex: value } : value })))
  const [base = { place: 'main', form: 'plain', value: storedSnapshot(completeSnapshot()), unreadable: [], newest: false }] = parts
  add('unsaved', 'vault', file.unsaved)
  const unsaved = parts.at(-1)
  const unverified = parts.includes(base) && base.form === 'plain'
  if (unsaved?.place === 'unsaved') {
    parts.unshift(parts.pop()!)
    const { unsavedAdded: added } = file
    if (added === null) unsaved.newest = true
    else if (Array.isArray(added) && main && parts.length <= 2 && (base.form === 'plain' || (vaultKey(base.value) !== null && vaultKey(base.value) === vaultKey(unsaved.value)))) {
      unsaved.newest = true
      unsaved.join = { base, added, unverified }
    }
  }
  const old = readOldWebState(storage)
  add('old-web', 'legacy', old.encrypted)
  add('old-web', 'plain', old.plain)
  return parts
}

/** The secret is the passphrase or the recovery key of a vault, or the PIN of a v0.1.5 copy. */
export async function openRawPart({ form, value, unreadable, join }: RawPart, secret: string, policy?: typeof cryptoPolicy): Promise<OpenedPart> {
  const content = form === 'plain' ? value
    : form === 'legacy' ? await openLegacy(parseImportJson(value as string), secret, 'state')
    : (await openEnvelope(parseImportJson(value as string), { kind: await parseRecoveryKey(secret) ? 'recovery' : 'passphrase', value: secret }, 'local-vault', policy)).value
  const { snapshot } = readSnapshot(content)
  if (join) {
    const joined = mergeAdded((await openRawPart(join.base, secret, policy)).snapshot, snapshot, join.added)
    return { snapshot: joined, missing: countMissing(joined, snapshot) }
  }
  return { snapshot: { ...snapshot, quarantine: [...snapshot.quarantine, ...unreadable] }, missing: 0 }
}
