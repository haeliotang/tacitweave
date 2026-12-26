#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Compares the source tree with security/CRYPTO-INVENTORY.json.
 *
 *   node scripts/crypto-inventory.mjs --check
 *
 * It finds direct, readable uses. It is a guard against drift, not a proof that
 * no cryptography is hidden in a dependency or built from computed names. A name
 * that reaches a primitive through a variable is compared only with the
 * forbidden algorithms, not with the allow list.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

/**
 * The only files that may call primitives, each with every module and every name
 * it may use. Tests may call primitives too, but not with forbidden algorithms.
 */
const allowedNames = {
  'src/crypto/provider.ts': ['@noble/hashes/argon2.js', 'AES-GCM', 'HKDF', 'HMAC', 'SHA-256', 'raw', 'encrypt', 'decrypt', 'deriveBits', 'sign'],
  'src/crypto/legacy.ts': ['PBKDF2', 'SHA-256', 'AES-GCM', 'raw', 'deriveKey', 'decrypt'],
  'src/evidence-manifest.ts': ['node:crypto', 'sha256'],
  'scripts/envelope-reference.mjs': ['node:crypto', 'argon2id', 'aes-256-gcm', 'sha256'],
  'scripts/make-updater-manifest.mjs': ['node:crypto', 'Ed25519', 'OKP', 'jwk', 'blake2b512'],
  // CBC only encrypts the PEM files of the offline keys; Node.js offers no authenticated mode there.
  'scripts/release-signature.mjs': ['node:crypto', 'sha256', 'der', 'spki', 'aes-256-cbc'],
  // A measurement tool; it times the provider functions directly.
  'scripts/crypto-benchmark.ts': ['node:crypto', 'src/crypto/provider', 'ed25519'],
  'rust/crates/tacitweave-ops/src/capture.rs': ['sha2'],
}
export const primitiveFiles = Object.keys(allowedNames)
/**
 * The inventory components behind every allowed name; none for modules, key
 * formats and key uses. A name that is missing here is reported.
 */
const assetsOf = {
  ...Object.fromEntries(['node:crypto', 'src/crypto/provider', 'raw', 'der', 'spki', 'jwk', 'OKP', 'encrypt', 'decrypt', 'deriveBits', 'deriveKey', 'sign'].map(name => [name, []])),
  'AES-GCM': ['alg/aes-256-gcm'],
  'aes-256-gcm': ['alg/aes-256-gcm'],
  // Node.js derives the key of an encrypted PEM file with PBKDF2 and 2048 iterations.
  'aes-256-cbc': ['alg/aes-256-cbc', 'alg/pbkdf2-hmac-sha-256-2048'],
  PBKDF2: ['alg/pbkdf2-hmac-sha-256'],
  '@noble/hashes/argon2.js': ['alg/argon2id'],
  argon2id: ['alg/argon2id'],
  HKDF: ['alg/hkdf-sha-256'],
  HMAC: ['alg/hmac-sha-256'],
  'SHA-256': ['alg/sha-256'],
  sha256: ['alg/sha-256'],
  sha2: ['alg/sha-256'],
  blake2b512: ['alg/blake2b-512'],
  Ed25519: ['alg/ed25519'],
  ed25519: ['alg/ed25519'],
}
const publicModules = ['src/crypto/index', 'src/crypto', 'src/crypto/bridge-auth']
const lockFiles = ['pnpm-lock.yaml', 'rust/Cargo.lock', 'apps/desktop/src-tauri/Cargo.lock']
// These two contain the forbidden names themselves.
const ownFiles = ['scripts/crypto-inventory.mjs', 'scripts/crypto-inventory.test.ts']

const forbidden = [
  ['MD5', /md-?5(?!\d)/i],
  ['SHA-1', /sha-?1(?!\d)/i],
  ['DES', /(?<![a-z])(?:3des|des3?-(?:ede|cbc|ecb|cfb|ofb)\S*|desede|tripledes|tdes\w*)(?![a-z])|^des3?$|\bdes::/i],
  ['RC4', /(?<![a-z])(?:rc4|arcfour)(?![a-z])/i],
  ['ECB', /(?<![a-z])ecb(?![a-z])/i],
  ['RSA', /(?<![a-z])(?:rsa(?:-?(?:oaep|pss|ssa\S*))?|rsassa\S*)(?![a-z])/i],
  ['ECDSA/ECDH', /(?<![a-z])(?:ecdsa|ecdhe?)(?![a-z])|create(?:ECDH|DiffieHellman)|^ec$|(?<![a-z0-9])(?:(?:secp|prime|sect|brainpoolp)\d{3}\w*|p-?(?:256|384|521)(?!\d))/i],
]
/**
 * Packages, crates and modules whose name suggests cryptography. Deliberately
 * broad: a match only means that somebody must review it and list it.
 */
const cryptoName = new RegExp([
  'crypt|cipher|hash|digest|hmac|hkdf|pbkdf|argon|blake|chacha|salsa|poly1305|keccak|ripemd|random|entropy|25519|ed448|x448|secp\\d|elliptic|curve|ecdsa|ecdh|ecies',
  'openssl|boring|rustls|sodium|nacl|openpgp|jsonwebtoken|x509|pkcs|jwt|minisign|zeroize|kyber|dilithium|sphincs|ml-?kem|ml-?dsa|slh-?dsa|cpufeatures|block-buffer|aws-lc|@noble/|@stablelib/|@scure/',
  // Short names count only as a whole part of the name.
  '(?<![a-z])(?:aes\\w*|(?:3|triple)?des\\d?|(?:js|spark-)?(?:sha|md)\\d*|rc[2-6]|rsa|jsrsa\\w*|dsa|dh|ecc?|[pk]\\d{3}|gcm|cbc|ctr|ecb|ccm|eax|siv|blowfish|twofish|serpent|camellia|cast5|idea|sm[2-4]|sign|signature|signing|subtle|ring|orion|rand|getrandom|tls|ssl|jose|jw[ekst]|pgp|pki|forge|sjcl|webauthn|totp|hotp|srp)(?![a-z])',
].join('|'), 'i')
/** Reviewed: hash tables (also std::hash), non-cryptographic hashes and generators. */
const notCrypto = ['foldhash', 'hash', 'hashbrown', 'hashlink', 'precomputed-hash', 'random', 'rustc-hash', 'siphasher']
const isCrypto = name => !name.startsWith('.') && cryptoName.test(name) && !notCrypto.includes(name)
const isCryptoCrate = name => isCrypto(name.replaceAll('_', '-'))
const builtinCrypto = /^(?:node:)?(?:crypto|tls)$/
const securityPath = /crypto|bridge|lock|vault|backup|store|secure|token|secret|signature/i
const isTest = path => /\.test\.tsx?$|^e2e\/|(?:^|\/)test_\w+\.py$|\/tests?\.rs$/.test(path)

const primitiveCall = /(?:^|\.)subtle\??\.\w+$/
const algorithmProperty = /^(?:cipher|crv|digest|hash|namedCurve)$/

/** Names and literals of a JavaScript or TypeScript file, without comments. */
function readScript(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : undefined)
  const tokens = []
  const imports = []
  // Literals that select an algorithm, a key format or a key use.
  const selected = []
  // Any mention of a built-in crypto module outside an import declaration, whatever loads it.
  const indirect = []
  const cryptoBindings = new Set()
  const collect = node => {
    if (ts.isStringLiteralLike(node)) add(selected, node, node.text)
    else if (!ts.isCallExpression(node) && !ts.isFunctionLike(node)) ts.forEachChild(node, collect)
  }
  const add = (list, node, value) => list.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: value })
  const visit = node => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) add(tokens, node, node.text)
    if (ts.isStringLiteralLike(node) && builtinCrypto.test(node.text) && !ts.isImportDeclaration(node.parent)) add(indirect, node, node.text)
    if (ts.isImportDeclaration(node) && isCrypto(node.moduleSpecifier.text)) {
      const { name, namedBindings } = node.importClause ?? {}
      for (const binding of [name, namedBindings?.name, ...namedBindings?.elements?.map(element => element.name) ?? []]) if (binding) cryptoBindings.add(binding.text)
    }
    if (ts.isCallExpression(node)) {
      const [callee, root] = /^([\w$]+)[\w$?.]*$/.exec(node.expression.getText()) ?? []
      if (cryptoBindings.has(root) || primitiveCall.test(callee ?? '')) node.arguments.forEach(collect)
    }
    if (ts.isPropertyAssignment(node) && algorithmProperty.test(node.name.text) && ts.isStringLiteralLike(node.initializer)) add(selected, node, node.initializer.text)
    const specifier = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
      : ts.isImportTypeNode(node) ? node.argument.literal
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || /(?:^|\.)require$/.test(node.expression.getText())) ? node.arguments[0]
          : ts.isExternalModuleReference(node) ? node.expression
          : ts.isNewExpression(node) && node.expression.getText() === 'URL' ? node.arguments?.[0] : undefined
    if (specifier && ts.isStringLiteralLike(specifier)) add(imports, node, specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { tokens, imports, selected, indirect }
}

/** Lines of a Rust, Python or shell file, with whole-line and trailing comments removed. */
function readLines(path, text) {
  const comment = path.endsWith('.rs') ? /(?:^|\s)\/\/.*$/ : /(?:^|\s)#(?!\[).*$/
  return text.split('\n').map((line, index) => ({ line: index + 1, text: line.replace(comment, '') }))
}

/** The first segment of each path, and crates that are named without a path. */
const rustCrates = line => [...line.matchAll(/(?<![\w:])(?:::)?([a-z]\w*)::|\b(?:use|extern\s+crate)\s+(?:::)?([a-z]\w*)/g)].map(([, first, second]) => first ?? second)

/** Top-level names of every module that a Python line imports. */
const pythonModules = line => [...line.matchAll(/(?:^|;)\s*(?:from\s+(\S+)|import\s+([^;]+))|(?:import_module|__import__)\(\s*['"]([^'"]+)/g)]
  .flatMap(([, from, list, call]) => (from ?? list ?? call).split(',')).map(name => name.trim().split(/[.\s]/)[0])

/** Must name SHA-2 where the command allows a choice: shasum and certutil default to SHA-1. */
const checksumCommand = /\b(?:md5|md5sum|sha1sum)\b|\bshasum\b(?!\s+(?:-a|--algorithm)\s*(?:256|384|512)\b)|-Algorithm\s+(?!SHA(?:256|384|512)\b)|\s[/-][ft]d\s+(?!SHA(?:256|384|512)\b)|\bcertutil\b.*-hashfile\b(?!.*\bSHA(?:256|384|512)\b)/i

function scanFile(path, text, problems) {
  const report = (line, message) => problems.push(`${path}:${line}: ${message}`)
  let usesPrimitives = false
  const primitive = (line, name) => {
    usesPrimitives = true
    if (!primitiveFiles.includes(path) && !isTest(path)) report(line, `calls a crypto primitive (${name}); use src/crypto instead`)
  }

  if (/\.ya?ml$/.test(path) || path.endsWith('.sh')) {
    for (const { line, text: code } of readLines(path, text)) {
      // signtool's /sha1 option is a certificate thumbprint, not a digest choice.
      const command = code.replace(/\/sha1\s+\$\S+/i, '')
      if (checksumCommand.test(command)) report(line, 'forbidden checksum command (not SHA-2)')
      else for (const [name, pattern] of forbidden) if (pattern.test(command)) report(line, `forbidden algorithm ${name}`)
      if (/\bopenssl\s+(?!version\b)[a-z]/i.test(command)) primitive(line, 'openssl')
    }
    return usesPrimitives
  }

  const script = /\.[mc]?[jt]sx?$/.test(path)
  const { tokens, imports, selected, indirect } = script ? readScript(path, text) : { tokens: readLines(path, text), imports: [], selected: [], indirect: [] }
  const allowed = isTest(path) ? undefined : allowedNames[path]
  const allow = (line, name) => { if (allowed && !allowed.includes(name)) report(line, `${name} is not in the allow list of this file`) }
  for (const { line, text: token } of tokens) {
    for (const [name, pattern] of forbidden) if (pattern.test(token)) report(line, `forbidden algorithm ${name}`)
    if (script && ['subtle', 'getRandomValues', 'webcrypto'].includes(token)) primitive(line, token)
    if (path.endsWith('.rs')) for (const crate of rustCrates(token)) if (isCryptoCrate(crate)) { primitive(line, token.trim()); allow(line, crate) }
    if (path.endsWith('.py')) for (const name of pythonModules(token)) if (name === 'secrets' || isCrypto(name)) primitive(line, token.trim())
  }
  for (const { line, text: name } of selected) allow(line, name)
  for (const { line, text: name } of indirect) {
    primitive(line, name)
    if (allowed) report(line, `${name} needs a static import here`)
  }
  for (const { line, text: specifier } of imports) {
    if (builtinCrypto.test(specifier) || isCrypto(specifier)) { primitive(line, specifier); allow(line, specifier) }
    if (!specifier.startsWith('.') || path.startsWith('src/crypto/') || isTest(path)) continue
    const target = posix.join(posix.dirname(path), specifier).replace(/\.[mc]?[jt]sx?$/, '').replace(/\/$/, '')
    if (/^src\/crypto(?:\/|$)/.test(target) && !publicModules.includes(target) && !allowed?.includes(target)) report(line, `imports ${target}; only src/crypto/index and src/crypto/bridge-auth are public`)
  }
  const security = usesPrimitives || securityPath.test(path) || imports.some(entry => /(?:^|\/)crypto(?:\/|$)/.test(entry.text))
  if (security && !isTest(path)) {
    const property = script ? tokens.findIndex((entry, index) => entry.text === 'Math' && tokens[index + 1]?.text === 'random') : -1
    if (property >= 0) report(tokens[property].line, 'Math.random in security-related code')
  }
  return usesPrimitives
}

/** Crypto-related packages as "lock file: name@version". */
export function lockedCrypto(path, text) {
  const names = path.endsWith('.yaml')
    ? [...text.slice(text.indexOf('\npackages:'), text.indexOf('\nsnapshots:')).matchAll(/^ {2}'?((?:@[^@/]+\/)?[^@\s']+)@([^\s()']+)'?:$/gm)].filter(([, name]) => isCrypto(name))
    : [...text.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].filter(([, name]) => isCryptoCrate(name))
  return names.map(([, name, version]) => `${path}: ${name}@${version}`)
}

/** Reads the values that the inventory repeats, so this file needs no TypeScript loader. */
export const readPolicy = text => ({ ...readLiteral(text, 'cryptoPolicy'), passphrasePolicy: readLiteral(text, 'passphrasePolicy') })

function readLiteral(text, constant) {
  const evaluate = node => {
    if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.map(property => [property.name.getText(), evaluate(property.initializer)]))
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(evaluate)
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isNumericLiteral(node)) return Number(node.text)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return evaluate(node.left) * evaluate(node.right)
    throw new Error(`policy.ts must contain plain literals, found: ${node.getText()}`)
  }
  let value
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === constant) value = evaluate(node.initializer)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('policy.ts', text, ts.ScriptTarget.Latest, true))
  if (!value) throw new Error(`${constant} was not found in src/crypto/policy.ts`)
  return value
}

const difference = (left, right) => left.filter(value => !right.includes(value))

/** @param {Record<string, string>} files  @returns {string[]} problems, empty when the tree and the inventory agree */
export function checkInventory(files, inventory) {
  const problems = []
  const callers = []
  for (const [path, text] of Object.entries(files)) {
    if (ownFiles.includes(path) || lockFiles.includes(path) || !/\.(?:[mc]?[jt]sx?|rs|py|sh|ya?ml)$/.test(path)) continue
    if (scanFile(path, text, problems) && !isTest(path)) callers.push(path)
  }

  const { tacitweave, cbom } = inventory
  const listed = [...new Set(tacitweave.usages.flatMap(usage => usage.locations))]
  for (const path of difference(callers, listed)) problems.push(`${path}: uses crypto but no inventory usage lists it`)
  for (const path of listed) if (files[path] === undefined) problems.push(`inventory usage names a missing file: ${path}`)
  for (const path of listed.filter(name => files[name] !== undefined)) {
    const assets = tacitweave.usages.filter(usage => usage.locations.includes(path)).flatMap(usage => usage.assets)
    for (const name of allowedNames[path] ?? []) {
      if (!assetsOf[name]) problems.push(`${path}: allowed name ${name} is not mapped to inventory components`)
      else for (const asset of difference(assetsOf[name], assets)) problems.push(`${path}: may use ${name}, but no inventory usage there lists ${asset}`)
    }
  }
  const references = cbom.components.map(component => component['bom-ref'])
  for (const usage of tacitweave.usages) for (const reference of difference(usage.assets, references)) problems.push(`inventory usage ${usage.id} names an unknown asset: ${reference}`)

  const locked = lockFiles.flatMap(path => files[path] === undefined ? [] : lockedCrypto(path, files[path]))
  const recorded = cbom.components.filter(component => component.type === 'library')
    .flatMap(component => component.properties.filter(property => property.name === 'tacitweave:lockfile').map(property => `${property.value}: ${component.name}@${component.version}`))
  for (const entry of difference(locked, recorded)) problems.push(`crypto dependency is not in the inventory: ${entry}`)
  for (const entry of difference(recorded, locked)) problems.push(`inventory lists a dependency that is not locked: ${entry}`)

  const policy = readPolicy(files['src/crypto/policy.ts'])
  for (const key of new Set([...Object.keys(policy), ...Object.keys(tacitweave.policy)])) {
    if (!isDeepStrictEqual(policy[key], tacitweave.policy[key])) problems.push(`src/crypto/policy.ts and the inventory disagree on ${key}`)
  }
  return problems
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (process.argv[2] !== '--check') { console.error('usage: node scripts/crypto-inventory.mjs --check'); process.exit(2) }
  const paths = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0')
  const files = Object.fromEntries([...new Set(paths)].filter(path => path && existsSync(path) && !/\.(?:png|icns|ico|svg)$/.test(path)).map(path => [path, readFileSync(path, 'utf8')]))
  const problems = checkInventory(files, JSON.parse(readFileSync('security/CRYPTO-INVENTORY.json', 'utf8')))
  for (const problem of problems) console.error(problem)
  if (problems.length) process.exit(1)
  console.log('The crypto inventory matches the source tree and the lock files.')
}
