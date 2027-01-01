// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { invoke } from '@tauri-apps/api/core'
import type { CommitOptions, StateBackend, StoredState } from './state-backend'
import { toStoreError } from './store-error'

export interface HostInfo {
  platform: string
  app_version: string
  app_data_dir: string
  database_path: string
  sandbox: string
  /** Old locations that hold files, whether or not they were imported. */
  old_places: string[]
}

export interface DbStatus {
  path: string
  ready: boolean
  tables: number
  schema_version: number
}

export function isTauriRuntime() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/** Only for status text; storage commands report their errors instead. */
export async function getHostInfo(): Promise<HostInfo | null> {
  if (!isTauriRuntime()) return null
  try { return await invoke<HostInfo>('host_info') } catch { return null }
}

export async function getDbStatus(): Promise<DbStatus | null> {
  if (!isTauriRuntime()) return null
  try { return await invoke<DbStatus>('db_status') } catch { return null }
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>(command, args) } catch (cause) { throw toStoreError(cause) }
}

const hostCollections = new Set(['motifs', 'relationships', 'field', 'signals', 'captures', 'symbolicSessions', 'spaces'])

/**
 * The host stores one row per known collection and ignores other fields. They
 * travel inside the layout row, whose extra fields it stores unchanged.
 */
function packSnapshot(snapshot: Record<string, unknown>) {
  const entries = Object.entries(snapshot)
  const known = Object.fromEntries(entries.filter(([name]) => hostCollections.has(name)))
  return { ...known, field: { ...known.field as object, carried: Object.fromEntries(entries.filter(([name]) => !hostCollections.has(name))) } }
}

function unpackSnapshot(value: unknown): unknown {
  const snapshot = value as { field?: { carried?: unknown } } | null
  if (!snapshot?.field || typeof snapshot.field.carried !== 'object') return value
  const { carried, ...field } = snapshot.field
  return { ...carried as object, ...snapshot, field }
}

/** The desktop database, see security/CRYPTO-ARCHITECTURE.md section 3. */
export const hostBackend: StateBackend = {
  async load() {
    const stored = await call<StoredState>('load_state')
    return { ...stored, snapshot: unpackSnapshot(stored.snapshot) }
  },
  commitPlain: (expectedGeneration: number, snapshot: Record<string, unknown>, { leaveVault, resolveConflict }: CommitOptions) =>
    call('commit_plain', { expectedGeneration, snapshot: packSnapshot(snapshot), leaveVault, resolveConflict }),
  commitVault: (expectedGeneration, envelope, { resolveConflict }) => call('commit_vault', { expectedGeneration, envelope, resolveConflict }),
  clear: () => call('clear_state'),
}

export const writeExport = (name: string, contents: string) => call<string>('write_export', { name, contents })

/** Everything the WebView stores, localStorage included. Records are not kept there. */
export const clearWebData = () => call<void>('clear_web_data')
