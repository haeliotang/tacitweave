// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { argon2Sync } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { argon2id as nobleArgon2id } from '@noble/hashes/argon2.js'
// @ts-expect-error plain JavaScript without type declarations
import { openEnvelopeReference } from '../../scripts/envelope-reference.mjs'
import { base32ToBytes, base64ToBytes, bytesToBase32, bytesToBase64 } from './encoding'
import { createEnvelope, openEnvelope, parseEnvelope, parseRecoveryKey, sealEnvelope, type Envelope } from './envelope'
import { openLegacy } from './legacy'
import { assertNewPassphrase, cryptoPolicy, type CryptoPolicy } from './policy'
import { argon2id, hkdf, hmacSha256, importAeadKey, open, randomBytes } from './provider'
import envelopeVector from './vectors/envelope-v2.json'
import legacyVector from './vectors/legacy-v0.1.5.json'

// Several tests run Argon2id at the shipped cost, which takes long on a busy machine.
vi.setConfig({ testTimeout: 60_000 })

const hex = (text: string) => Uint8Array.from(text.replace(/\s/g, '').match(/../g) ?? [], byte => parseInt(byte, 16))
const passphrase = 'correct horse 7'
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
// Test-only cost for cases that are not about the cost. The shipped cost and
// limits are covered by the stored vector and the OpenSSL comparison.
const cheap = { memoryKiB: 1024, passes: 1, lanes: 1 }
const fast: CryptoPolicy = { ...cryptoPolicy, suites: cryptoPolicy.suites.map(suite => ({ ...suite, defaults: cheap, accepted: { ...suite.accepted, min: cheap } })) }
const make = (value: unknown = { a: 1 }, extra = {}) => createEnvelope(value, { purpose: 'local-vault', passphrase, recovery: true, policy: fast, ...extra })
const unlock = (envelope: unknown, value = passphrase) => openEnvelope(envelope, { kind: 'passphrase', value }, 'local-vault', fast)

afterEach(() => vi.restoreAllMocks())

describe('primitive known answers', () => {
  it('Argon2id: RFC 9106 section 5.3', () => {
    const tag = nobleArgon2id(new Uint8Array(32).fill(1), new Uint8Array(16).fill(2), { t: 3, m: 32, p: 4, version: 0x13, dkLen: 32, key: new Uint8Array(8).fill(3), personalization: new Uint8Array(12).fill(4) })
    expect(tag).toEqual(hex('0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659'))
  })
  it('Argon2id: matches OpenSSL at the cost used for new data', async () => {
    const salt = randomBytes(16)
    const cost = cryptoPolicy.suites[0].defaults
    const expected = argon2Sync('argon2id', { message: Buffer.from(passphrase), nonce: salt, parallelism: cost.lanes, tagLength: 32, memory: cost.memoryKiB, passes: cost.passes })
    expect(Buffer.from(await argon2id(new TextEncoder().encode(passphrase), salt, cost))).toEqual(expected)
  })
  it('HKDF-SHA256: RFC 5869 test case 1', async () => {
    expect(await hkdf('SHA-256', new Uint8Array(22).fill(0x0b), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42)).toEqual(hex('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'))
  })
  it('HMAC-SHA256: RFC 4231 test case 2', async () => {
    expect(await hmacSha256(new TextEncoder().encode('Jefe'), new TextEncoder().encode('what do ya want for nothing?'))).toEqual(hex('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'))
  })
  it('AES-256-GCM: GCM specification test case 16', async () => {
    const plaintext = await open(await importAeadKey(hex('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308')), hex('cafebabefacedbaddecaf888'),
      hex('522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f66276fc6ece0f4e1768cddf8853bb2d551b'),
      hex('feedfacedeadbeeffeedfacedeadbeefabaddad2')).then(value => value, error => error)
    // The specification's ciphertext is 60 bytes followed by a 16-byte tag.
    expect(plaintext).toEqual(hex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39'))
  })
})

describe('envelope', () => {
  it('opens the stored vector, and an independent OpenSSL implementation agrees', async () => {
    for (const secret of [{ kind: 'passphrase', value: envelopeVector.passphrase }, { kind: 'recovery', value: envelopeVector.recoveryKey }] as const) {
      expect((await openEnvelope(envelopeVector.envelope, secret, 'local-vault')).value).toEqual(envelopeVector.value)
      expect(openEnvelopeReference(envelopeVector.envelope, secret)).toEqual(envelopeVector.value)
    }
  })

  it('round-trips new envelopes in both implementations', async () => {
    const value = { text: '片段 🌊', list: [1, 2, 3] }
    const { envelope, recoveryKey } = await make(value)
    expect(JSON.stringify(envelope)).not.toContain('片段')
    expect((await unlock(clone(envelope))).value).toEqual(value)
    expect((await openEnvelope(envelope, { kind: 'recovery', value: recoveryKey!.toLowerCase().replaceAll('-', ' ') }, 'local-vault', fast)).value).toEqual(value)
    expect(openEnvelopeReference(clone(envelope), { kind: 'passphrase', value: passphrase })).toEqual(value)
  })

  it('separates a wrong secret from damage', async () => {
    const { envelope } = await make()
    await expect(unlock(envelope, 'correct horse 8')).rejects.toMatchObject({ code: 'wrong_secret' })
    await expect(openEnvelope(envelope, { kind: 'recovery', value: 'AAAA' }, 'local-vault', fast)).rejects.toMatchObject({ code: 'wrong_secret' })
    const damaged = clone(envelope)
    damaged.payload.ciphertext = `${damaged.payload.ciphertext[0] === 'A' ? 'B' : 'A'}${damaged.payload.ciphertext.slice(1)}`
    await expect(unlock(damaged)).rejects.toMatchObject({ code: 'corrupt' })
  })

  it('authenticates every field: no single change is accepted', async () => {
    const { envelope } = await make()
    const other = (await make()).envelope
    const flip = (text: string) => { const bytes = base64ToBytes(text); bytes[0] ^= 1; return bytesToBase64(bytes) }
    const changes: Array<[string, (value: Envelope) => void]> = [
      ['vaultId', value => { value.vaultId = other.vaultId }],
      ['keyEpoch', value => { value.keyEpoch += 1 }],
      ['revision', value => { value.revision += 1 }],
      ['purpose', value => { value.purpose = 'portable-backup' }],
      ['kdf cost', value => { (value.slots[0] as { kdf: { passes: number } }).kdf.passes += 1 }],
      ['removed recovery slot', value => { value.slots.pop() }],
      ['swapped slot order', value => { value.slots.reverse() }],
      ['foreign recovery slot', value => { value.slots[1] = other.slots[1] }],
      ['foreign payload', value => { value.payload = other.payload }],
      ['payload iv', value => { value.payload.iv = flip(value.payload.iv) }],
      ['truncated payload', value => { value.payload.ciphertext = bytesToBase64(base64ToBytes(value.payload.ciphertext).slice(0, -1)) }],
      ...(['salt', 'commitment', 'iv', 'wrappedKey'] as const).flatMap(field => [0, 1].map(index => [`slot ${index} ${field}`, (value: Envelope) => { value.slots[index][field] = flip(value.slots[index][field]) }] as [string, (value: Envelope) => void])),
    ]
    for (const [name, change] of changes) {
      const changed = clone(envelope)
      change(changed)
      await expect(unlock(changed), name).rejects.toMatchObject({ name: 'CryptoError' })
    }
  })

  it('refuses unknown versions, suites, slots and out-of-policy costs before doing any work', async () => {
    const { envelope } = await make()
    const changed = (change: (value: any) => void) => { const value = clone(envelope); change(value); return () => parseEnvelope(value, 'local-vault', fast) }
    expect(changed(value => { value.version = 3 })).toThrow('unsupported')
    expect(changed(value => { value.format = 'other' })).toThrow('unsupported')
    expect(changed(value => { value.suite = 'NONE' })).toThrow('unsupported')
    expect(changed(value => { value.slots[0].kind = 'keychain' })).toThrow('unsupported')
    expect(changed(value => { value.slots[0].kdf.name = 'pbkdf2' })).toThrow('unsupported')
    expect(changed(value => { value.slots[0].kdf.memoryKiB = 8 })).toThrow('policy')
    expect(changed(value => { value.slots[0].kdf.memoryKiB = 2 ** 31 })).toThrow('policy')
    expect(changed(value => { value.slots[0].kdf.passes = 1.5 })).toThrow('corrupt')
    expect(changed(value => { value.slots[1] = value.slots[0] })).toThrow('corrupt')
    expect(changed(value => { value.slots = [] })).toThrow('corrupt')
    expect(changed(value => { value.extra = true })).toThrow('corrupt')
    expect(changed(value => { value.payload.iv += '\n' })).toThrow('corrupt')
    for (const value of [null, 1, 'x', [], {}]) expect(() => parseEnvelope(value, 'local-vault')).toThrow(/corrupt|unsupported/)
  })

  it('enforces the shipped cost limits on stored data', () => {
    const withCost = (cost: object) => { const value = clone(envelopeVector.envelope) as any; Object.assign(value.slots[0].kdf, cost); return () => parseEnvelope(value, 'local-vault') }
    expect(withCost({})).not.toThrow()
    expect(envelopeVector.envelope.slots[0].kdf).toMatchObject(cryptoPolicy.suites[0].defaults)
    for (const cost of [{ memoryKiB: 19_455 }, { passes: 1 }, { lanes: 0 }, { memoryKiB: 262_145 }, { passes: 9 }, { lanes: 5 }]) expect(withCost(cost), JSON.stringify(cost)).toThrow('policy')
  })

  it('never repeats a nonce or a salt, and advances the revision', async () => {
    let { session, envelope } = await make()
    const nonces = new Set([envelope.payload.iv])
    for (let index = 0; index < 200; index += 1) {
      ({ session, envelope } = await sealEnvelope(session, { index }, fast))
      nonces.add(envelope.payload.iv)
    }
    expect(nonces.size).toBe(201)
    expect(envelope.revision).toBe(201)
    const another = (await make()).envelope
    expect(another.slots[0].salt).not.toBe(envelope.slots[0].salt)
  })

  it('rotation keeps the vault identity and locks out the old secrets', async () => {
    const first = await make({ v: 1 })
    const second = await make({ v: 1 }, { passphrase: 'a new teapot 9', previous: first.session })
    expect(second.envelope).toMatchObject({ vaultId: first.envelope.vaultId, keyEpoch: 2, revision: 2 })
    await expect(unlock(second.envelope)).rejects.toMatchObject({ code: 'wrong_secret' })
    await expect(openEnvelope(second.envelope, { kind: 'recovery', value: first.recoveryKey! }, 'local-vault', fast)).rejects.toMatchObject({ code: 'wrong_secret' })
    expect((await unlock(second.envelope, 'a new teapot 9')).value).toEqual({ v: 1 })
  })

  it('keeps purposes apart', async () => {
    const { envelope } = await make({}, { purpose: 'portable-backup', passphrase: 'a long enough passphrase', recovery: false })
    await expect(unlock(envelope, 'a long enough passphrase')).rejects.toMatchObject({ code: 'policy' })
  })

  it('switches suites through policy alone, and a retired suite can be read but not written', async () => {
    const next = { ...fast.suites[0], id: 'TEST-HKDFSHA512', hash: 'SHA-512' as const }
    const both: CryptoPolicy = { ...fast, defaultSuite: next.id, suites: [{ ...fast.suites[0], status: 'decrypt-only' }, next] }
    const old = await make({ v: 1 })
    const opened = await openEnvelope(old.envelope, { kind: 'passphrase', value: passphrase }, 'local-vault', both)
    await expect(sealEnvelope(opened.session, opened.value, both)).rejects.toMatchObject({ code: 'policy' })
    const moved = await createEnvelope(opened.value, { purpose: 'local-vault', passphrase, recovery: true, previous: opened.session, policy: both })
    expect(moved.envelope).toMatchObject({ suite: next.id, vaultId: old.envelope.vaultId, keyEpoch: 2 })
    expect((await openEnvelope(moved.envelope, { kind: 'passphrase', value: passphrase }, 'local-vault', both)).value).toEqual({ v: 1 })
    // The shipped policy does not know the new suite and must not guess.
    await expect(unlock(moved.envelope)).rejects.toMatchObject({ code: 'unsupported' })
    // Relabelling the suite is a downgrade attempt, not a way to open it.
    await expect(openEnvelope({ ...moved.envelope, suite: old.envelope.suite }, { kind: 'passphrase', value: passphrase }, 'local-vault', both)).rejects.toMatchObject({ code: 'wrong_secret' })
    const forbidden: CryptoPolicy = { ...fast, suites: [{ ...fast.suites[0], status: 'forbidden' }] }
    await expect(openEnvelope(old.envelope, { kind: 'passphrase', value: passphrase }, 'local-vault', forbidden)).rejects.toMatchObject({ code: 'policy' })
  })

  it('refuses to encrypt when the random source fails', async () => {
    const { session } = await make()
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(value => value)
    await expect(sealEnvelope(session, {}, fast)).rejects.toMatchObject({ code: 'rng_failure' })
    await expect(make()).rejects.toMatchObject({ code: 'rng_failure' })
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(() => { throw new Error('no entropy') })
    await expect(make()).rejects.toMatchObject({ code: 'rng_failure' })
  })

  it('survives random structural damage without an unexpected error', async () => {
    const { envelope } = await make()
    const text = JSON.stringify(envelope)
    let seed = 0x2f6e2b1
    const random = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % limit }
    let parsed = 0
    for (let index = 0; index < 3_000; index += 1) {
      const at = random(text.length)
      const mutated = random(2) ? text.slice(0, at) + String.fromCharCode(32 + random(95)) + text.slice(at + 1) : text.slice(0, at) + text.slice(at + 1 + random(40))
      let value: unknown
      try { value = JSON.parse(mutated) } catch { continue }
      parsed += 1
      try { parseEnvelope(value, 'local-vault') } catch (error) { expect(error).toMatchObject({ name: 'CryptoError' }) }
    }
    expect(parsed).toBeGreaterThan(500)
  })
})

describe('secrets and encodings', () => {
  it('rejects weak new passphrases', () => {
    for (const weak of ['', '2468', 'short77', '20261226', 'aaaaaaaaaaaa', 'abababababab', '123456789012', '210987654321', 'abcdefghijkl', 'password2026', 'Qwerty!!99']) expect(() => assertNewPassphrase(weak, 'unlock'), weak).toThrow('weak_secret')
    for (const good of ['correct horse', '河边的旧木门没有锁', '739201846275']) expect(() => assertNewPassphrase(good, 'unlock'), good).not.toThrow()
    expect(() => assertNewPassphrase('correct horse', 'backup')).toThrow('weak_secret')
  })
  it('rejects common words, keyboard runs and repetition, also disguised, padded or combined', () => {
    const weak = [
      'passwordpassword', 'password1password2', 'iloveyou iloveyou', 'tacitweave tacitweave', '1234567812345678', 'qwertyuiopasdfg',
      'P@$$w0rd!P4ssw0rd', 'password20261226', 'my.password.2026', 'letmein-welcome-admin', 'horse42 horse42 horse42', '1qaz2wsx3edc4rfv', '我爱你我爱你我爱你我爱你我爱你', 'pppppppassword!!!!!!',
    ]
    for (const text of weak) {
      expect(() => assertNewPassphrase(text, 'unlock'), text).toThrow('weak_secret')
      expect(() => assertNewPassphrase(text, 'backup'), text).toThrow('weak_secret')
    }
    for (const text of ['123412341234', 'qwertyuiop', '1234qwer', 'Passw0rd', 'p@ssword1', 'poiuytrewq', 'adm1n!2026', 'kettle kettle']) expect(() => assertNewPassphrase(text, 'unlock'), text).toThrow('weak_secret')
    // A pattern does not spoil a passphrase that is long enough without it.
    const good = ['password river kettle', 'correct horse battery', 'liberty of the old property', 'violet kettle violet kettle', '河边的旧木门没有锁河边的旧木门没有锁', 'x7#vQ2k!m9@Tz4$Lp']
    for (const text of good) expect(() => assertNewPassphrase(text, 'backup'), text).not.toThrow()
    for (const text of ['k7#vQ2x!', 'violet kettle 42', 'banana boat 9']) expect(() => assertNewPassphrase(text, 'unlock'), text).not.toThrow()
  })
  it('detects a mistyped recovery key', async () => {
    const { recoveryKey } = await make()
    expect(recoveryKey).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(await parseRecoveryKey(recoveryKey!)).toHaveLength(32)
    expect(await parseRecoveryKey(`${recoveryKey![0] === '7' ? '8' : '7'}${recoveryKey!.slice(1)}`)).toBeNull()
    expect(await parseRecoveryKey('U'.repeat(56))).toBeNull()
  })
  it('round-trips encodings and rejects non-canonical base64', () => {
    for (let length = 0; length < 70; length += 1) {
      const bytes = crypto.getRandomValues(new Uint8Array(length))
      expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes)
      expect(base32ToBytes(bytesToBase32(bytes))).toEqual(bytes)
    }
    for (const bad of ['QQ', 'QR==', 'QQ=', 'Q Q=', 'QQ==\n', '====', '-_-_', 7]) expect(() => base64ToBytes(bad), String(bad)).toThrow('corrupt')
  })
})

describe('formats written by v0.1.5', () => {
  it('can still be read', async () => {
    expect(await openLegacy(legacyVector.state.payload, legacyVector.state.secret, 'state')).toEqual(legacyVector.snapshot)
    expect(await openLegacy(legacyVector.backup.payload, legacyVector.backup.secret, 'backup')).toMatchObject(legacyVector.snapshot)
  })
  it('refuse a wrong secret, a swapped purpose and altered iteration counts', async () => {
    await expect(openLegacy(legacyVector.state.payload, '0000', 'state')).rejects.toMatchObject({ code: 'wrong_secret' })
    await expect(openLegacy(legacyVector.state.payload, '2468', 'backup')).rejects.toMatchObject({ code: 'unsupported' })
    for (const iterations of [10_000, 2_000_000_000]) await expect(openLegacy({ ...legacyVector.state.payload, iterations }, '2468', 'state')).rejects.toMatchObject({ code: 'policy' })
  })
})
