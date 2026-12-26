// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cryptoPolicy, passphrasePolicy } from '../src/crypto/policy'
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
// Everything that the checker allows in provider.ts.
const providerAssets = ['alg/sha-256', 'alg/aes-256-gcm', 'alg/argon2id', 'alg/hkdf-sha-256', 'alg/hmac-sha-256']
const inventory = () => ({
  cbom: { components: [...providerAssets.map(name => ({ type: 'cryptographic-asset', 'bom-ref': name, name })), library('@noble/hashes', '2.5.1', 'pnpm-lock.yaml'), library('sha2', '0.10.9', 'rust/Cargo.lock')] },
  tacitweave: { policy: structuredClone(realInventory.tacitweave.policy), usages: [{ id: 'vault', assets: [...providerAssets], locations: ['src/crypto/provider.ts'] }] },
})
const withFile = (path: string, text: string) => checkInventory({ ...tree(), [path]: text }, inventory())

it('accepts a tree that agrees with its inventory', () => {
  expect(checkInventory(tree(), inventory())).toEqual([])
})

it('reads the same policy that the application uses', () => {
  expect(readPolicy(policyText)).toEqual({ ...cryptoPolicy, passphrasePolicy })
  expect(realInventory.tacitweave.policy).toEqual({ ...cryptoPolicy, passphrasePolicy })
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
    ['src/x.ts', "process.getBuiltinModule('node:crypto')"],
    ['src/x.cts', "import c = require('node:crypto')"],
    ['src/x.ts', "createRequire(import.meta.url)('node:crypto').createCipheriv('aes-256-cbc', k, iv)"],
    ['scripts/x.cjs', "module.require('crypto')"],
    ['src/x.ts', 'const name = `node:crypto`'],
    ['src/x.ts', "import c = require('aes-js')"],
    ['src/x.ts', "module.require('aes-js')"],
    ...['aes-js', 'des.js', 'sha.js', 'hash.js', 'blakejs', 'browserify-aes', 'browserify-sign', 'eccrypto', '@aws-crypto/sha256-js', 'js-sha3', 'jssha', 'spark-md5', 'ripemd160', 'public-encrypt', 'randombytes', 'create-ecdh', '@scure/bip32', 'mlkem', 'node-forge'].map(name => ['src/x.ts', `import x from '${name}'`]),
    ['scripts/x.py', 'import hashlib'],
    ['scripts/x.py', 'import os, hashlib as h'],
    ['scripts/x.py', 'import os; import hmac'],
    ['scripts/x.py', "h = importlib.import_module('hashlib')"],
    ['apps/desktop/src-tauri/src/x.rs', 'use des::{Des, TdesEde3};'],
    ['apps/desktop/src-tauri/src/x.rs', 'use {std::fs, blowfish::Blowfish};'],
    ['apps/desktop/src-tauri/src/x.rs', 'let key = k256::SecretKey::random(&mut rng);'],
    ['apps/desktop/src-tauri/src/x.rs', 'extern crate elliptic_curve;'],
    ['.github/workflows/x.yml', '- run: openssl s_client -connect example.test:443'],
    ['scripts/x.py', 'from cryptography.hazmat import primitives'],
    ['apps/desktop/src-tauri/src/x.rs', 'use sha2::{Digest, Sha256};'],
    ['apps/desktop/src-tauri/src/x.rs', 'let tag = ring::hmac::sign(&key, data);'],
    ['scripts/x.sh', 'openssl enc -aes-256-cbc'],
  ])('%s: %s', (path, text) => {
    expect(withFile(path, text)).toContainEqual(expect.stringMatching(/calls a crypto primitive/))
  })
  it('does not report ordinary modules and paths', () => {
    expect(withFile('src/x.ts', "import { describe } from 'vitest'\nimport design from '@schema/universal-design'\nimport { signal } from 'signals'")).toEqual([])
    expect(withFile('rust/x.rs', 'use std::hash::Hash;\nuse std::{\n  hash::{DefaultHasher, Hasher},\n};\nuse std::collections::hash_map::Entry;\nlet x = serde_json::json!(1);')).toEqual([])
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

describe('algorithms allowed for a file and the inventory usages there', () => {
  // Only the inventory is under test, so the listed files can be empty.
  const problems = (change: (usage: { id: string; assets: string[] }) => void) => {
    const changed = structuredClone(realInventory)
    changed.tacitweave.usages.forEach(change)
    const files = Object.fromEntries(changed.tacitweave.usages.flatMap((usage: { locations: string[] }) => usage.locations).map((path: string) => [path, '']))
    return checkInventory({ ...files, 'src/crypto/policy.ts': policyText }, changed).filter((problem: string) => !/not locked/.test(problem))
  }
  it('accepts the real inventory', () => {
    expect(problems(() => {})).toEqual([])
  })
  it.each([
    ['scripts/release-signature.mjs', 'aes-256-cbc', 'alg/aes-256-cbc'],
    ['scripts/release-signature.mjs', 'aes-256-cbc', 'alg/pbkdf2-hmac-sha-256-2048'],
    ['src/crypto/legacy.ts', 'PBKDF2', 'alg/pbkdf2-hmac-sha-256'],
    ['scripts/make-updater-manifest.mjs', 'blake2b512', 'alg/blake2b-512'],
    ['rust/crates/tacitweave-ops/src/capture.rs', 'sha2', 'alg/sha-256'],
  ])('%s: %s needs %s', (path, name, asset) => {
    expect(problems(usage => { usage.assets = usage.assets.filter(value => value !== asset) })).toContain(`${path}: may use ${name}, but no inventory usage there lists ${asset}`)
  })
  it('does not accept a component that only a usage elsewhere lists', () => {
    expect(problems(usage => { if (usage.id === 'updater-signature') usage.assets = ['alg/blake2b-512'] }))
      .toEqual(['scripts/make-updater-manifest.mjs: may use Ed25519, but no inventory usage there lists alg/ed25519'])
  })
  it('lists the encryption of the release keys in both usages and in the policy', () => {
    for (const id of ['release-signature', 'release-recovery-root']) {
      expect(realInventory.tacitweave.usages.find((usage: { id: string }) => usage.id === id).assets, id).toEqual(expect.arrayContaining(['alg/aes-256-cbc', 'alg/pbkdf2-hmac-sha-256-2048']))
    }
    expect(readFileSync('security/CRYPTO-POLICY.md', 'utf8')).toMatch(/PEM.*PBKDF2-HMAC-SHA256 2048 次 \+ AES-256-CBC/)
  })
  it('records the encryption that Node.js really uses for a PEM file', () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'synthetic test passphrase' }) as string
    const der = Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64').toString('hex')
    // INTEGER 2048; then the object ids of hmacWithSHA256 and aes-256-cbc.
    for (const part of ['02020800', '06082a864886f70d0209', '060960864801650304012a']) expect(der).toContain(part)
  })
})

it('marks the parts of the old schema document that end with v0.1.5', () => {
  const text = readFileSync('docs/research/data-schema-v2.md', 'utf8')
  const outdated = text.split(/^## /m).filter(section => /PBKDF2|PIN/.test(section))
  expect(outdated.map(section => section.split('\n')[0])).toEqual(['SQLite', '导出与删除'])
  for (const section of [text.split(/^## /m)[0], ...outdated]) expect(section).toMatch(/^> \*\*\d{4}-\d\d-\d\d 注.*只适用于 v0\.1\.5 及更早版本/m)
  for (const [, link] of text.matchAll(/\]\(([^)]+)\)/g)) expect(existsSync(join('docs/research', link)), link).toBe(true)
})

describe('allowed names in the files that may call primitives', () => {
  it.each([
    ['src/crypto/provider.ts', "import { createHash } from 'node:crypto'", 'node:crypto'],
    ['src/crypto/provider.ts', "import { p384 } from '@noble/curves/nist.js'", '@noble/curves/nist.js'],
    ['src/crypto/provider.ts', "crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, data)", 'AES-CBC'],
    ['src/crypto/provider.ts', "crypto.subtle.digest('SHA-384', data)", 'SHA-384'],
    ...['des-cfb', 'rc2-cbc', 'bf-cbc', 'aes-256-cbc'].map(name => ['scripts/envelope-reference.mjs', `import { createCipheriv } from 'node:crypto'\ncreateCipheriv('${name}', key, iv)`, name]),
    ...['md4', 'ripemd160'].map(name => ['src/evidence-manifest.ts', `import * as c from 'node:crypto'\nc.createHash('${name}')`, name]),
    ['scripts/release-signature.mjs', "import { generateKeyPairSync } from 'node:crypto'\ngenerateKeyPairSync('ec', { namedCurve: 'secp384r1' })", 'secp384r1'],
    ['scripts/release-signature.mjs', "const options = { cipher: 'aes-256-ctr' }", 'aes-256-ctr'],
    ['rust/crates/tacitweave-ops/src/capture.rs', 'use blowfish::Blowfish;', 'blowfish'],
  ])('%s: %s', (path, text, name) => {
    expect(withFile(path, text)).toContainEqual(expect.stringContaining(`${name} is not in the allow list of this file`))
  })
  it('lets a file import internals of src/crypto only when they are listed for it', () => {
    expect(withFile('scripts/crypto-benchmark.ts', "import { argon2id } from '../src/crypto/provider'\nargon2id('any text', salt, cost)")).toEqual([])
    expect(withFile('scripts/crypto-benchmark.ts', "import { openLegacy } from '../src/crypto/legacy'")).toEqual([expect.stringMatching(/are public$/)])
  })
  it('accepts a static import only, so that calls can be traced to the module', () => {
    expect(withFile('src/evidence-manifest.ts', "const c = process.getBuiltinModule('node:crypto')")).toContainEqual(expect.stringMatching(/needs a static import/))
  })
})

describe('forbidden algorithms', () => {
  it.each([
    ['MD5', "createHash('md5')"], ['MD5', 'md5sum(data)'], ['SHA-1', "digest('SHA-1', data)"], ['SHA-1', "createHmac('sha1', key)"], ['SHA-1', 'hmacSha1(key)'],
    ['DES', "createCipheriv('des-ede3-cbc', key, iv)"], ['DES', 'new TripleDES(key)'], ['RC4', "createCipheriv('rc4', key, null)"], ['ECB', "createCipheriv('aes-256-ecb', key, null)"],
    ['RSA', "generateKeyPairSync('rsa', {})"], ['RSA', "importKey('spki', key, 'RSA-OAEP')"], ['RSA', "sign('RSASSA-PKCS1-v1_5', key)"],
    ['DES', "createCipheriv('des-cfb', key, iv)"], ['ECDSA/ECDH', "generateKeyPairSync('ec', options)"], ['ECDSA/ECDH', "f({ namedCurve: 'secp384r1' })"], ['ECDSA/ECDH', "f({ namedCurve: 'P-521' })"], ['ECDSA/ECDH', "f('brainpoolP256r1')"],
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
  it.each([
    'openssl sha1 file', 'openssl md5 file', 'Get-FileHash file -Algorithm SHA1', 'Get-FileHash file -Algorithm MD5', 'signtool sign /sha1 $thumbprint /fd SHA1 file', 'shasum -a 256 f; sha1 f', 'cat f | md5sum',
  ])('rejects the command: %s', command => {
    for (const path of ['.github/workflows/x.yml', 'scripts/x.sh']) expect(withFile(path, command)).toContainEqual(expect.stringMatching(/:1: forbidden (?:checksum command|algorithm (?:SHA-1|MD5))/))
  })
  it.each([
    ['DES', 'rust/x.rs', 'use des::{Des, TdesEde3};'],
    ['ECDSA/ECDH', 'rust/x.rs', 'use p384::SecretKey;'],
  ])('%s: %s: %s', (name, path, text) => {
    expect(withFile(path, text)).toContain(`${path}:1: forbidden algorithm ${name}`)
  })
  it.each(['signtool sign /fd RIPEMD160 f', 'signtool sign /td $digest f', 'Get-FileHash f -Algorithm $name', 'certutil -hashfile f', 'SHASUM f'])('needs a named SHA-2 hash: %s', command => {
    expect(withFile('.github/workflows/x.yml', `- run: ${command}`)).toEqual([expect.stringMatching(/forbidden checksum command/)])
  })
  it('accepts SHA-2 commands and the signtool thumbprint option', () => {
    expect(withFile('.github/workflows/x.yml', 'signtool sign /sha1 $thumbprint /fd SHA256 /td sha256 f\nGet-FileHash f -Algorithm SHA256\ncertutil -hashfile f SHA256\napt-get install libssl-dev\nopenssl version')).toEqual([])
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
  for (const name of ['aes-js', 'des.js', 'sha.js', 'hash.js', 'blakejs', 'browserify-aes', 'eccrypto', "'@aws-crypto/sha256-js"]) {
    expect(withFile('pnpm-lock.yaml', tree()['pnpm-lock.yaml'].replace('  react@19.3.0:', `  ${name}@1.0.0${name.startsWith("'") ? "'" : ''}:`)), name).toEqual([expect.stringMatching(/not in the inventory/)])
  }
  for (const name of ['des', 'cbc', 'blowfish', 'rc2', 'rc4', 'k256', 'p521', 'ecdsa', 'elliptic-curve', 'aws-lc-rs', 'boring-sys', 'ml-kem', 'rustls-webpki']) {
    expect(withFile('rust/Cargo.lock', `${lock}\n[[package]]\nname = "${name}"\nversion = "1.0.0"\n`), name).toEqual([`crypto dependency is not in the inventory: rust/Cargo.lock: ${name}@1.0.0`])
  }
  // A dependency fetched from a URL has a colon in its version.
  expect(withFile('pnpm-lock.yaml', tree()['pnpm-lock.yaml'].replace('  react@19.3.0:', '  aes-js@https://example.test/aes-js.tgz:'))).toHaveLength(1)
})

it('rejects a policy change that the inventory does not record', () => {
  for (const [from, to] of [["status: 'approved',\n", "status: 'decrypt-only',\n"], ['passes: 3', 'passes: 2'], ['version: 1', 'version: 2'], ["hash: 'SHA-256',\n", "hash: 'SHA-512',\n"],
    ['maxPlaintextBytes: 32 ', 'maxPlaintextBytes: 64 '], ['unlockMinLength: 8', 'unlockMinLength: 1'], ['backupMinLength: 15', 'backupMinLength: 1'], ['digitsOnlyMinLength: 12', 'digitsOnlyMinLength: 1']]) {
    expect(policyText).toContain(from)
    expect(withFile('src/crypto/policy.ts', policyText.replace(from, to))).toContainEqual(expect.stringMatching(/policy\.ts and the inventory disagree/))
  }
})

it('rejects usages that name missing files or unknown assets', () => {
  const stale = inventory()
  stale.tacitweave.usages.push({ id: 'old', assets: ['alg/gone'], locations: ['src/gone.ts'] })
  expect(checkInventory(tree(), stale)).toEqual(['inventory usage names a missing file: src/gone.ts', 'inventory usage old names an unknown asset: alg/gone'])
})
