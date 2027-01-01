// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * In-memory stand-in for the Rust storage commands, for unit and browser tests.
 * It follows apps/desktop/src-tauri/src/storage.rs: the same modes, checks,
 * error strings, and fields that are ignored. The import of old databases, which
 * the host does only while its own never had a row, is not part of it.
 */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export interface HostFault {
  /** Fail the n-th storage command from now, counting from 1. */
  at: number
  /** `after` performs the command and loses the reply. */
  when: 'before' | 'after'
  error?: string
}

const collections: Array<[row: string, field: string, list: boolean]> = [
  ['motifs', 'motifs', true], ['relationships', 'relationships', true], ['field', 'field', false], ['signals', 'signals', true],
  ['captures', 'captures', true], ['symbolic_sessions', 'symbolicSessions', true], ['experience_spaces', 'spaces', true],
]
const emptyValue = (list: boolean): Json => list ? [] : { version: 'field-layout-v1', positions: {}, links: [] }
const isObject = (value: unknown): value is Record<string, Json> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isValid = (value: unknown, list: boolean) => list ? Array.isArray(value) : isObject(value) && value.version === 'field-layout-v1' && isObject(value.positions) && Array.isArray(value.links)
const maxPlaintextBytes = 32 * 1024 * 1024
const maxEnvelopeBytes = Math.ceil((maxPlaintextBytes + 16) / 3) * 4 + 64 * 1024
const maxExportBytes = 128 * 1024 * 1024
const isLongerThan = (text: string, limit: number) => text.length > limit || (text.length * 3 > limit && new TextEncoder().encode(text).length > limit)
const isCounter = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1
/** serde_json maps are ordered by key. */
const reorder = (value: Json): Json => Array.isArray(value) ? value.map(reorder) : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, reorder(value[key])])) : value

export class FakeHost {
  rows = new Map<string, string>()
  generation = 0
  envelope: string | null = null
  /** Old copies that cannot be deleted. The host knows once it tried. */
  leftovers: string[] = []
  private reported: string[] = []
  /** The database can be written but not compacted. */
  vacuumFails = false
  private needsVacuum = false
  /** Another program holds the database, so that deleting the records fails. */
  clearFails: boolean | 'linked' = false
  /** An old database that cannot be read while the current one never had a row. */
  failedImport: string | null = null
  /** Old locations with something that is not in the database; the host looks again when it cleans up. */
  unimported: string[] = []
  exports = new Map<string, string>()
  calls: string[] = []
  fault: HostFault | null = null

  /** Everything on disk, for checking that no plaintext is left. */
  dump() { return JSON.stringify([[...this.rows], this.envelope]) }

  async invoke(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push(command)
    const text = JSON.stringify(args)
    // serde_json refuses the escape that JSON.stringify writes for half a character.
    if (text.match(/\\(?:ud[89a-f][0-9a-f]{2}|.)/g)?.some(escape => escape.length > 2)) throw `invalid args for command ${command}: unexpected end of hex escape`
    const input = JSON.parse(text) as Record<string, Json>
    await Promise.resolve()
    const { fault } = this
    const hit = fault !== null && (fault.at -= 1) === 0
    if (hit) this.fault = null
    if (hit && fault.when === 'before') throw fault.error ?? 'database_error: injected'
    const result = this.dispatch(command, input)
    if (hit) throw fault.error ?? 'database_error: reply lost'
    return result === undefined ? null : JSON.parse(JSON.stringify(result))
  }

  private get remnants() { return this.needsVacuum ? 'traces' : 'none' }

  private dispatch(command: string, args: Record<string, Json>): unknown {
    if (this.failedImport !== null && ['db_status', 'load_state', 'commit_plain', 'commit_vault'].includes(command)) throw `legacy_migration_failed: ${this.failedImport}: database_corrupt: file is not a database`
    switch (command) {
      case 'host_info': return { platform: 'test', app_version: '9.9.9', app_data_dir: '/data', database_path: '/data/tacitweave.db', sandbox: 'app-data-api-only', old_places: this.unimported }
      case 'db_status': return { path: '/data/tacitweave.db', ready: true, tables: 3, schema_version: 3 }
      case 'load_state': return this.load()
      case 'commit_plain': return this.commitPlain(args)
      case 'commit_vault': return this.commitVault(args)
      case 'clear_state':
        // Old copies are deleted even if the database cannot be changed.
        this.unimported = []
        this.reported = []
        this.failedImport = null
        if (this.clearFails) return { generation: this.generation, leftovers: this.leftovers, unimported: [], remnants: this.clearFails === 'linked' ? 'linked' : 'records' }
        this.rows.clear()
        this.envelope = null
        this.generation += 1
        this.needsVacuum = this.vacuumFails
        return { generation: this.generation, leftovers: this.leftovers, unimported: [], remnants: this.remnants }
      // The page stands in for the WebView, see e2e/helpers.ts.
      case 'clear_web_data': return null
      case 'write_export': {
        const name = String(args.name)
        if (name.length > 120 || name.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(json|txt)$/.test(name) || /^(con|prn|aux|nul|(com|lpt)\d)\./i.test(name)) throw 'invalid_export_name'
        if (isLongerThan(String(args.contents), maxExportBytes)) throw 'payload_too_large'
        const [stem, extension] = [name.slice(0, name.lastIndexOf('.')), name.slice(name.lastIndexOf('.'))]
        let path = `/Downloads/${name}`
        for (let suffix = 1; this.exports.has(path); suffix += 1) path = `/Downloads/${stem}-${suffix}${extension}`
        this.exports.set(path, String(args.contents))
        return path
      }
      default: throw `unknown command ${command}`
    }
  }

  private load() {
    const snapshot: Record<string, Json> = {}
    const unreadableRows: Array<{ key: string; value: string; encoding: string }> = []
    let hasPlaintext = false
    for (const [key, text] of [...this.rows].sort()) {
      if (key === 'encrypted') continue
      hasPlaintext = true
      const collection = collections.find(([row]) => row === key)
      let value: Json | undefined
      try { value = JSON.parse(text) as Json } catch { /* unreadable */ }
      if (collection && isValid(value, collection[2])) snapshot[collection[1]] = value!
      else unreadableRows.push({ key, value: text, encoding: 'text' })
    }
    for (const [, field, list] of collections) snapshot[field] ??= emptyValue(list)
    const legacy = this.rows.get('encrypted') ?? null
    const mode = this.envelope !== null ? (hasPlaintext || legacy !== null ? 'conflict' : 'vault') : legacy !== null ? 'legacy-encrypted' : hasPlaintext ? 'plain' : 'empty'
    return { generation: this.generation, mode, snapshot: hasPlaintext ? snapshot : null, envelope: this.envelope, legacyEncrypted: legacy, unreadableKeys: unreadableRows.map(row => row.key), unreadableRows, unimported: this.unimported, leftovers: this.reported, remnants: this.remnants }
  }

  private check({ expectedGeneration, resolveConflict }: Record<string, Json>) {
    if (expectedGeneration !== this.generation) throw 'generation_conflict'
    if (this.envelope !== null && !this.head(this.envelope)) throw 'unsupported_envelope'
    const legacy = this.rows.get('encrypted')
    if (legacy !== undefined && this.parse(legacy)?.version !== 'encrypted-local-state-v1') throw 'unsupported_envelope'
    if (this.envelope !== null && this.rows.size && !resolveConflict) throw 'state_conflict'
  }

  private parse(text: string) {
    try { return JSON.parse(text) as Record<string, unknown> | null } catch { return null }
  }

  private head(text: string) {
    const head = this.parse(text) as { format: string; version: number; vaultId: string; keyEpoch: number; revision: number } | null
    return head?.format === 'tacitweave-envelope' && head.version === 2 && typeof head.vaultId === 'string' && head.vaultId && isCounter(head.keyEpoch) && isCounter(head.revision) ? head : null
  }

  private commitPlain(args: Record<string, Json>) {
    const snapshot = args.snapshot as Record<string, Json>
    const rows = collections.map(([row, field, list]) => {
      const value = snapshot[field]
      if (value === undefined && !['motifs', 'relationships'].includes(row)) return [row, JSON.stringify(emptyValue(list))] as const
      if (!isValid(value, list)) throw `invalid_${row}`
      return [row, JSON.stringify(reorder(value))] as const
    })
    if (isLongerThan(rows.map(([, text]) => text).join(''), maxPlaintextBytes)) throw 'payload_too_large'
    this.check(args)
    if ((this.envelope !== null || this.rows.has('encrypted')) && !args.leaveVault) throw 'vault_present'
    this.rows.delete('encrypted')
    for (const [row, text] of rows) this.rows.set(row, text)
    this.envelope = null
    this.generation += 1
    return { generation: this.generation }
  }

  private commitVault(args: Record<string, Json>) {
    if (typeof args.envelope !== 'string') throw 'invalid_envelope'
    if (isLongerThan(args.envelope, maxEnvelopeBytes)) throw 'payload_too_large'
    const next = this.head(args.envelope)
    if (!next) throw 'invalid_envelope'
    this.check(args)
    const current = this.envelope === null ? null : this.head(this.envelope)
    if (current && current.vaultId === next.vaultId && (next.revision <= current.revision || next.keyEpoch < current.keyEpoch)) throw 'revision_rollback'
    if (this.envelope === null || this.rows.size) this.needsVacuum = true
    this.needsVacuum &&= this.vacuumFails
    this.reported = this.leftovers
    this.rows.clear()
    this.envelope = args.envelope
    this.generation += 1
    return { generation: this.generation, leftovers: this.leftovers, unimported: this.unimported, remnants: this.remnants }
  }
}

/** What the mocked `@tauri-apps/api/core` calls. */
export const tauri = {
  host: new FakeHost(),
  invoke: (command: string, args?: Record<string, unknown>): Promise<unknown> => tauri.host.invoke(command, args),
}
