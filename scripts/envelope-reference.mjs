#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Independent reader for tacitweave-envelope v2, written against the format
 * description and using only node:crypto (OpenSSL). It shares no code with
 * src/crypto, so it cross-checks that implementation and lets a person open
 * their own data without the app. Requires Node 24.8 or later.
 *
 *   node scripts/envelope-reference.mjs <file.json> [--recovery] [--pick <name>] [--out plaintext.json]
 *
 * <file.json> is an encrypted backup, a bare envelope, or the app's raw-state
 * export, which can hold several envelopes. The secret is read from standard
 * input, never from the command line. See docs/restore-without-app.md.
 */
import { argon2Sync, createDecipheriv, createHash, hkdfSync, timingSafeEqual } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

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
  // As in the app: O is read as 0, I and L as 1.
  const digits = [...text.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')].map(char => alphabet.indexOf(char))
  if (digits.length !== 56 || digits.includes(-1)) throw new Error('mistyped recovery key')
  const bytes = Buffer.from(digits.map(digit => digit.toString(2).padStart(5, '0')).join('').match(/.{8}/g).map(byte => parseInt(byte, 2)))
  const checksum = createHash('sha256').update(context('recovery-checksum')).update(bytes.subarray(0, 32)).digest().subarray(0, 3)
  if (!timingSafeEqual(checksum, bytes.subarray(32))) throw new Error('mistyped recovery key')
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

/** Every envelope in a file, newest state first: unsaved edits, then the stored vault, then a browser copy. */
export function findEnvelopes(file) {
  if (file?.format !== 'tacitweave-raw-state-v1') return [{ name: 'file', envelope: file }]
  const parse = text => { try { return JSON.parse(text) } catch { return null } }
  const texts = { unsaved: file.unsaved, main: file.main?.envelope, browser: parse(file.browser?.['tacitweave.state.v2'])?.envelope }
  return Object.entries(texts)
    .filter(([, text], index, all) => typeof text === 'string' && all.findIndex(([, other]) => other === text) === index)
    .map(([name, text]) => ({ name, envelope: parse(text) }))
}

/** Records from a vault in the form that the app imports; anything else unchanged. */
const importable = (envelope, value) => envelope.purpose === 'local-vault' && value?.motifs && value.relationships
  ? { ...value, version: 'local-dataset-v2', exportedAt: new Date().toISOString() } : value

const usage = 'usage: envelope-reference.mjs <file.json> [--recovery] [--pick unsaved|main|browser] [--out plaintext.json]   (secret on stdin)'

function readArguments() {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { recovery: { type: 'boolean' }, pick: { type: 'string' }, out: { type: 'string' } } })
    if (positionals.length === 1 && values.out !== '') return { file: positionals[0], ...values }
  } catch (error) { console.error(error.message) }
  console.error(usage)
  process.exit(2)
}

function main() {
  const { file, recovery, pick, out } = readArguments()
  const found = findEnvelopes(JSON.parse(readFileSync(file, 'utf8')))
  const candidates = found.filter(({ name }) => !pick || name === pick)
  if (!candidates.length) throw new Error(`no ${pick ?? 'v2'} envelope in this file; unencrypted records and v0.1.5 ciphertext are left as they are`)
  const secret = { kind: recovery ? 'recovery' : 'passphrase', value: readFileSync(0, 'utf8').replace(/\r?\n$/, '') }
  for (const { name, envelope } of candidates) {
    let value
    try {
      if (!envelope) throw new Error('damaged envelope')
      value = openEnvelopeReference(envelope, secret)
    } catch (error) { console.error(`${name}: ${error.message}`); continue }
    const text = `${JSON.stringify(importable(envelope, value), null, 2)}\n`
    if (out) writeFileSync(out, text, { mode: 0o600, flag: 'wx' })
    else process.stdout.write(text)
    console.error(`opened: ${name} (${envelope.purpose}, vault ${envelope.vaultId}, key epoch ${envelope.keyEpoch}, revision ${envelope.revision})`)
    const others = found.filter(other => other.name !== name).map(other => other.name)
    if (others.length) console.error(`also in this file, choose with --pick: ${others.join(', ')}`)
    return
  }
  process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { main() } catch (error) { console.error(error instanceof Error ? error.message : 'failed'); process.exitCode = 1 }
}
