// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { argon2idAsync } from '@noble/hashes/argon2.js'
import { CryptoError } from './errors'
import type { Argon2idParameters, CipherSuite } from './policy'

/**
 * The only module that calls cryptographic primitives. AES-GCM, HKDF, HMAC and
 * SHA-2 come from WebCrypto; Argon2id, which WebCrypto lacks, from @noble/hashes.
 */
const source = (bytes: Uint8Array) => bytes as BufferSource

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  try { crypto.getRandomValues(bytes) } catch { throw new CryptoError('rng_failure') }
  // A stubbed or broken source that leaves the buffer untouched (chance 2^-96 or less otherwise).
  if (length >= 12 && bytes.every(byte => byte === 0)) throw new CryptoError('rng_failure')
  return bytes
}

export function randomId(): string {
  return [...randomBytes(16)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function digest(hash: CipherSuite['hash'], data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(hash, source(data)))
}

export async function argon2id(secret: Uint8Array, salt: Uint8Array, cost: Argon2idParameters): Promise<Uint8Array> {
  return argon2idAsync(secret, salt, { m: cost.memoryKiB, t: cost.passes, p: cost.lanes, dkLen: 32, version: 0x13, asyncTick: 16 })
}

/** Only for high-entropy input: HKDF adds no guessing cost. */
export async function hkdf(hash: CipherSuite['hash'], input: Uint8Array, salt: Uint8Array, info: Uint8Array, length = 32): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', source(input), 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash, salt: source(salt), info: source(info) }, key, length * 8))
}

export async function importAeadKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new CryptoError('policy', 'key_length')
  return crypto.subtle.importKey('raw', source(raw), 'AES-GCM', false, ['encrypt', 'decrypt'])
}

/** Always draws a fresh nonce, so a caller cannot reuse one. */
export async function seal(key: CryptoKey, plaintext: Uint8Array, additionalData: Uint8Array): Promise<{ iv: Uint8Array; ciphertext: Uint8Array }> {
  const iv = randomBytes(12)
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: source(iv), additionalData: source(additionalData), tagLength: 128 }, key, source(plaintext))
  return { iv, ciphertext: new Uint8Array(ciphertext) }
}

export async function open(key: CryptoKey, iv: Uint8Array, ciphertext: Uint8Array, additionalData: Uint8Array): Promise<Uint8Array> {
  if (iv.length !== 12 || ciphertext.length < 16) throw new CryptoError('corrupt', 'length')
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: source(iv), additionalData: source(additionalData), tagLength: 128 }, key, source(ciphertext)))
  } catch { throw new CryptoError('corrupt', 'authentication') }
}

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey('raw', source(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, source(data)))
}
