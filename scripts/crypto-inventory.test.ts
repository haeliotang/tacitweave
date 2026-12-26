// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { cryptoPolicy } from '../src/crypto/policy'
// @ts-expect-error plain JavaScript without type declarations
import { checkInventory, primitiveFiles, readPolicy } from './crypto-inventory.mjs'

const realInventory = JSON.parse(readFileSync('security/CRYPTO-INVENTORY.json', 'utf8'))
const policyText = readFileSync('src/crypto/policy.ts', 'utf8')

/** A small tree that agrees with its inventory; each test breaks one thing. */
const tree = (): Record<string, string> => ({
  'src/crypto/policy.ts': policyText,
  'src/crypto/provider.ts': "import { argon2idAsync } from '@noble/hashes/argon2.js'\nexport const digest = (data: BufferSource) => crypto.subtle.digest('SHA-256', data)",
  'src/app.ts': "// MD5 in a comment is fine\nimport { randomId } from './crypto'\nconst url = 'https://example.test' // crypto.subtle\nexport const seed = 0.5",
  'src/scene.ts': 'export const jitter = Math.random()',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n\npackages:\n\n  '@noble/hashes@2.5.1':\n    resolution: {}\n\n  react@19.3.0:\n    resolution: {}\n\nsnapshots:\n\n  '@noble/hashes@2.5.1': {}\n",
  'rust/Cargo.lock': '[[package]]\nname = "serde"\nversion = "1.0.230"\n\n[[package]]\nname = "sha2"\nversion = "0.10.9"\n',
})
const library = (name: string, version: string, lock: string) => ({ type: 'library', 'bom-ref': name, name, version, properties: [{ name: 'tacitweave:lockfile', value: lock }] })
const inventory = () => ({
  cbom: { components: [{ type: 'cryptographic-asset', 'bom-ref': 'alg/sha-256', name: 'SHA-256' }, library('@noble/hashes', '2.5.1', 'pnpm-lock.yaml'), library('sha2', '0.10.9', 'rust/Cargo.lock')] },
  tacitweave: { policy: structuredClone(realInventory.tacitweave.policy), usages: [{ id: 'vault', assets: ['alg/sha-256'], locations: ['src/crypto/provider.ts'] }] },
})
const withFile = (path: string, text: string) => checkInventory({ ...tree(), [path]: text }, inventory())

it('accepts a tree that agrees with its inventory', () => {
  expect(checkInventory(tree(), inventory())).toEqual([])
})

it('reads the same policy that the application uses', () => {
  expect(readPolicy(policyText)).toEqual(cryptoPolicy)
  expect(realInventory.tacitweave.policy).toEqual({ version: cryptoPolicy.version, defaultSuite: cryptoPolicy.defaultSuite, suites: cryptoPolicy.suites })
})

describe('primitives outside the allowed files', () => {
  it.each([
    ['src/x.ts', 'crypto.subtle.digest("SHA-256", data)'],
    ['src/x.tsx', 'const { subtle } = crypto; export const X = () => <b>{subtle}</b>'],
    ['src/x.ts', "crypto['subtle']"],
    ['src/x.ts', 'crypto.getRandomValues(new Uint8Array(8))'],
    ['src/x.ts', "import { createHash } from 'node:crypto'"],
    ['src/x.ts', "const c = await import('node:crypto')"],
    ['scripts/x.mjs', "const c = require('crypto')"],
    ['src/x.ts', "export { sha256 } from '@noble/hashes/sha2.js'"],
    ['src/x.ts', "import jose from 'jose'"],
    ['scripts/x.py', 'import hashlib'],
    ['scripts/x.py', 'from cryptography.hazmat import primitives'],
    ['apps/desktop/src-tauri/src/x.rs', 'use sha2::{Digest, Sha256};'],
    ['apps/desktop/src-tauri/src/x.rs', 'let tag = ring::hmac::sign(&key, data);'],
    ['scripts/x.sh', 'openssl enc -aes-256-cbc'],
  ])('%s: %s', (path, text) => {
    expect(withFile(path, text)).toContainEqual(expect.stringMatching(/calls a crypto primitive/))
  })
  it('lets tests use them', () => {
    expect(withFile('src/x.test.ts', "import { createHash } from 'node:crypto'\ncreateHash('sha256')")).toEqual([])
  })
  it('requires an inventory entry even for an allowed file', () => {
    for (const path of primitiveFiles.filter((name: string) => name.endsWith('.mjs'))) {
      expect(withFile(path, "import { createHash } from 'node:crypto'")).toEqual([`${path}: uses crypto but no inventory usage lists it`])
    }
  })
})

it.each([
  ['src/x.ts', "import { seal } from './crypto/provider'"],
  ['src/ui/x.tsx', "import type { Envelope } from '../crypto/envelope'"],
  ['src/x.ts', "const m = import('./crypto/legacy')"],
  ['src/x.ts', "export * from './crypto/policy.ts'"],
  ['scripts/x.ts', "import { hkdf } from '../src/crypto/provider'"],
  ['src/x.ts', "new Worker(new URL('./crypto/provider.ts', import.meta.url))"],
])('rejects imports of src/crypto internals: %s: %s', (path, text) => {
  expect(withFile(path, text)).toEqual([expect.stringMatching(/are public$/)])
})

it('accepts the two public crypto modules', () => {
  expect(withFile('src/x.ts', "import { openEnvelope } from './crypto/index'\nimport { sealFrame } from './crypto/bridge-auth'")).toEqual([])
})

describe('forbidden algorithms', () => {
  it.each([
    ['MD5', "createHash('md5')"], ['MD5', 'md5sum(data)'], ['SHA-1', "digest('SHA-1', data)"], ['SHA-1', "createHmac('sha1', key)"], ['SHA-1', 'hmacSha1(key)'],
    ['DES', "createCipheriv('des-ede3-cbc', key, iv)"], ['DES', 'new TripleDES(key)'], ['RC4', "createCipheriv('rc4', key, null)"], ['ECB', "createCipheriv('aes-256-ecb', key, null)"],
    ['RSA', "generateKeyPairSync('rsa', {})"], ['RSA', "importKey('spki', key, 'RSA-OAEP')"], ['RSA', "sign('RSASSA-PKCS1-v1_5', key)"],
    ['ECDSA/ECDH', "generateKey({ name: 'ECDSA' })"], ['ECDSA/ECDH', "deriveBits({ name: 'ECDH' })"], ['ECDSA/ECDH', "createECDH('secp256k1')"],
  ])('%s: %s', (name, text) => {
    // Tests are not exempt from this rule.
    expect(withFile('src/x.test.ts', text)).toContain(`src/x.test.ts:1: forbidden algorithm ${name}`)
  })
  it('covers Rust, shell and workflows', () => {
    expect(withFile('rust/x.rs', 'use sha1::Sha1; // note')).toContain('rust/x.rs:1: forbidden algorithm SHA-1')
    for (const command of ['shasum file', 'sha1sum file', 'md5 file', 'shasum -a 1 file']) {
      expect(withFile('.github/workflows/x.yml', `- run: ${command}`)).toEqual([expect.stringMatching(/forbidden checksum command/)])
    }
    expect(withFile('scripts/x.sh', 'shasum -a 256 file\nsha256sum -c SHA256SUMS.txt')).toEqual([])
  })
  it('does not confuse longer names', () => {
    expect(withFile('src/x.ts', "const a = ['SHA-512/256', 'sha-128', 'design', 'description', 'universal', 'recbox', 'des']")).toEqual([expect.stringMatching(/algorithm DES/)])
  })
})

it('rejects Math.random next to security code only', () => {
  for (const [path, text] of [
    ['src/session-token.ts', 'export const token = Math.random()'],
    ['src/x.ts', "import { randomId } from './crypto'\nexport const nonce = Math.random()"],
    ['scripts/release-signature.mjs', "import { sign } from 'node:crypto'\nMath.random()"],
  ]) expect(withFile(path, text)).toContainEqual(expect.stringMatching(/Math\.random in security-related code/))
})

it('compares the lock files with the inventory in both directions', () => {
  const lock = tree()['rust/Cargo.lock']
  expect(withFile('rust/Cargo.lock', `${lock}\n[[package]]\nname = "ring"\nversion = "0.17.14"\n`)).toEqual(['crypto dependency is not in the inventory: rust/Cargo.lock: ring@0.17.14'])
  expect(withFile('rust/Cargo.lock', lock.replace('0.10.9', '0.10.10'))).toEqual([
    'crypto dependency is not in the inventory: rust/Cargo.lock: sha2@0.10.10',
    'inventory lists a dependency that is not locked: rust/Cargo.lock: sha2@0.10.9',
  ])
  expect(withFile('pnpm-lock.yaml', tree()['pnpm-lock.yaml'].replaceAll('2.5.1', '2.6.0'))).toHaveLength(2)
  expect(withFile('pnpm-lock.yaml', tree()['pnpm-lock.yaml'].replace('  react@19.3.0:', '  crypto-js@4.2.0:'))).toEqual(['crypto dependency is not in the inventory: pnpm-lock.yaml: crypto-js@4.2.0'])
})

it('rejects a policy change that the inventory does not record', () => {
  for (const [from, to] of [["status: 'approved',\n", "status: 'decrypt-only',\n"], ['passes: 3', 'passes: 2'], ['version: 1', 'version: 2'], ["hash: 'SHA-256',\n", "hash: 'SHA-512',\n"]]) {
    expect(policyText).toContain(from)
    expect(withFile('src/crypto/policy.ts', policyText.replace(from, to))).toContainEqual(expect.stringMatching(/policy\.ts and the inventory disagree/))
  }
})

it('rejects usages that name missing files or unknown assets', () => {
  const stale = inventory()
  stale.tacitweave.usages.push({ id: 'old', assets: ['alg/gone'], locations: ['src/gone.ts'] })
  expect(checkInventory(tree(), stale)).toEqual(['inventory usage names a missing file: src/gone.ts', 'inventory usage old names an unknown asset: alg/gone'])
})
