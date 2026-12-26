// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { envelopeFormat, openEnvelope, openLegacy, parseRecoveryKey, type cryptoPolicy } from './crypto'
import { parseImportJson, readSnapshot, type FullSnapshot, type QuarantinedEntry } from './local-dataset'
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
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Every copy in a raw export or a bare vault, newest first. Null for any other file. */
export async function rawStateParts(file: unknown): Promise<RawPart[] | null> {
  if (!isRecord(file)) return null
  if (file.format === envelopeFormat && file.purpose === 'local-vault') return [{ place: 'main', form: 'vault', value: JSON.stringify(file), unreadable: [] }]
  if (file.format !== 'tacitweave-raw-state-v1') return null
  const parts: RawPart[] = []
  const add = (place: RawPart['place'], form: RawPart['form'], value: unknown, unreadable: QuarantinedEntry[] = []) => {
    if (form === 'plain' ? isRecord(value) : typeof value === 'string') parts.push({ place, form, value, unreadable })
  }
  const browser = isRecord(file.browser) ? file.browser : {}
  const storage = { getItem: (key: string) => Object.hasOwn(browser, key) && typeof browser[key] === 'string' ? browser[key] : null, setItem: () => {}, removeItem: () => {} }
  // The browser state is `main` again, unless that could not be read.
  const main = isRecord(file.main) && file.main.error === undefined ? file.main as Partial<StoredState> : await webBackend(storage).load().catch(() => null)
  add('unsaved', 'vault', file.unsaved)
  add('main', 'vault', main?.envelope)
  add('main', 'legacy', main?.legacyEncrypted)
  add('main', 'plain', main?.snapshot, (Array.isArray(main?.unreadableRows) ? main.unreadableRows : []).map(({ key, value, encoding }) => ({ collection: String(key), value: encoding === 'hex' ? { hex: value } : value })))
  const old = readOldWebState(storage)
  add('old-web', 'legacy', old.encrypted)
  add('old-web', 'plain', old.plain)
  return parts
}

/** The secret is the passphrase or the recovery key of a vault, or the PIN of a v0.1.5 copy. */
export async function openRawPart({ form, value, unreadable }: RawPart, secret: string, policy?: typeof cryptoPolicy): Promise<FullSnapshot> {
  const content = form === 'plain' ? value
    : form === 'legacy' ? await openLegacy(parseImportJson(value as string), secret, 'state')
    : (await openEnvelope(parseImportJson(value as string), { kind: await parseRecoveryKey(secret) ? 'recovery' : 'passphrase', value: secret }, 'local-vault', policy)).value
  const { snapshot } = readSnapshot(content)
  return { ...snapshot, quarantine: [...snapshot.quarantine, ...unreadable] }
}
