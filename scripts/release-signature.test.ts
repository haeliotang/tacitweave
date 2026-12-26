// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
// All keys here are generated for one test run and thrown away.
import { execFileSync, spawnSync } from 'node:child_process'
import { createPrivateKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
// @ts-expect-error plain JavaScript without type declarations
import { authorizeKeys, createManifest, generateKeys, manifestBytes, manifestName, readTrust, signManifest, signaturesName, verifyRelease } from './release-signature.mjs'

const script = resolve('scripts/release-signature.mjs')
const emptyTrust = JSON.parse(readFileSync('security/release-trust.json', 'utf8'))
const commit = 'c'.repeat(40)
const version = '0.2.0'
const clone = <T>(value: T): T => structuredClone(value)
const base = mkdtempSync(join(tmpdir(), 'tacitweave-release-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const root = generateKeyPairSync('slh-dsa-sha2-128s').privateKey
const algorithms = ['Ed25519', 'ML-DSA-65']
interface Epoch { epoch: number; private: KeyObject[]; keys: Array<{ algorithm: string; publicKey: string }> }
const newEpoch = (epoch: number): Epoch => {
  const { directory, keys } = generateKeys(join(base, `keys-${epoch}`), { epoch })
  return { epoch, keys, private: algorithms.map(name => createPrivateKey(readFileSync(join(directory, `epoch-${epoch}-${name.toLowerCase()}.private.pem`)))) }
}
const one = newEpoch(1)
const two = newEpoch(2)

// Trust history: introduce 1, introduce 2, retire 1, revoke 1. SLH-DSA signing is slow, so it is built once.
const history: any[] = [emptyTrust]
beforeAll(() => {
  history.push(authorizeKeys(history[0], root, { action: 'introduce', epoch: 1, keys: one.keys }))
  history.push(authorizeKeys(history[1], root, { action: 'introduce', epoch: 2, keys: two.keys }))
  history.push(authorizeKeys(history[2], root, { action: 'retire', epoch: 1 }))
  history.push(authorizeKeys(history[3], root, { action: 'revoke', epoch: 1 }))
}, 120_000)

let directory: string
const read = (name: string) => JSON.parse(readFileSync(join(directory, name), 'utf8'))
const write = (name: string, value: unknown) => writeFileSync(join(directory, name), JSON.stringify(value))
/** Signs whatever is in the directory, as a maintainer who saw the given trust state would. */
const signRelease = (sequence = 1, signer = one) => {
  const manifest = createManifest(directory, { publisher: emptyTrust.publisher, version, commit, trustSequence: sequence })
  write(manifestName, manifest)
  write(signaturesName, signManifest(manifest, history[sequence], signer.epoch, signer.private))
}
const verifyWith = (sequence = 1, options = {}) => verifyRelease(directory, history[sequence], { version, commit, ...options })

beforeEach(() => {
  directory = mkdtempSync(join(base, 'release-'))
  writeFileSync(join(directory, 'app.deb'), 'synthetic package')
  writeFileSync(join(directory, 'SHA256SUMS.txt'), 'synthetic sums')
})

describe('release verification', () => {
  it('accepts a release signed by both algorithms', () => {
    signRelease()
    expect(verifyWith()).toMatchObject({ epoch: 1, status: 'active', manifest: { version, commit } })
  })

  it('fails closed while the committed trust file has no key', () => {
    expect(emptyTrust.recoveryRoot).toBeNull()
    expect(() => verifyRelease(directory, emptyTrust, { version })).toThrow(/no trusted release key/)
    signRelease()
    const result = spawnSync(process.execPath, [script, 'verify', directory, '--version', version, '--trust', resolve('security/release-trust.json')], { encoding: 'utf8' })
    expect(result.status).toBe(3)
    expect(result.stderr).toMatch(/^UNSIGNED: no trusted release key/)
    expect(result.stdout).toBe('')
  }, 30_000)

  it('reports stripped files as unsigned, not as verified', () => {
    signRelease()
    rmSync(join(directory, signaturesName))
    expect(() => verifyWith()).toThrow(expect.objectContaining({ code: 'unsigned' }))
  })

  it.each([
    ['the ML-DSA-65 signature is missing', (s: any) => { s.signatures.pop() }],
    ['the Ed25519 signature is missing', (s: any) => { s.signatures.shift() }],
    ['one signature is given twice', (s: any) => { s.signatures[1] = s.signatures[0] }],
    ['there is an extra signature', (s: any) => { s.signatures.push(s.signatures[0]) }],
    ['the order is changed', (s: any) => { s.signatures.reverse() }],
    ['the algorithm names are swapped', (s: any) => { [s.signatures[0].value, s.signatures[1].value] = [s.signatures[1].value, s.signatures[0].value] }],
    ['an algorithm is unknown', (s: any) => { s.signatures[1].algorithm = 'Unknown-1' }],
    ['a signature is truncated', (s: any) => { s.signatures[1].value = Buffer.from(s.signatures[1].value, 'base64').subarray(0, 3000).toString('base64') }],
    ['the Ed25519 signature is altered', (s: any) => { const b = Buffer.from(s.signatures[0].value, 'base64'); b[5] ^= 1; s.signatures[0].value = b.toString('base64') }],
    ['the ML-DSA-65 signature is altered', (s: any) => { const b = Buffer.from(s.signatures[1].value, 'base64'); b[5] ^= 1; s.signatures[1].value = b.toString('base64') }],
    ['a signature is empty', (s: any) => { s.signatures[0].value = '' }],
    ['the epoch is unknown', (s: any) => { s.epoch = 9 }],
    ['unsigned data is added', (s: any) => { s.note = 'verified' }],
  ])('rejects when %s', (_, change) => {
    signRelease()
    const signatures = read(signaturesName)
    change(signatures)
    write(signaturesName, signatures)
    expect(() => verifyWith()).toThrow(expect.objectContaining({ code: 'invalid' }))
  })

  it('rejects signatures from two epochs, or under the wrong one', () => {
    signRelease(2, one)
    const first = read(signaturesName)
    rmSync(join(directory, signaturesName))
    rmSync(join(directory, manifestName))
    signRelease(2, two)
    const second = read(signaturesName)
    expect(verifyWith(2)).toMatchObject({ epoch: 2 })
    write(signaturesName, { ...second, signatures: [first.signatures[0], second.signatures[1]] })
    expect(() => verifyWith(2)).toThrow(/Ed25519 signature is not valid/)
    write(signaturesName, { ...second, signatures: [second.signatures[0], first.signatures[1]] })
    expect(() => verifyWith(2)).toThrow(/ML-DSA-65 signature is not valid/)
    write(signaturesName, { ...second, epoch: 1 })
    expect(() => verifyWith(2)).toThrow(/signature is not valid/)
  })

  it.each([
    ['version', (m: any) => { m.version = '9.9.9' }],
    ['commit', (m: any) => { m.commit = 'd'.repeat(40) }],
    ['publisher', (m: any) => { m.publisher = 'someone/else' }],
    ['trust sequence', (m: any) => { m.trustSequence = 2 }],
    ['file hash', (m: any) => { m.files[1].sha256 = 'a'.repeat(64) }],
    ['file list', (m: any) => { m.files.pop() }],
    ['added field', (m: any) => { m.note = 'x' }],
    ['format version', (m: any) => { m.formatVersion = 2 }],
  ])('rejects a changed manifest: %s', (_, change) => {
    signRelease()
    const manifest = read(manifestName)
    change(manifest)
    write(manifestName, manifest)
    expect(() => verifyRelease(directory, history[2], { version: manifest.version })).toThrow(expect.objectContaining({ code: 'invalid' }))
  })

  it('rejects an older signed release offered as another version or commit', () => {
    signRelease()
    expect(() => verifyWith(1, { version: '0.3.0' })).toThrow(/expected 0.3.0/)
    expect(() => verifyWith(1, { commit: 'd'.repeat(40) })).toThrow(/expected d/)
  })

  it('checks every file: altered, missing, extra, linked and unsafe names', () => {
    signRelease()
    const file = join(directory, 'app.deb')
    writeFileSync(file, 'synthetic packagE')
    expect(() => verifyWith()).toThrow(/does not match/)
    rmSync(file)
    expect(() => verifyWith()).toThrow(/missing: app.deb/)
    writeFileSync(join(base, 'outside'), 'synthetic package')
    symlinkSync(join(base, 'outside'), file)
    expect(() => verifyWith()).toThrow(/symbolic links/)
    rmSync(file)
    writeFileSync(file, 'synthetic package')
    mkdirSync(join(directory, 'extra'))
    expect(() => verifyWith()).toThrow(/not in the manifest: extra/)
    rmSync(join(directory, 'extra'), { recursive: true })
    expect(verifyWith().epoch).toBe(1)
    writeFileSync(join(directory, '-rf'), '')
    expect(() => createManifest(directory, { publisher: 'p', version, commit, trustSequence: 1 })).toThrow(/unsafe file name/)
  })

  it.each(['../app.deb', '/etc/passwd', 'a/b', 'a\\b', '.hidden', 'a\nb', 'name.', manifestName])('rejects the listed name %j even if it is signed', name => {
    const manifest = { ...createManifest(directory, { publisher: emptyTrust.publisher, version, commit, trustSequence: 1 }), files: [{ name, bytes: 1, sha256: 'a'.repeat(64) }] }
    expect(() => signManifest(manifest, history[1], 1, one.private)).toThrow(/unsafe file name/)
    write(manifestName, manifest)
    write(signaturesName, { format: 'tacitweave-release-signatures', formatVersion: 1, epoch: 1, signatures: [] })
    expect(() => verifyWith()).toThrow(/unsafe file name/)
  })
})

describe('key epochs', () => {
  it('recovers from a compromised epoch: revoked wins, the new epoch works', () => {
    signRelease(1, one)
    expect(() => verifyWith(3)).toThrow(/is retired/)
    expect(verifyWith(3, { allowRetired: true }).status).toBe('retired')
    expect(() => verifyWith(4, { allowRetired: true })).toThrow(/is revoked/)
    expect(() => signRelease(4, one)).toThrow(/not active/)
    rmSync(join(directory, manifestName))
    rmSync(join(directory, signaturesName))
    signRelease(4, two)
    expect(verifyWith(4).epoch).toBe(2)
  })

  it('rejects a signature that claims a time when its epoch was not active', () => {
    const manifest = createManifest(directory, { publisher: emptyTrust.publisher, version, commit, trustSequence: 3 })
    write(manifestName, manifest)
    write(signaturesName, { ...signManifest({ ...manifest, trustSequence: 2 }, history[2], 1, one.private) })
    expect(() => verifyWith(3, { allowRetired: true })).toThrow(/was not active/)
  })

  it('detects a trust file that was rolled back', () => {
    signRelease(2, one)
    expect(() => verifyWith(1)).toThrow(/older than the one used for signing/)
    expect(() => verifyWith(2, { minSequence: 4 })).toThrow(/older than required/)
  })

  it('rejects replayed, dropped, reordered, altered and misdirected statements', () => {
    const cases: Array<[RegExp, (trust: any) => void]> = [
      [/replayed/, trust => { trust.statements.push(clone(trust.statements[0])) }],
      [/replayed/, trust => { trust.statements.splice(1, 1) }],
      [/replayed/, trust => { trust.statements.reverse() }],
      [/not valid/, trust => { trust.statements[3].action = 'retire' }],
      [/not valid/, trust => { trust.statements[1].keys[0] = one.keys[0] }],
      [/must be signed with/, trust => { trust.statements[0].signature.algorithm = 'Ed25519' }],
      [/replayed/, trust => { trust.publisher = 'someone/else' }],
      [/no recovery root/, trust => { trust.recoveryRoot = null }],
      [/algorithm not allowed/, trust => { trust.recoveryRoot = one.keys[0] }],
    ]
    for (const [message, change] of cases) {
      const trust = clone(history[4])
      change(trust)
      expect(() => readTrust(trust)).toThrow(message)
    }
    // Dropping the newest statement leaves a valid older file; only a minimum sequence can detect that.
    expect(readTrust({ ...history[4], statements: history[4].statements.slice(0, 3) }).sequence).toBe(3)
  })

  it('refuses statements that break the epoch rules, even from the recovery root', () => {
    const other = newEpoch(3)
    expect(() => authorizeKeys(history[4], root, { action: 'retire', epoch: 1 })).toThrow(/cannot be changed/)
    expect(() => authorizeKeys(history[1], root, { action: 'introduce', epoch: 1, keys: other.keys })).toThrow(/must increase/)
    expect(() => authorizeKeys(history[1], root, { action: 'introduce', epoch: 3, keys: one.keys })).toThrow(/used before/)
    expect(() => authorizeKeys(history[1], root, { action: 'introduce', epoch: 3, keys: [other.keys[0]] })).toThrow(/needs exactly/)
    expect(() => authorizeKeys(history[1], generateKeyPairSync('slh-dsa-sha2-128s').privateKey, { action: 'revoke', epoch: 1 })).toThrow(/not the pinned/)
    expect(() => authorizeKeys(emptyTrust, one.private[0], { action: 'introduce', epoch: 1, keys: one.keys })).toThrow(/must be SLH-DSA/)
  }, 120_000)
})

describe('command line', () => {
  const run = (args: string[], input = '') => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', input })

  it('refuses to put private keys in a repository, also through a link', () => {
    const link = join(base, 'link')
    symlinkSync(resolve('scripts'), link)
    for (const out of ['scripts/no-keys-here', join(link, 'no-keys-here')]) {
      const result = run(['keygen', '--epoch', '1', '--out', out])
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/inside a Git repository/)
    }
    expect(existsSync('scripts/no-keys-here')).toBe(false)
  }, 30_000)

  it('runs the whole flow with encrypted keys', () => {
    const passphrase = 'synthetic test passphrase'
    const keys = join(base, 'cli-keys')
    const trust = join(base, 'cli-trust.json')
    writeFileSync(trust, JSON.stringify(emptyTrust))
    const ok = (args: string[]) => { const result = run([...args, '--trust', trust], passphrase); expect(result.stderr).toBe(''); expect(result.stdout).not.toContain(passphrase); return result.stdout }
    ok(['keygen', '--recovery-root', '--out', keys, '--passphrase-stdin'])
    ok(['keygen', '--epoch', '1', '--out', keys, '--passphrase-stdin'])
    for (const name of readdirSync(keys).filter(file => file.includes('private'))) {
      expect(readFileSync(join(keys, name), 'utf8')).toContain('ENCRYPTED PRIVATE KEY')
      if (process.platform !== 'win32') expect(statSync(join(keys, name)).mode & 0o777).toBe(0o600)
    }
    expect(run(['keygen', '--epoch', '1', '--out', keys]).status).toBe(1)
    ok(['authorize-keys', '--root-key', join(keys, 'recovery-root.private.pem'), '--action', 'introduce', '--epoch', '1', '--public', join(keys, 'epoch-1.public.json'), '--passphrase-stdin'])
    expect(ok(['status'])).toMatch(/epoch 1: active/)
    ok(['manifest', directory, '--version', version, '--commit', commit])
    expect(run(['sign', directory, '--keys', keys, '--epoch', '1', '--trust', trust, '--passphrase-stdin'], 'wrong synthetic passphrase').stderr).toMatch(/wrong or missing passphrase/)
    ok(['sign', directory, '--keys', keys, '--epoch', '1', '--passphrase-stdin'])
    expect(ok(['verify', directory, '--version', version, '--commit', commit])).toMatch(/^VERIFIED: /)
  }, 120_000)
})

const openssl = ['/opt/homebrew/bin/openssl', '/usr/local/bin/openssl', 'openssl'].find(path => {
  const result = spawnSync(path, ['list', '-signature-algorithms'], { encoding: 'utf8' })
  return /ML-DSA-65/.test(result.stdout ?? '') && /SLH-DSA-SHA2-128s/.test(result.stdout ?? '')
})

describe.skipIf(!openssl)('cross-check with the OpenSSL command line (skipped without OpenSSL 3.5 or later)', () => {
  it('OpenSSL verifies our signatures and we verify its signatures', () => {
    signRelease()
    const manifest = read(manifestName)
    const message = join(base, 'message')
    const signature = join(base, 'signature')
    const pem = join(base, 'public.pem')
    const opensslVerifies = (bytes: Buffer, value: string, key: { publicKey: string }) => {
      writeFileSync(message, bytes)
      writeFileSync(signature, Buffer.from(value, 'base64'))
      writeFileSync(pem, `-----BEGIN PUBLIC KEY-----\n${key.publicKey.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----\n`)
      return spawnSync(openssl!, ['pkeyutl', '-verify', '-rawin', '-pubin', '-inkey', pem, '-in', message, '-sigfile', signature]).status === 0
    }
    read(signaturesName).signatures.forEach((entry: { algorithm: string; value: string }, index: number) => {
      const bytes = manifestBytes(manifest, 1, entry.algorithm)
      expect(opensslVerifies(bytes, entry.value, one.keys[index])).toBe(true)
      expect(opensslVerifies(Buffer.concat([bytes, Buffer.from(' ')]), entry.value, one.keys[index])).toBe(false)
      const theirs = execFileSync(openssl!, ['pkeyutl', '-sign', '-rawin', '-inkey', join(base, 'keys-1', `epoch-1-${entry.algorithm.toLowerCase()}.private.pem`), '-in', message])
      expect(verify(null, readFileSync(message), one.private[index].export({ type: 'pkcs8', format: 'pem' }), theirs)).toBe(true)
    })
    // The documented statement encoding, rebuilt here rather than imported.
    const statement = history[1].statements[0]
    const bytes = Buffer.from(JSON.stringify(['tacitweave-release', 1, 'key-statement', emptyTrust.publisher, 1, statement.previous, 'introduce', 1, statement.issuedAt, statement.keys.map((key: any) => [key.algorithm, key.publicKey])]))
    expect(opensslVerifies(bytes, statement.signature.value, history[1].recoveryRoot)).toBe(true)
  })
})
