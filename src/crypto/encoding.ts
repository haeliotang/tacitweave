// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { CryptoError } from './errors'

export const utf8 = (value: string) => new TextEncoder().encode(value)

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  return btoa(binary)
}

/** Strict decoder: rejects whitespace, missing padding and non-zero trailing bits. */
export function base64ToBytes(value: unknown, expectedLength?: number): Uint8Array {
  if (typeof value !== 'string' || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) throw new CryptoError('corrupt', 'base64')
  let binary: string
  try { binary = atob(value) } catch { throw new CryptoError('corrupt', 'base64') }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  if (expectedLength !== undefined && bytes.length !== expectedLength) throw new CryptoError('corrupt', 'length')
  // Only the last quantum can be non-canonical.
  if (bytes.length && bytesToBase64(bytes.subarray(Math.floor((bytes.length - 1) / 3) * 3)) !== value.slice(-4)) throw new CryptoError('corrupt', 'base64')
  return bytes
}

/** Constant-time for equal lengths, to the extent a JavaScript engine allows. */
export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1) difference |= left[index] ^ right[index]
  return difference === 0
}

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** Crockford base32 without padding. */
export function bytesToBase32(bytes: Uint8Array): string {
  let output = ''
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte
    bits += 8
    while (bits >= 5) { bits -= 5; output += alphabet[(buffer >> bits) & 31] }
    buffer &= (1 << bits) - 1
  }
  return bits ? output + alphabet[(buffer << (5 - bits)) & 31] : output
}

export function base32ToBytes(value: string): Uint8Array | null {
  const bytes: number[] = []
  let buffer = 0
  let bits = 0
  for (const char of value.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')) {
    const digit = alphabet.indexOf(char)
    if (digit < 0) return null
    buffer = (buffer << 5) | digit
    bits += 5
    if (bits >= 8) { bits -= 8; bytes.push((buffer >> bits) & 255) }
    buffer &= (1 << bits) - 1
  }
  return buffer === 0 ? Uint8Array.from(bytes) : null
}
