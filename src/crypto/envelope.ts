// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { base32ToBytes, base64ToBytes, bytesToBase32, bytesToBase64, equalBytes, utf8 } from './encoding'
import { CryptoError } from './errors'
import { assertArgon2idParameters, assertNewPassphrase, cryptoPolicy, normalizePassphrase, passphrasePolicy, resolveSuite, type Argon2idParameters, type CipherSuite, type CryptoPolicy } from './policy'
import { argon2id, digest, hkdf, importAeadKey, open, randomBytes, randomId, seal } from './provider'

/**
 * Envelope format 2.
 *
 *   secret -> Argon2id (passphrase only) -> HKDF -> { slot key, commitment }
 *   slot key -> AES-256-GCM -> random data key
 *   data key -> HKDF -> content key -> AES-256-GCM -> payload
 *
 * Every header field is authenticated: each slot binds its own parameters, and
 * the payload binds the purpose, revision and a digest of all slots.
 */
export const envelopeFormat = 'tacitweave-envelope'
export const envelopeVersion = 2
export type EnvelopePurpose = 'local-vault' | 'portable-backup'

export interface PassphraseSlot {
  kind: 'passphrase'
  kdf: { name: 'argon2id' } & Argon2idParameters
  salt: string
  commitment: string
  iv: string
  wrappedKey: string
}

export interface RecoverySlot {
  kind: 'recovery'
  salt: string
  commitment: string
  iv: string
  wrappedKey: string
}

export type KeySlot = PassphraseSlot | RecoverySlot

export interface Envelope {
  format: typeof envelopeFormat
  version: typeof envelopeVersion
  suite: string
  purpose: EnvelopePurpose
  vaultId: string
  /** Increases whenever the data key is replaced. */
  keyEpoch: number
  /** Increases with every save. */
  revision: number
  slots: KeySlot[]
  payload: { iv: string; ciphertext: string }
}

export type Secret = { kind: 'passphrase'; value: string } | { kind: 'recovery'; value: string }

/** An unlocked envelope. The content key is non-extractable; the data key is not kept. */
export interface EnvelopeSession {
  readonly suite: string
  readonly purpose: EnvelopePurpose
  readonly vaultId: string
  readonly keyEpoch: number
  readonly revision: number
  readonly slots: readonly KeySlot[]
  readonly contentKey: CryptoKey
}

type Header = Pick<Envelope, 'suite' | 'purpose' | 'vaultId' | 'keyEpoch'>

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isCounter = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value)
  if (actual.length !== keys.length || !keys.every(key => Object.prototype.hasOwnProperty.call(value, key))) throw new CryptoError('corrupt', 'fields')
}

/** A JSON array of scalars is an unambiguous encoding: element boundaries cannot shift. */
const context = (label: string, ...parts: Array<string | number>) => utf8(JSON.stringify(['tacitweave', envelopeVersion, label, ...parts]))
const headerParts = (header: Header) => [header.suite, header.purpose, header.vaultId, header.keyEpoch]
const slotParts = (slot: Pick<KeySlot, 'kind' | 'salt'> & { kdf?: PassphraseSlot['kdf'] }) =>
  [slot.kind, slot.salt, ...(slot.kdf ? [slot.kdf.name, slot.kdf.memoryKiB, slot.kdf.passes, slot.kdf.lanes] : [])]

async function payloadContext(suite: CipherSuite, header: Header, revision: number, slots: readonly KeySlot[]) {
  const slotDigest = await digest(suite.hash, context('slots', ...slots.flatMap(slot => [...slotParts(slot), slot.commitment, slot.iv, slot.wrappedKey])))
  return context('payload', ...headerParts(header), revision, bytesToBase64(slotDigest))
}

async function slotKeys(suite: CipherSuite, header: Header, slot: Parameters<typeof slotParts>[0], secret: Uint8Array) {
  const salt = base64ToBytes(slot.salt, 16)
  const input = slot.kdf ? await argon2id(secret, salt, slot.kdf) : secret
  const [key, commitment] = await Promise.all([
    hkdf(suite.hash, input, salt, context('slot-key', ...headerParts(header), slot.kind)),
    hkdf(suite.hash, input, salt, context('slot-commitment', ...headerParts(header), slot.kind)),
  ])
  if (input !== secret) input.fill(0)
  return { key, commitment }
}

async function wrapDataKey(suite: CipherSuite, header: Header, base: { kind: 'recovery'; salt: string } | { kind: 'passphrase'; salt: string; kdf: PassphraseSlot['kdf'] }, secret: Uint8Array, dataKey: Uint8Array): Promise<KeySlot> {
  const { key, commitment } = await slotKeys(suite, header, base, secret)
  const sealed = await seal(await importAeadKey(key), dataKey, context('slot', ...headerParts(header), ...slotParts(base)))
  key.fill(0)
  return { ...base, commitment: bytesToBase64(commitment), iv: bytesToBase64(sealed.iv), wrappedKey: bytesToBase64(sealed.ciphertext) }
}

async function deriveContentKey(suite: CipherSuite, header: Header, dataKey: Uint8Array) {
  const raw = await hkdf(suite.hash, dataKey, utf8(header.vaultId), context('content-key', ...headerParts(header)))
  try { return await importAeadKey(raw) } finally { raw.fill(0) }
}

const recoveryChecksum = async (key: Uint8Array) => (await digest('SHA-256', new Uint8Array([...context('recovery-checksum'), ...key]))).subarray(0, 3)

async function formatRecoveryKey(key: Uint8Array) {
  return bytesToBase32(new Uint8Array([...key, ...await recoveryChecksum(key)])).match(/.{4}/g)!.join('-')
}

/** Returns null for a mistyped key; the checksum says nothing about any envelope. */
export async function parseRecoveryKey(value: string): Promise<Uint8Array | null> {
  if (value.length > 200) return null
  const bytes = base32ToBytes(value)
  if (!bytes || bytes.length !== 35) return null
  const key = bytes.slice(0, 32)
  return equalBytes(await recoveryChecksum(key), bytes.subarray(32)) ? key : null
}

function encodePayload(value: unknown, policy: CryptoPolicy) {
  const bytes = utf8(JSON.stringify(value))
  if (bytes.length > policy.maxPlaintextBytes) throw new CryptoError('policy', 'too_large')
  return bytes
}

export async function createEnvelope(value: unknown, options: {
  purpose: EnvelopePurpose
  passphrase: string
  recovery: boolean
  /** Continue an existing vault under a new data key. */
  previous?: Pick<EnvelopeSession, 'vaultId' | 'keyEpoch' | 'revision'>
  policy?: CryptoPolicy
}): Promise<{ envelope: Envelope; session: EnvelopeSession; recoveryKey: string | null }> {
  const policy = options.policy ?? cryptoPolicy
  const suite = resolveSuite(policy.defaultSuite, 'encrypt', policy)
  assertNewPassphrase(options.passphrase, options.purpose === 'portable-backup' ? 'backup' : 'unlock')
  const header: Header = { suite: suite.id, purpose: options.purpose, vaultId: options.previous?.vaultId ?? randomId(), keyEpoch: (options.previous?.keyEpoch ?? 0) + 1 }
  const dataKey = randomBytes(32)
  const slots = [await wrapDataKey(suite, header, { kind: 'passphrase', salt: bytesToBase64(randomBytes(16)), kdf: { name: 'argon2id', ...suite.defaults } }, utf8(normalizePassphrase(options.passphrase)), dataKey)]
  let recoveryKey: string | null = null
  if (options.recovery) {
    const raw = randomBytes(32)
    slots.push(await wrapDataKey(suite, header, { kind: 'recovery', salt: bytesToBase64(randomBytes(16)) }, raw, dataKey))
    recoveryKey = await formatRecoveryKey(raw)
    raw.fill(0)
  }
  const contentKey = await deriveContentKey(suite, header, dataKey)
  dataKey.fill(0)
  const { envelope, session } = await sealEnvelope({ ...header, revision: options.previous?.revision ?? 0, slots, contentKey }, value, policy)
  return { envelope, session, recoveryKey }
}

/** Encrypts the next revision. Callers must save the envelope before adopting the returned session. */
export async function sealEnvelope(session: EnvelopeSession, value: unknown, policy: CryptoPolicy = cryptoPolicy): Promise<{ envelope: Envelope; session: EnvelopeSession }> {
  const suite = resolveSuite(session.suite, 'encrypt', policy)
  const revision = session.revision + 1
  const header: Header = { suite: session.suite, purpose: session.purpose, vaultId: session.vaultId, keyEpoch: session.keyEpoch }
  const sealed = await seal(session.contentKey, encodePayload(value, policy), await payloadContext(suite, header, revision, session.slots))
  return {
    envelope: { format: envelopeFormat, version: envelopeVersion, ...header, revision, slots: [...session.slots], payload: { iv: bytesToBase64(sealed.iv), ciphertext: bytesToBase64(sealed.ciphertext) } },
    session: { ...session, revision },
  }
}

function parseSlot(value: unknown, suite: CipherSuite): KeySlot {
  if (!isObject(value)) throw new CryptoError('corrupt', 'slot')
  if (value.kind !== 'passphrase' && value.kind !== 'recovery') throw new CryptoError('unsupported', 'slot_kind')
  assertExactKeys(value, ['kind', 'salt', 'commitment', 'iv', 'wrappedKey', ...(value.kind === 'passphrase' ? ['kdf'] : [])])
  base64ToBytes(value.salt, 16)
  base64ToBytes(value.commitment, 32)
  base64ToBytes(value.iv, 12)
  base64ToBytes(value.wrappedKey, 48)
  if (value.kind === 'passphrase') {
    if (!isObject(value.kdf)) throw new CryptoError('corrupt', 'kdf')
    if (value.kdf.name !== suite.passwordKdf) throw new CryptoError('unsupported', 'kdf')
    assertExactKeys(value.kdf, ['name', 'memoryKiB', 'passes', 'lanes'])
    assertArgon2idParameters(suite, value.kdf as unknown as Argon2idParameters)
  }
  return value as unknown as KeySlot
}

/** Validates structure and policy only; authenticity is checked by openEnvelope. */
export function parseEnvelope(value: unknown, purpose: EnvelopePurpose, policy: CryptoPolicy = cryptoPolicy): Envelope {
  if (!isObject(value)) throw new CryptoError('corrupt', 'envelope')
  if (value.format !== envelopeFormat || value.version !== envelopeVersion) throw new CryptoError('unsupported', 'version')
  const suite = resolveSuite(value.suite, 'decrypt', policy)
  assertExactKeys(value, ['format', 'version', 'suite', 'purpose', 'vaultId', 'keyEpoch', 'revision', 'slots', 'payload'])
  if (value.purpose !== purpose) throw new CryptoError('policy', 'purpose')
  if (typeof value.vaultId !== 'string' || !/^[0-9a-f]{32}$/.test(value.vaultId)) throw new CryptoError('corrupt', 'vaultId')
  if (!isCounter(value.keyEpoch) || !isCounter(value.revision)) throw new CryptoError('corrupt', 'counter')
  if (!Array.isArray(value.slots) || value.slots.length < 1 || value.slots.length > 2) throw new CryptoError('corrupt', 'slots')
  const slots = value.slots.map(slot => parseSlot(slot, suite))
  if (new Set(slots.map(slot => slot.kind)).size !== slots.length) throw new CryptoError('corrupt', 'slots')
  if (!isObject(value.payload)) throw new CryptoError('corrupt', 'payload')
  assertExactKeys(value.payload, ['iv', 'ciphertext'])
  if (typeof value.payload.ciphertext !== 'string' || value.payload.ciphertext.length > Math.ceil((policy.maxPlaintextBytes + 16) / 3) * 4) throw new CryptoError('policy', 'too_large')
  base64ToBytes(value.payload.iv, 12)
  return value as unknown as Envelope
}

export async function openEnvelope(input: unknown, secret: Secret, purpose: EnvelopePurpose, policy: CryptoPolicy = cryptoPolicy): Promise<{ value: unknown; session: EnvelopeSession }> {
  const envelope = parseEnvelope(input, purpose, policy)
  const suite = resolveSuite(envelope.suite, 'decrypt', policy)
  const slot = envelope.slots.find(entry => entry.kind === secret.kind)
  if (!slot) throw new CryptoError('wrong_secret', 'no_slot')
  if (secret.kind === 'passphrase' && secret.value.length > passphrasePolicy.maxLength * 4) throw new CryptoError('wrong_secret')
  const raw = secret.kind === 'passphrase' ? utf8(normalizePassphrase(secret.value)) : await parseRecoveryKey(secret.value)
  if (!raw) throw new CryptoError('wrong_secret', 'recovery_format')
  const header: Header = { suite: envelope.suite, purpose: envelope.purpose, vaultId: envelope.vaultId, keyEpoch: envelope.keyEpoch }
  const { key, commitment } = await slotKeys(suite, header, slot, raw)
  raw.fill(0)
  if (!equalBytes(commitment, base64ToBytes(slot.commitment, 32))) throw new CryptoError('wrong_secret')
  const dataKey = await open(await importAeadKey(key), base64ToBytes(slot.iv, 12), base64ToBytes(slot.wrappedKey, 48), context('slot', ...headerParts(header), ...slotParts(slot)))
  key.fill(0)
  const contentKey = await deriveContentKey(suite, header, dataKey)
  dataKey.fill(0)
  const plaintext = await open(contentKey, base64ToBytes(envelope.payload.iv, 12), base64ToBytes(envelope.payload.ciphertext), await payloadContext(suite, header, envelope.revision, envelope.slots))
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)) } catch { throw new CryptoError('corrupt', 'plaintext') }
  return { value, session: { ...header, revision: envelope.revision, slots: envelope.slots, contentKey } }
}
