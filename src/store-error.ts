// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later

/** A storage failure with a stable code; the UI turns the code into text (store-messages.ts). */
export class StoreError extends Error {
  constructor(readonly code: string, readonly detail = '') {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'StoreError'
  }
}

/** Accepts StoreError, CryptoError, SnapshotError, browser quota errors, and the strings the Rust host rejects with. */
export function toStoreError(cause: unknown): StoreError {
  if (cause instanceof StoreError) return cause
  if (cause instanceof Error) {
    if (cause.name === 'QuotaExceededError') return new StoreError('quota')
    if ('code' in cause && typeof cause.code === 'string') return new StoreError(cause.code, cause.message.slice(cause.code.length + 2))
    return new StoreError('failed', cause.message)
  }
  const text = String(cause)
  const match = /^([a-z][a-z0-9_]*)(?::\s*(.*))?$/s.exec(text)
  return match ? new StoreError(match[1], match[2]) : new StoreError('failed', text)
}
