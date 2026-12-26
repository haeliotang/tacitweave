#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Compares the source tree with security/CRYPTO-INVENTORY.json.
 *
 *   node scripts/crypto-inventory.mjs --check
 *
 * It finds direct, readable uses. It is a guard against drift, not a proof that
 * no cryptography is hidden in a dependency or built from computed names.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

/** The only files that may call primitives. Tests may too, but not with forbidden algorithms. */
export const primitiveFiles = [
  'src/crypto/provider.ts',
  'src/crypto/legacy.ts',
  'src/evidence-manifest.ts',
  'scripts/envelope-reference.mjs',
  'scripts/make-updater-manifest.mjs',
  'scripts/release-signature.mjs',
  'rust/crates/tacitweave-ops/src/capture.rs',
]
const publicModules = ['src/crypto/index', 'src/crypto', 'src/crypto/bridge-auth']
const lockFiles = ['pnpm-lock.yaml', 'rust/Cargo.lock', 'apps/desktop/src-tauri/Cargo.lock']
// These two contain the forbidden names themselves.
const ownFiles = ['scripts/crypto-inventory.mjs', 'scripts/crypto-inventory.test.ts']

const forbidden = [
  ['MD5', /md-?5(?!\d)/i],
  ['SHA-1', /sha-?1(?!\d)/i],
  ['DES', /(?<![a-z])(?:3des|des3?-(?:ede|cbc|ecb)\S*|desede|tripledes)(?![a-z])|^des3?$/i],
  ['RC4', /(?<![a-z])(?:rc4|arcfour)(?![a-z])/i],
  ['ECB', /(?<![a-z])ecb(?![a-z])/i],
  ['RSA', /(?<![a-z])(?:rsa(?:-?(?:oaep|pss|ssa\S*))?|rsassa\S*)(?![a-z])/i],
  ['ECDSA/ECDH', /(?<![a-z])(?:ecdsa|ecdhe?)(?![a-z])|create(?:ECDH|DiffieHellman)|(?<![a-z0-9])(?:secp|prime)256\w*/i],
]
const cryptoModule = /^(?:node:crypto|crypto|node:tls|tls|@noble\/.+|@stablelib\/.+|@peculiar\/.+|(?:crypto-|libsodium|hash-wasm|argon2|bcrypt|scrypt|pbkdf2|tweetnacl|node-forge|node-rsa|elliptic|jose|jsonwebtoken|jsrsasign|sjcl|openpgp).*)$/
const cryptoCrates = 'aes(?:-\\w+)?|argon2|blake[23]\\w*|block-buffer|chacha20\\w*|cipher|cpufeatures|crypto-common|curve25519-\\w+|digest|ed25519\\w*|getrandom|hkdf|hmac|md-?5|minisign\\w*|native-tls|openssl(?:-\\w+)?|orion|p(?:256|384|521)|pbkdf2|rand(?:_\\w+)?|ring|rsa|rustls\\S*|scrypt|sha-?1\\w*|sha[23]|signature|sodiumoxide|subtle|x25519\\S*|zeroize'
const cryptoCrate = new RegExp(`^(?:${cryptoCrates})$`)
const cryptoPath = new RegExp(`\\b(?:${cryptoCrates.replaceAll('-', '_').replaceAll('-?', '_?')})::`)
const securityPath = /crypto|bridge|lock|vault|backup|store|secure|token|secret|signature/i
const isTest = path => /\.test\.tsx?$|^e2e\/|(?:^|\/)test_\w+\.py$|\/tests?\.rs$/.test(path)

/** Names and literals of a JavaScript or TypeScript file, without comments. */
function readScript(path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : undefined)
  const tokens = []
  const imports = []
  const add = (list, node, value) => list.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: value })
  const visit = node => {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) add(tokens, node, node.text)
    const specifier = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
      : ts.isImportTypeNode(node) ? node.argument.literal
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText() === 'require') ? node.arguments[0]
          : ts.isNewExpression(node) && node.expression.getText() === 'URL' ? node.arguments?.[0] : undefined
    if (specifier && ts.isStringLiteralLike(specifier)) add(imports, node, specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { tokens, imports }
}

/** Lines of a Rust, Python or shell file, with whole-line and trailing comments removed. */
function readLines(path, text) {
  const comment = path.endsWith('.rs') ? /(?:^|\s)\/\/.*$/ : /(?:^|\s)#(?!\[).*$/
  return text.split('\n').map((line, index) => ({ line: index + 1, text: line.replace(comment, '') }))
}

function scanFile(path, text, problems) {
  const report = (line, message) => problems.push(`${path}:${line}: ${message}`)
  let usesPrimitives = false
  const primitive = (line, name) => {
    usesPrimitives = true
    if (!primitiveFiles.includes(path) && !isTest(path)) report(line, `calls a crypto primitive (${name}); use src/crypto instead`)
  }

  if (/\.ya?ml$/.test(path) || path.endsWith('.sh')) {
    for (const { line, text: code } of readLines(path, text)) {
      // shasum without -a computes SHA-1.
      if (/\b(?:md5|md5sum|sha1sum)\b|\bshasum\b(?!\s+(?:-a\s*(?:256|512)|--algorithm\s+(?:256|512)))/.test(code)) report(line, 'forbidden checksum command (MD5 or SHA-1)')
      if (/\bopenssl\s+(?:enc|genrsa|rsa\w*|ecparam|dgst|genpkey|pkeyutl)\b/.test(code)) primitive(line, 'openssl')
    }
    return usesPrimitives
  }

  const script = /\.[mc]?[jt]sx?$/.test(path)
  const { tokens, imports } = script ? readScript(path, text) : { tokens: readLines(path, text), imports: [] }
  for (const { line, text: token } of tokens) {
    for (const [name, pattern] of forbidden) if (pattern.test(token)) report(line, `forbidden algorithm ${name}`)
    if (script && ['subtle', 'getRandomValues', 'webcrypto'].includes(token)) primitive(line, token)
    if (path.endsWith('.rs') && cryptoPath.test(token)) primitive(line, token.trim())
    if (path.endsWith('.py') && /^\s*(?:import|from)\s+(?:hashlib|hmac|secrets|ssl|cryptography|Crypto|nacl)\b/.test(token)) primitive(line, token.trim())
  }
  for (const { line, text: specifier } of imports) {
    if (cryptoModule.test(specifier)) primitive(line, specifier)
    if (!specifier.startsWith('.') || path.startsWith('src/crypto/') || isTest(path)) continue
    const target = posix.join(posix.dirname(path), specifier).replace(/\.[mc]?[jt]sx?$/, '').replace(/\/$/, '')
    if (/^src\/crypto(?:\/|$)/.test(target) && !publicModules.includes(target)) report(line, `imports ${target}; only src/crypto/index and src/crypto/bridge-auth are public`)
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
    ? [...text.slice(text.indexOf('\npackages:'), text.indexOf('\nsnapshots:')).matchAll(/^ {2}'?((?:@[^@/]+\/)?[^@\s']+)@([^\s():']+)'?:$/gm)].filter(([, name]) => cryptoModule.test(name) || name.startsWith('@noble/'))
    : [...text.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].filter(([, name]) => cryptoCrate.test(name))
  return names.map(([, name, version]) => `${path}: ${name}@${version}`)
}

/** Reads the suites from the cryptoPolicy literal, so this file needs no TypeScript loader. */
export function readPolicy(text) {
  const evaluate = node => {
    if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.map(property => [property.name.getText(), evaluate(property.initializer)]))
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(evaluate)
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isNumericLiteral(node)) return Number(node.text)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return evaluate(node.left) * evaluate(node.right)
    throw new Error(`policy.ts must contain plain literals, found: ${node.getText()}`)
  }
  let policy
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === 'cryptoPolicy') policy = evaluate(node.initializer)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile('policy.ts', text, ts.ScriptTarget.Latest, true))
  if (!policy) throw new Error('cryptoPolicy was not found in src/crypto/policy.ts')
  return policy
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
  const references = cbom.components.map(component => component['bom-ref'])
  for (const usage of tacitweave.usages) for (const reference of difference(usage.assets, references)) problems.push(`inventory usage ${usage.id} names an unknown asset: ${reference}`)

  const locked = lockFiles.flatMap(path => files[path] === undefined ? [] : lockedCrypto(path, files[path]))
  const recorded = cbom.components.filter(component => component.type === 'library')
    .flatMap(component => component.properties.filter(property => property.name === 'tacitweave:lockfile').map(property => `${property.value}: ${component.name}@${component.version}`))
  for (const entry of difference(locked, recorded)) problems.push(`crypto dependency is not in the inventory: ${entry}`)
  for (const entry of difference(recorded, locked)) problems.push(`inventory lists a dependency that is not locked: ${entry}`)

  const policy = readPolicy(files['src/crypto/policy.ts'])
  for (const key of ['version', 'defaultSuite', 'suites']) {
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
