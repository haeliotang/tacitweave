#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Independent reader for tacitweave-envelope v2, written against the format
 * description and using only node:crypto (OpenSSL). It shares no code with
 * src/crypto, so it cross-checks that implementation and lets a person open
 * their own backup without the app. Requires Node 24.7 or later (Argon2).
 *
 *   node scripts/envelope-reference.mjs <envelope.json> [--recovery] [--out plaintext.json]
 *
 * The secret is read from standard input, never from the command line.
 */
import { argon2Sync, createDecipheriv, createHash, hkdfSync, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const suites = { 'TW-A256GCM-HKDFSHA256-ARGON2ID-1': { hash: 'sha256' } }
const context = (label, ...parts) => Buffer.from(JSON.stringify(['tacitweave', 2, label, ...parts]))

function decrypt(key, iv, sealed, aad) {
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  decipher.setAAD(aad)
  decipher.setAuthTag(sealed.subarray(-16))
  return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
}

export function recoveryKeyBytes(text) {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  let bits = ''
  for (const char of text.toUpperCase().replace(/[\s-]/g, '')) bits += alphabet.indexOf(char).toString(2).padStart(5, '0')
  const bytes = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))
  const checksum = createHash('sha256').update(context('recovery-checksum')).update(bytes.subarray(0, 32)).digest().subarray(0, 3)
  if (bytes.length !== 35 || !timingSafeEqual(checksum, bytes.subarray(32))) throw new Error('mistyped recovery key')
  return bytes.subarray(0, 32)
}

export function openEnvelopeReference(envelope, secret) {
  if (envelope.format !== 'tacitweave-envelope' || envelope.version !== 2 || !Object.hasOwn(suites, envelope.suite)) throw new Error('unsupported envelope')
  const { hash } = suites[envelope.suite]
  const header = [envelope.suite, envelope.purpose, envelope.vaultId, envelope.keyEpoch]
  const slot = envelope.slots.find(entry => entry.kind === secret.kind)
  if (!slot) throw new Error('no such slot')
  const bytes = value => Buffer.from(value, 'base64')
  const slotParts = entry => [entry.kind, entry.salt, ...(entry.kdf ? [entry.kdf.name, entry.kdf.memoryKiB, entry.kdf.passes, entry.kdf.lanes] : [])]
  const input = slot.kind === 'passphrase'
    ? argon2Sync('argon2id', { message: Buffer.from(secret.value.normalize('NFKC')), nonce: bytes(slot.salt), parallelism: slot.kdf.lanes, tagLength: 32, memory: slot.kdf.memoryKiB, passes: slot.kdf.passes })
    : recoveryKeyBytes(secret.value)
  const derive = label => Buffer.from(hkdfSync(hash, input, bytes(slot.salt), context(label, ...header, slot.kind), 32))
  if (!timingSafeEqual(derive('slot-commitment'), bytes(slot.commitment))) throw new Error('wrong secret')
  const dataKey = decrypt(derive('slot-key'), bytes(slot.iv), bytes(slot.wrappedKey), context('slot', ...header, ...slotParts(slot)))
  const contentKey = Buffer.from(hkdfSync(hash, dataKey, Buffer.from(envelope.vaultId), context('content-key', ...header), 32))
  const slotDigest = createHash(hash).update(context('slots', ...envelope.slots.flatMap(entry => [...slotParts(entry), entry.commitment, entry.iv, entry.wrappedKey]))).digest('base64')
  return JSON.parse(decrypt(contentKey, bytes(envelope.payload.iv), bytes(envelope.payload.ciphertext), context('payload', ...header, envelope.revision, slotDigest)).toString('utf8'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const file = args.find((value, index) => !value.startsWith('--') && args[index - 1] !== '--out')
  if (!file) { console.error('usage: envelope-reference.mjs <envelope.json> [--recovery] [--out plaintext.json]   (secret on stdin)'); process.exit(2) }
  try {
    const secret = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
    const text = `${JSON.stringify(openEnvelopeReference(JSON.parse(readFileSync(file, 'utf8')), { kind: args.includes('--recovery') ? 'recovery' : 'passphrase', value: secret }), null, 2)}\n`
    const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : null
    if (out) writeFileSync(out, text, { mode: 0o600, flag: 'wx' })
    else process.stdout.write(text)
  } catch (error) { console.error(error instanceof Error ? error.message : 'failed'); process.exit(1) }
}
