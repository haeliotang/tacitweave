// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isMotifEntry, type MotifEntry } from './motif-journal'
import { isRelationshipTrigger, type RelationshipTrigger } from './relationship'
import { emptyFieldLayout, isFieldLayout, type FieldLayout } from './field'
import { isSignalSession, type SignalSession } from './signal-session'
import { isCaptureProvenance, type CaptureProvenance } from './capture'
import { isSymbolicSession, type SymbolicSession } from './symbolic-session'
import { isExperienceSpace, isExperienceSpaceCollection, type ExperienceSpaceV2 } from './experience-space'

/** Version of the stored snapshot itself, kept inside the encrypted data. */
export const snapshotSchemaVersion = 1

/** An entry this build cannot read. It is kept as it was found and never dropped silently. */
export interface QuarantinedEntry {
  collection: string
  value: unknown
}

export interface LocalSnapshot {
  motifs: MotifEntry[]
  relationships: RelationshipTrigger[]
  field?: FieldLayout
  signals?: SignalSession[]
  captures?: CaptureProvenance[]
  symbolicSessions?: SymbolicSession[]
  spaces?: ExperienceSpaceV2[]
  quarantine?: QuarantinedEntry[]
  /** Collections this build does not know, written back unchanged. */
  extras?: Record<string, unknown>
}

export type FullSnapshot = Required<LocalSnapshot>

export interface LocalDataset extends Omit<LocalSnapshot, 'extras'> {
  version: 'local-dataset-v1' | 'local-dataset-v2'
  exportedAt: string
}

export class SnapshotError extends Error {
  constructor(readonly code: 'corrupt' | 'unsupported', readonly detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'SnapshotError'
  }
}

export const listCollections = ['motifs', 'relationships', 'signals', 'captures', 'symbolicSessions', 'spaces'] as const
const collections = [...listCollections, 'field'] as const
const reservedKeys = new Set<string>([...collections, 'quarantine', 'schemaVersion'])
const entryGuards = { motifs: isMotifEntry, relationships: isRelationshipTrigger, signals: isSignalSession, captures: isCaptureProvenance, symbolicSessions: isSymbolicSession }

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export function completeSnapshot(snapshot: Partial<LocalSnapshot> = {}): FullSnapshot {
  return {
    motifs: snapshot.motifs ?? [],
    relationships: snapshot.relationships ?? [],
    field: snapshot.field ?? emptyFieldLayout(),
    signals: snapshot.signals ?? [],
    captures: snapshot.captures ?? [],
    symbolicSessions: snapshot.symbolicSessions ?? [],
    spaces: snapshot.spaces ?? [],
    quarantine: snapshot.quarantine ?? [],
    extras: snapshot.extras ?? {},
  }
}

/** Spaces refer to each other, so a trail is kept or set aside as a whole. */
function unreadableSpaces(values: unknown[]): Set<unknown> {
  const rejected = new Set<unknown>()
  const trails = new Map<string, ExperienceSpaceV2[]>()
  for (const value of values) {
    if (isExperienceSpace(value)) trails.set(value.rootId, [...trails.get(value.rootId) ?? [], value])
    else rejected.add(value)
  }
  const seen = new Set<string>()
  for (const trail of trails.values()) {
    if (isExperienceSpaceCollection(trail) && !trail.some(space => seen.has(space.id))) trail.forEach(space => seen.add(space.id))
    else trail.forEach(space => rejected.add(space))
  }
  return rejected
}

const isQuarantine = (value: unknown): value is QuarantinedEntry[] => Array.isArray(value) && value.every(entry => isRecord(entry) && typeof entry.collection === 'string' && 'value' in entry)

/** A lone half of a split character. JSON.stringify writes only these as \ud… escapes. */
const splitCharacter = /\\(?:ud[89a-f][0-9a-f]{2}|.)/g
const isWellFormedJson = (text: string) => !text.includes('\\ud') || !text.match(splitCharacter)!.some(escape => escape.length > 2)

/** The desktop host refuses half a character, so every reader replaces it with U+FFFD. */
function wellFormed(value: unknown): unknown {
  const text = JSON.stringify(value) ?? 'null'
  return isWellFormedJson(text) ? value : JSON.parse(text.replace(splitCharacter, escape => escape.length > 2 ? '\\ufffd' : escape))
}

/**
 * Reads a stored snapshot. Entries that fail validation are set aside in
 * `quarantine`; only a value that is not a snapshot at all, or that a newer
 * version wrote, is refused.
 */
export function readSnapshot(input: unknown): { snapshot: FullSnapshot; quarantined: number } {
  const value = wellFormed(input)
  if (!isRecord(value)) throw new SnapshotError('corrupt', 'snapshot')
  const schema = value.schemaVersion
  if (schema !== undefined) {
    if (typeof schema !== 'number' || !Number.isSafeInteger(schema) || schema < 1) throw new SnapshotError('corrupt', 'schemaVersion')
    if (schema > snapshotSchemaVersion) throw new SnapshotError('unsupported', `schema ${schema}`)
  }
  if (value.motifs === undefined || value.relationships === undefined) throw new SnapshotError('corrupt', 'collections')

  const found: QuarantinedEntry[] = []
  const lists: Record<string, unknown[]> = {}
  for (const name of listCollections) {
    const list = value[name]
    if (list === undefined) continue
    if (!Array.isArray(list)) { found.push({ collection: name, value: list }); continue }
    const rejected = name === 'spaces' ? unreadableSpaces(list) : new Set(list.filter(entry => !entryGuards[name](entry)))
    lists[name] = list.filter(entry => !rejected.has(entry))
    for (const entry of list) if (rejected.has(entry)) found.push({ collection: name, value: entry })
  }
  let field: FieldLayout | undefined
  if (isFieldLayout(value.field)) field = value.field
  else if (value.field !== undefined) found.push({ collection: 'field', value: value.field })
  if (value.quarantine !== undefined && !isQuarantine(value.quarantine)) found.push({ collection: 'quarantine', value: value.quarantine })
  const kept = isQuarantine(value.quarantine) ? value.quarantine : []

  return {
    snapshot: completeSnapshot({
      ...lists as Partial<LocalSnapshot>,
      field,
      quarantine: [...kept, ...found],
      extras: Object.fromEntries(Object.entries(value).filter(([key]) => !reservedKeys.has(key))),
    }),
    quarantined: found.length,
  }
}

/** The form that is written to disk, or encrypted. */
export function storedSnapshot({ extras, quarantine, ...known }: FullSnapshot): Record<string, unknown> {
  return { ...extras, schemaVersion: snapshotSchemaVersion, ...known, ...(quarantine.length ? { quarantine } : {}) }
}

/** Names a changed collection that could not be read back after being written. */
export function unreadableChange(previous: FullSnapshot, next: FullSnapshot): string | null {
  for (const name of collections) {
    if (previous[name] === next[name]) continue
    // Through JSON, because values such as NaN only become invalid there.
    const text = JSON.stringify(next[name])
    if (!isWellFormedJson(text)) return name
    const written = JSON.parse(text) as unknown
    if (readSnapshot({ motifs: [], relationships: [], [name]: written }).quarantined) return name
  }
  return null
}

export function snapshotHasData(input: LocalSnapshot): boolean {
  const snapshot = completeSnapshot(input)
  return listCollections.some(name => snapshot[name].length > 0)
    || Object.keys(snapshot.field.positions).length > 0 || snapshot.field.links.length > 0
    || snapshot.quarantine.length > 0 || Object.keys(snapshot.extras).length > 0
}

/** Independent of key order, and of the last bit of a number re-encoded by the host. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'number') return Number(item.toPrecision(15))
    return isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : 1)) : item
  })
}

/** True when nothing in `part` would be lost by keeping only `whole`. */
export function snapshotContains(whole: FullSnapshot, part: FullSnapshot): boolean {
  const covers = (all: readonly unknown[], some: readonly unknown[]) => {
    const known = new Set(all.map(canonicalJson))
    return some.every(entry => known.has(canonicalJson(entry)))
  }
  return listCollections.every(name => covers(whole[name], part[name]))
    && covers(whole.quarantine, part.quarantine)
    && covers(whole.field.links, part.field.links)
    && covers(Object.entries(whole.field.positions), Object.entries(part.field.positions))
    && covers(Object.entries(whole.extras), Object.entries(part.extras))
}

const entryId = (entry: unknown) => { const { id, captureId } = entry as { id?: string; captureId?: string }; return id ?? captureId! }

/** Ids of the list entries that `next` has and `previous` has not. */
export function addedIds(previous: FullSnapshot, next: FullSnapshot): string[] {
  return listCollections.flatMap(name => {
    const known = new Set((previous[name] as unknown[]).map(entryId))
    return (next[name] as unknown[]).map(entryId).filter(id => !known.has(id))
  })
}

/** `into` with those entries of `from` that `ids` names and that it does not have yet. */
export function mergeAdded(into: FullSnapshot, from: FullSnapshot, ids: readonly string[]): FullSnapshot {
  const wanted = new Set(ids)
  return { ...into, ...Object.fromEntries(listCollections.map(name => {
    const known = new Set((into[name] as unknown[]).map(entryId))
    return [name, [...(from[name] as unknown[]).filter(entry => wanted.has(entryId(entry)) && !known.has(entryId(entry))), ...into[name]]]
  })) }
}

export function localDatasetFromSnapshot(snapshot: LocalSnapshot, now = new Date().toISOString()): LocalDataset {
  const { extras, quarantine, ...known } = completeSnapshot(snapshot)
  return { ...extras, version: 'local-dataset-v2', exportedAt: now, ...known, ...(quarantine.length ? { quarantine } : {}) }
}

/** The same limit as MAX_EXPORT_BYTES of the desktop host: what was exported can be imported. */
export const maxImportBytes = 128 * 1024 * 1024
const maxImportDepth = 64

/** JSON.parse with a nesting limit, checked before parsing. */
export function parseImportJson(text: string): unknown {
  if (text.length > maxImportBytes) throw new Error('import_too_large')
  let depth = 0
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (quoted) {
      if (code === 92) index += 1
      else if (code === 34) quoted = false
    } else if (code === 34) quoted = true
    else if (code === 91 || code === 123) { depth += 1; if (depth > maxImportDepth) throw new Error('import_too_deep') }
    else if (code === 93 || code === 125) depth -= 1
  }
  return JSON.parse(text)
}

/** Strict: an import with an unreadable entry is refused as a whole. */
export function datasetToSnapshot(value: unknown): LocalSnapshot {
  if (!isRecord(value) || (value.version !== 'local-dataset-v1' && value.version !== 'local-dataset-v2')) throw new Error('invalid_local_dataset')
  const { version: _version, exportedAt: _exportedAt, ...content } = value
  const { snapshot, quarantined } = (() => { try { return readSnapshot(content) } catch { throw new Error('invalid_local_dataset') } })()
  if (quarantined) throw new Error('invalid_local_dataset')
  const present = Object.fromEntries(Object.entries(snapshot).filter(([key]) => key === 'extras' ? Object.keys(snapshot.extras).length : content[key] !== undefined))
  return present as unknown as LocalSnapshot
}

export function parseLocalDataset(text: string): LocalSnapshot {
  return datasetToSnapshot(parseImportJson(text))
}
