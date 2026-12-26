// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { base64ToBytes, utf8 } from './encoding'
import { CryptoError } from './errors'

/**
 * Read-only support for the two PBKDF2 formats written up to v0.1.5, so that
 * existing records can be moved to the current envelope. There is deliberately
 * no encrypt function here.
 */
export const legacyFormats = {
  state: { tag: 'version', value: 'encrypted-local-state-v1', suffix: 'tacitweave-data-v1' },
  backup: { tag: 'format', value: 'tacitweave-encrypted-backup-v1', suffix: 'tacitweave-backup-v1' },
} as const

// Every released build wrote exactly this count.
const releasedIterations = 120_000

export function isLegacyPayload(value: unknown, kind: keyof typeof legacyFormats): boolean {
  return Boolean(value) && typeof value === 'object' && (value as Record<string, unknown>)[legacyFormats[kind].tag] === legacyFormats[kind].value
}

export async function openLegacy(value: unknown, secret: string, kind: keyof typeof legacyFormats): Promise<unknown> {
  if (!isLegacyPayload(value, kind)) throw new CryptoError('unsupported', 'legacy')
  const payload = value as Record<string, unknown>
  if (payload.iterations !== releasedIterations) throw new CryptoError('policy', 'iterations')
  const salt = base64ToBytes(payload.salt, 16)
  const iv = base64ToBytes(payload.iv, 12)
  const ciphertext = base64ToBytes(payload.ciphertext)
  const material = await crypto.subtle.importKey('raw', utf8(`${secret}\u0000${legacyFormats[kind].suffix}`) as BufferSource, 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt as BufferSource, iterations: releasedIterations, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
  let plaintext: ArrayBuffer
  try {
    plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, ciphertext as BufferSource)
    // This format has no commitment, so a wrong secret and damaged data look the same.
  } catch { throw new CryptoError('wrong_secret', 'legacy') }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) } catch { throw new CryptoError('corrupt', 'plaintext') }
}
