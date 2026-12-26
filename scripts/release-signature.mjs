#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Release manifests and their hybrid signatures. Node.js built-ins only; needs
 * Node 24.8 or later (ML-DSA, SLH-DSA). See docs/release-signing.md.
 *
 * Exit codes: 0 verified/done, 1 invalid, 2 usage, 3 unsigned (nothing to trust).
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const manifestName = 'RELEASE-MANIFEST.json'
export const signaturesName = 'RELEASE-SIGNATURES.json'
const defaultTrust = fileURLToPath(new URL('../security/release-trust.json', import.meta.url))

/** Policy: both algorithms, always from one epoch. Files can name an algorithm but never relax this. */
export const requiredAlgorithms = ['Ed25519', 'ML-DSA-65']
const rootAlgorithm = 'SLH-DSA-SHA2-128s'
const keyTypes = { Ed25519: 'ed25519', 'ML-DSA-65': 'ml-dsa-65', [rootAlgorithm]: 'slh-dsa-sha2-128s' }

export class ReleaseError extends Error {
  constructor(message, code = 'invalid') { super(message); this.code = code }
}
const fail = (message, code) => { throw new ReleaseError(message, code) }
const check = (condition, message) => { if (!condition) fail(message) }

/** Unambiguous, domain-separated bytes. Every signature covers one of these arrays. */
const canonical = (label, ...parts) => Buffer.from(JSON.stringify(['tacitweave-release', 1, label, ...parts]))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const isCounter = value => Number.isSafeInteger(value) && value >= 1

function exactKeys(value, keys, what) {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === [...keys].sort().join(), `${what}: unexpected structure`)
}

const formatJson = value => `${JSON.stringify(value, null, 2)}\n`

/** Only the layout this tool writes: with duplicate keys a reader could see other values than the verified ones. */
function readJson(path) {
  let text, value
  try {
    text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
    value = JSON.parse(text)
  } catch (error) { fail(`cannot read ${path}: ${error.message}`) }
  check(text === formatJson(value), `${path} is not in the layout this tool writes (duplicate keys, or edited by hand)`)
  return value
}

function decode(text, what) {
  const bytes = Buffer.from(typeof text === 'string' ? text : '', 'base64')
  check(bytes.length > 0 && bytes.toString('base64') === text, `${what}: invalid base64`)
  return bytes
}

function publicKey(entry, allowed) {
  exactKeys(entry, ['algorithm', 'publicKey'], 'public key')
  check(allowed.includes(entry.algorithm), `algorithm not allowed here: ${entry.algorithm}`)
  let key
  try { key = createPublicKey({ key: decode(entry.publicKey, 'public key'), format: 'der', type: 'spki' }) } catch { fail(`unreadable ${entry.algorithm} public key`) }
  check(key.asymmetricKeyType === keyTypes[entry.algorithm], `public key is not ${entry.algorithm}`)
  return key
}

const exportPublic = (algorithm, key) => ({ algorithm, publicKey: createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64') })

function signatureIsValid(message, key, signature) {
  try { return verify(null, message, key, signature) } catch { return false }
}

// --- trust file ---------------------------------------------------------------

const statementBytes = (publisher, statement) => canonical('key-statement', publisher, statement.sequence, statement.previous,
  statement.action, statement.epoch, statement.issuedAt, statement.keys.map(key => [key.algorithm, key.publicKey]))
const chainStart = trust => sha256(canonical('recovery-root', trust.publisher, trust.recoveryRoot.algorithm, trust.recoveryRoot.publicKey))

/**
 * Replays the signed statements and returns the state of every key epoch.
 * Sequence numbers and the hash chain reject replayed, dropped or reordered
 * statements; an epoch number is never reused and nothing follows revocation.
 */
export function readTrust(trust) {
  exactKeys(trust, ['format', 'formatVersion', 'publisher', 'recoveryRoot', 'statements'], 'trust file')
  check(trust.format === 'tacitweave-release-trust' && trust.formatVersion === 1, 'unsupported trust file')
  check(typeof trust.publisher === 'string' && trust.publisher && Array.isArray(trust.statements), 'trust file: unexpected structure')
  const epochs = new Map()
  if (trust.recoveryRoot === null) {
    check(trust.statements.length === 0, 'trust file has key statements but no recovery root')
    return { publisher: trust.publisher, sequence: 0, epochs, head: null }
  }
  const root = publicKey(trust.recoveryRoot, [rootAlgorithm])
  let head = chainStart(trust)
  const seenKeys = new Set([trust.recoveryRoot.publicKey])
  trust.statements.forEach((statement, index) => {
    const where = `key statement ${index + 1}`
    exactKeys(statement, ['sequence', 'previous', 'action', 'epoch', 'issuedAt', 'keys', 'signature'], where)
    check(statement.sequence === index + 1 && statement.previous === head, `${where}: replayed, missing or out of order`)
    check(isCounter(statement.epoch) && Array.isArray(statement.keys) && !Number.isNaN(Date.parse(statement.issuedAt)), `${where}: unexpected structure`)
    exactKeys(statement.signature, ['algorithm', 'value'], where)
    check(statement.signature.algorithm === rootAlgorithm, `${where}: must be signed with ${rootAlgorithm}`)
    const message = statementBytes(trust.publisher, statement)
    check(signatureIsValid(message, root, decode(statement.signature.value, where)), `${where}: recovery root signature is not valid`)
    const known = epochs.get(statement.epoch)
    if (statement.action === 'introduce') {
      check(statement.epoch > Math.max(0, ...epochs.keys()), `${where}: epoch numbers must increase`)
      check(statement.keys.map(key => key.algorithm).join() === requiredAlgorithms.join(), `${where}: needs exactly ${requiredAlgorithms.join(' and ')}`)
      const keys = new Map(statement.keys.map(key => {
        check(!seenKeys.has(key.publicKey), `${where}: key was used before`)
        seenKeys.add(key.publicKey)
        return [key.algorithm, publicKey(key, requiredAlgorithms)]
      }))
      epochs.set(statement.epoch, { status: 'active', keys, introducedAt: statement.sequence, retiredAt: null })
    } else {
      check(statement.action === 'retire' || statement.action === 'revoke', `${where}: unknown action`)
      check(statement.keys.length === 0, `${where}: unexpected keys`)
      check(known && known.status !== 'revoked' && !(statement.action === 'retire' && known.status === 'retired'), `${where}: epoch ${statement.epoch} cannot be changed`)
      known.status = statement.action === 'revoke' ? 'revoked' : 'retired'
      known.retiredAt ??= statement.sequence
    }
    head = sha256(message)
  })
  return { publisher: trust.publisher, sequence: trust.statements.length, epochs, head }
}

/** Returns a new trust file with one more statement. The recovery root is pinned by the first one. */
export function authorizeKeys(trust, rootKey, { action, epoch, keys = [], issuedAt = new Date().toISOString() }) {
  check(rootKey.asymmetricKeyType === keyTypes[rootAlgorithm], `the recovery root must be ${rootAlgorithm}`)
  const own = exportPublic(rootAlgorithm, rootKey)
  const pinned = { ...trust, recoveryRoot: trust.recoveryRoot ?? own }
  check(pinned.recoveryRoot.publicKey === own.publicKey, 'this is not the pinned recovery root')
  const { sequence, head } = readTrust(pinned)
  const statement = { sequence: sequence + 1, previous: head, action, epoch, issuedAt, keys }
  const value = sign(null, statementBytes(trust.publisher, statement), rootKey).toString('base64')
  const next = { ...pinned, statements: [...trust.statements, { ...statement, signature: { algorithm: rootAlgorithm, value } }] }
  readTrust(next)
  return next
}

// --- manifest -----------------------------------------------------------------

const safeName = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(name) && !name.endsWith('.')

function hashFile(directory, name) {
  check(safeName(name), `unsafe file name: ${JSON.stringify(name)}`)
  const path = join(directory, name)
  check(lstatSync(path).isFile(), `not a regular file (symbolic links are rejected): ${name}`)
  const bytes = readFileSync(path)
  return { name, bytes: bytes.length, sha256: sha256(bytes) }
}

const releaseFiles = directory => readdirSync(directory).filter(name => name !== manifestName && name !== signaturesName).sort()

export function createManifest(directory, { publisher, version, commit, trustSequence }) {
  const manifest = { format: 'tacitweave-release-manifest', formatVersion: 1, publisher, version, commit, trustSequence, files: releaseFiles(directory).map(name => hashFile(directory, name)) }
  checkManifest(manifest)
  return manifest
}

function checkManifest(manifest) {
  exactKeys(manifest, ['format', 'formatVersion', 'publisher', 'version', 'commit', 'trustSequence', 'files'], 'manifest')
  check(manifest.format === 'tacitweave-release-manifest' && manifest.formatVersion === 1, 'unsupported manifest')
  check(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(manifest.version), 'manifest version must look like 1.2.3')
  check(/^[0-9a-f]{40}$/.test(manifest.commit), 'manifest commit must be a full commit id')
  check(isCounter(manifest.trustSequence), 'manifest was not made with a trusted key epoch')
  check(Array.isArray(manifest.files) && manifest.files.length > 0, 'manifest lists no files')
  const names = new Set()
  for (const file of manifest.files) {
    exactKeys(file, ['name', 'bytes', 'sha256'], 'manifest file')
    check(safeName(file.name) && file.name !== manifestName && file.name !== signaturesName, `unsafe file name: ${JSON.stringify(file.name)}`)
    check(!names.has(file.name.toLowerCase()), `duplicate file name: ${file.name}`)
    names.add(file.name.toLowerCase())
    check(Number.isSafeInteger(file.bytes) && file.bytes >= 0 && /^[0-9a-f]{64}$/.test(file.sha256), `manifest entry is malformed: ${file.name}`)
  }
}

function checkFiles(directory, manifest) {
  const listed = new Set(manifest.files.map(file => file.name))
  for (const name of releaseFiles(directory)) check(listed.has(name), `file is not in the manifest: ${name}`)
  for (const file of manifest.files) {
    check(existsSync(join(directory, file.name)), `file is missing: ${file.name}`)
    const actual = hashFile(directory, file.name)
    check(actual.bytes === file.bytes && actual.sha256 === file.sha256, `file does not match the manifest: ${file.name}`)
  }
}

/** Binds the algorithm, the epoch and the full required set, so signatures cannot be swapped or stripped. */
export const manifestBytes = (manifest, epoch, algorithm) => canonical('manifest', requiredAlgorithms, algorithm, epoch,
  manifest.publisher, manifest.version, manifest.commit, manifest.trustSequence, manifest.files.map(file => [file.name, file.bytes, file.sha256]))

export function signManifest(manifest, trust, epoch, privateKeys) {
  checkManifest(manifest)
  const state = readTrust(trust)
  const trusted = state.epochs.get(epoch)
  check(trusted?.status === 'active', `epoch ${epoch} is not active in the trust file`)
  check(manifest.publisher === state.publisher && manifest.trustSequence === state.sequence, 'manifest was made for another trust file')
  return {
    format: 'tacitweave-release-signatures', formatVersion: 1, epoch,
    signatures: requiredAlgorithms.map((algorithm, index) => {
      const message = manifestBytes(manifest, epoch, algorithm)
      const value = sign(null, message, privateKeys[index])
      check(signatureIsValid(message, trusted.keys.get(algorithm), value), `the ${algorithm} private key does not belong to epoch ${epoch}`)
      return { algorithm, value: value.toString('base64') }
    }),
  }
}

export function verifyRelease(directory, trust, { version, commit, minSequence = 0, allowRetired = false }) {
  const state = readTrust(trust)
  check(state.sequence >= minSequence, `trust file is older than required (sequence ${state.sequence}, need ${minSequence})`)
  if (state.epochs.size === 0) fail('no trusted release key exists yet, so nothing can be verified', 'unsigned')
  for (const name of [manifestName, signaturesName]) {
    if (!existsSync(join(directory, name))) fail(`${name} is missing`, 'unsigned')
    check(lstatSync(join(directory, name)).isFile(), `not a regular file: ${name}`)
  }
  const manifest = readJson(join(directory, manifestName))
  checkManifest(manifest)
  check(manifest.publisher === state.publisher, 'manifest names another publisher')
  check(manifest.version === version, `manifest is for version ${manifest.version}, expected ${version}`)
  check(commit === undefined || manifest.commit === commit, `manifest is for commit ${manifest.commit}, expected ${commit}`)

  const bundle = readJson(join(directory, signaturesName))
  exactKeys(bundle, ['format', 'formatVersion', 'epoch', 'signatures'], 'signature file')
  check(bundle.format === 'tacitweave-release-signatures' && bundle.formatVersion === 1, 'unsupported signature file')
  const epoch = state.epochs.get(bundle.epoch)
  check(epoch, `unknown key epoch: ${bundle.epoch}`)
  check(epoch.status !== 'revoked', `key epoch ${bundle.epoch} is revoked`)
  check(epoch.status === 'active' || allowRetired, `key epoch ${bundle.epoch} is retired; use --allow-retired only for a release you know is old`)
  // The signer recorded which trust state it saw. A newer one means our trust file was rolled back.
  check(manifest.trustSequence <= state.sequence, 'trust file is older than the one used for signing')
  check(manifest.trustSequence >= epoch.introducedAt && (epoch.retiredAt === null || manifest.trustSequence < epoch.retiredAt), `key epoch ${bundle.epoch} was not active when this was signed`)

  check(Array.isArray(bundle.signatures) && bundle.signatures.map(entry => entry?.algorithm).join() === requiredAlgorithms.join(), `needs exactly one ${requiredAlgorithms.join(' and one ')} signature`)
  for (const entry of bundle.signatures) {
    exactKeys(entry, ['algorithm', 'value'], 'signature')
    check(signatureIsValid(manifestBytes(manifest, bundle.epoch, entry.algorithm), epoch.keys.get(entry.algorithm), decode(entry.value, entry.algorithm)), `${entry.algorithm} signature is not valid`)
  }
  checkFiles(directory, manifest)
  return { manifest, epoch: bundle.epoch, status: epoch.status, sequence: state.sequence }
}

// --- private keys -------------------------------------------------------------

/** Resolves links first, then refuses any directory inside a Git working tree. */
export function privateKeyDirectory(path) {
  const target = resolve(path)
  let existing = target
  while (!existsSync(existing)) existing = dirname(existing)
  for (let current = realpathSync(existing); ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) fail(`refusing to write private keys inside a Git repository: ${current}`)
    if (dirname(current) === current) break
  }
  return target
}

export function generateKeys(path, { epoch, passphrase, allowUnencrypted = false }) {
  const target = privateKeyDirectory(path)
  if (passphrase === undefined && !allowUnencrypted) fail('refusing to write unencrypted private keys; use --passphrase-stdin (or --allow-unencrypted for test keys)', 'usage')
  if (passphrase !== undefined && allowUnencrypted) fail('choose --passphrase-stdin or --allow-unencrypted', 'usage')
  mkdirSync(target, { recursive: true, mode: 0o700 })
  const directory = realpathSync(target)
  const encryption = passphrase === undefined ? {} : { cipher: 'aes-256-cbc', passphrase }
  const keys = (epoch === undefined ? [rootAlgorithm] : requiredAlgorithms).map(algorithm => {
    const { privateKey } = generateKeyPairSync(keyTypes[algorithm])
    writeFileSync(join(directory, keyFile(epoch, algorithm)), privateKey.export({ type: 'pkcs8', format: 'pem', ...encryption }), { mode: 0o600, flag: 'wx' })
    return exportPublic(algorithm, privateKey)
  })
  const publicFile = join(directory, epoch === undefined ? 'recovery-root.public.json' : `epoch-${epoch}.public.json`)
  writeFileSync(publicFile, formatJson({ epoch: epoch ?? null, keys }), { flag: 'wx' })
  return { directory, publicFile, keys }
}

const keyFile = (epoch, algorithm) => epoch === undefined ? 'recovery-root.private.pem' : `epoch-${epoch}-${algorithm.toLowerCase()}.private.pem`

function loadPrivateKey(path, algorithm, passphrase) {
  let key
  try { key = createPrivateKey({ key: readFileSync(path), passphrase }) } catch { fail(`cannot open ${path}: wrong or missing passphrase, or a damaged file`) }
  check(key.asymmetricKeyType === keyTypes[algorithm], `${path} is not an ${algorithm} key`)
  return key
}

// --- command line -------------------------------------------------------------

const usage = `Usage: node scripts/release-signature.mjs <command>

  status         [--trust FILE]
  keygen         --out DIR (--epoch N | --recovery-root) (--passphrase-stdin | --allow-unencrypted)
  authorize-keys --root-key FILE --action introduce|retire|revoke --epoch N [--public FILE] [--trust FILE] [--passphrase-stdin]
  manifest DIR   --version X.Y.Z --commit SHA [--trust FILE]
  sign DIR       --keys DIR --epoch N [--trust FILE] [--passphrase-stdin]
  verify DIR     --version X.Y.Z [--commit SHA] [--min-sequence N] [--allow-retired] [--trust FILE]

Private keys are written only outside a Git repository. A passphrase is read from
standard input, never from the command line.`

function main(argv) {
  const string = { type: 'string' }
  const flag = { type: 'boolean' }
  const { values, positionals: [command, directory] } = parseArgs({ args: argv, allowPositionals: true, options: {
    trust: { ...string, default: defaultTrust }, out: string, epoch: string, keys: string, public: string, action: string, version: string, commit: string,
    'root-key': string, 'min-sequence': string, 'recovery-root': flag, 'passphrase-stdin': flag, 'allow-retired': flag, 'allow-unencrypted': flag, help: flag,
  } })
  if (values.help || !command) { console.log(usage); return }
  const need = (...names) => { for (const name of names) if (!values[name]) fail(`--${name} is required`, 'usage') }
  const number = name => /^\d+$/.test(values[name]) ? Number(values[name]) : fail(`--${name} must be a number`, 'usage')
  const passphrase = () => {
    if (!values['passphrase-stdin']) return undefined
    const text = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
    return text.length >= 15 ? text : fail('the passphrase needs at least 15 characters', 'usage')
  }
  const write = (path, value) => { writeFileSync(path, formatJson(value), { flag: 'wx' }); console.log(`wrote ${path}`) }

  if (command === 'status') {
    const trust = readJson(values.trust)
    const state = readTrust(trust)
    console.log(`publisher: ${state.publisher}\ntrust sequence: ${state.sequence}`)
    console.log(trust.recoveryRoot ? `recovery root: ${rootAlgorithm} sha256:${sha256(decode(trust.recoveryRoot.publicKey, 'recovery root'))}` : 'recovery root: none')
    for (const [epoch, { status }] of state.epochs) console.log(`epoch ${epoch}: ${status}`)
    if (![...state.epochs.values()].some(epoch => epoch.status === 'active')) console.log('no active release key: releases are unsigned')
  } else if (command === 'keygen') {
    need('out')
    if ((values.epoch !== undefined) === Boolean(values['recovery-root'])) fail('choose --epoch N or --recovery-root', 'usage')
    const result = generateKeys(values.out, { epoch: values.epoch !== undefined ? number('epoch') : undefined, passphrase: passphrase(), allowUnencrypted: values['allow-unencrypted'] })
    console.log(`private keys are in ${result.directory}; keep them offline\npublic keys: ${result.publicFile}`)
    if (!values['passphrase-stdin']) console.log('warning: the private keys are not encrypted; anyone who can read these files can sign as the publisher')
  } else if (command === 'authorize-keys') {
    need('root-key', 'action', 'epoch')
    if (values.action === 'introduce') need('public')
    const epoch = number('epoch')
    const announced = values.public ? readJson(values.public) : { epoch, keys: [] }
    check(announced.epoch === epoch, `${values.public} is for epoch ${announced.epoch}`)
    const next = authorizeKeys(readJson(values.trust), loadPrivateKey(values['root-key'], rootAlgorithm, passphrase()), { action: values.action, epoch, keys: announced.keys })
    const temporary = `${values.trust}.tmp`
    writeFileSync(temporary, formatJson(next), { flag: 'wx' })
    renameSync(temporary, values.trust)
    console.log(`${values.action} epoch ${epoch}: trust sequence is now ${next.statements.length}; review and commit ${values.trust}`)
  } else if (!directory) {
    fail(['manifest', 'sign', 'verify'].includes(command) ? 'a release directory is required' : `unknown command: ${command}`, 'usage')
  } else if (command === 'manifest') {
    need('version', 'commit')
    const state = readTrust(readJson(values.trust))
    if (state.epochs.size === 0) fail('no trusted release key exists yet; see docs/release-signing.md', 'unsigned')
    write(join(directory, manifestName), createManifest(directory, { publisher: state.publisher, version: values.version, commit: values.commit, trustSequence: state.sequence }))
  } else if (command === 'sign') {
    need('keys', 'epoch')
    const epoch = number('epoch')
    const manifest = readJson(join(directory, manifestName))
    checkManifest(manifest)
    checkFiles(directory, manifest)
    const secret = passphrase()
    const keys = requiredAlgorithms.map(algorithm => loadPrivateKey(join(resolve(values.keys), keyFile(epoch, algorithm)), algorithm, secret))
    write(join(directory, signaturesName), signManifest(manifest, readJson(values.trust), epoch, keys))
  } else if (command === 'verify') {
    need('version')
    // An unset shell variable gives an empty value; it must not turn a check off.
    if (values.commit !== undefined && !/^[0-9a-f]{40}$/.test(values.commit)) fail('--commit must be a full commit id', 'usage')
    const result = verifyRelease(directory, readJson(values.trust), { version: values.version, commit: values.commit, minSequence: values['min-sequence'] !== undefined ? number('min-sequence') : 0, allowRetired: values['allow-retired'] })
    console.log(`VERIFIED: ${result.manifest.publisher} ${result.manifest.version}, commit ${result.manifest.commit}, ${result.manifest.files.length} files, ${requiredAlgorithms.join(' + ')}, epoch ${result.epoch} (${result.status}), trust sequence ${result.sequence}`)
    if (values.commit === undefined) console.log('the commit was not compared with an expected one (use --commit)')
  } else fail(`unknown command: ${command}`, 'usage')
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { main(process.argv.slice(2)) } catch (error) {
    const code = error.code?.startsWith?.('ERR_PARSE_ARGS') ? 'usage' : error.code
    console.error(`${code === 'unsigned' ? 'UNSIGNED' : 'FAILED'}: ${error.message}`)
    if (code === 'usage') console.error(`\n${usage}`)
    process.exitCode = { usage: 2, unsigned: 3 }[code] ?? 1
  }
}
