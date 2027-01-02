#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

const platforms = new Set(['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'windows-x86_64'])

function usage() {
  console.log(`Usage:
  node scripts/make-updater-manifest.mjs --version 0.2.0 --tag v0.2.0 --repo owner/repo \\
    --public-key path/to/updater.key.pub \\
    --platform windows-x86_64=path/to/Tacitweave-setup.exe.sig \\
    --platform linux-x86_64=path/to/Tacitweave.AppImage.sig \\
    --notes "release notes" --out latest.json

Artifacts are uploaded to GitHub Releases and referenced by their signature filename
without the trailing .sig. Each artifact must be next to its signature: it is checked
against the updater public key before anything is written. The signature must
cover the version (tauri build does this; by hand use signer sign --app-version). The
notes and URLs in the output are not signed.`)
}

/** Checks a Tauri updater signature (minisign, Ed25519 over BLAKE2b-512) for one artifact. */
function verifyUpdaterSignature(publicKeyText, signatureText, artifact, name, version) {
  const lines = text => Buffer.from(text, 'base64').toString('utf8').split(/\r?\n/)
  const publicKey = Buffer.from(lines(publicKeyText)[1] ?? '', 'base64')
  const [, signatureLine = '', commentLine = '', globalLine = ''] = lines(signatureText)
  const signature = Buffer.from(signatureLine, 'base64')
  const comment = commentLine.replace(/^trusted comment: /, '')
  if (publicKey.length !== 42 || publicKey.toString('latin1', 0, 2) !== 'Ed') throw new Error('unsupported updater public key')
  if (signature.length !== 74 || signature.toString('latin1', 0, 2) !== 'ED') throw new Error(`unsupported updater signature: ${name}`)
  if (!signature.subarray(2, 10).equals(publicKey.subarray(2, 10))) throw new Error(`signed with another updater key: ${name}`)
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey.subarray(10).toString('base64url') }, format: 'jwk' })
  const digest = createHash('blake2b512').update(artifact).digest()
  const valid = verify(null, digest, key, signature.subarray(10))
    && verify(null, Buffer.concat([signature.subarray(10), Buffer.from(comment)]), key, Buffer.from(globalLine, 'base64'))
  if (!valid) throw new Error(`updater signature is not valid: ${name}`)
  const signed = comment.split('\t')
  if (!signed.includes(`file:${name}`)) throw new Error(`updater signature is for another file: ${name}`)
  // Otherwise an old signed artifact could be announced as a new version.
  if (!signed.includes(`version:${version}`)) throw new Error(`updater signature is not bound to version ${version}: ${name}`)
}

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) { usage(); process.exit(0) }
const options = { notes: '', out: 'latest.json', baseUrl: '' }
const artifacts = []
for (let index = 0; index < args.length; index += 1) {
  const key = args[index]
  const value = args[index + 1]
  if (key === '--platform') {
    if (!value || !value.includes('=')) throw new Error('--platform expects PLATFORM=FILE.sig')
    const [platform, file] = value.split('=', 2)
    if (!platforms.has(platform)) throw new Error(`unsupported platform: ${platform}`)
    artifacts.push({ platform, file: resolve(file) })
    index += 1
  } else if (key === '--version' || key === '--tag' || key === '--repo' || key === '--notes' || key === '--public-key' || key === '--out' || key === '--base-url') {
    if (!value) throw new Error(`${key} expects a value`)
    options[key.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value
    index += 1
  } else {
    throw new Error(`unknown argument: ${key}`)
  }
}
const missing = ['version', 'tag', 'repo', 'publicKey'].filter(key => !options[key])
if (missing.length) throw new Error(`missing: ${missing.map(key => `--${key.replace('K', '-k')}`).join(', ')}`)
if (options.tag !== `v${options.version}`) throw new Error(`tag ${options.tag} does not match version ${options.version}`)
if (artifacts.length === 0) throw new Error('at least one --platform is required')
const publicKeyText = readFileSync(resolve(options.publicKey), 'utf8').trim()
const baseUrl = options.baseUrl || `https://github.com/${options.repo}/releases/download/${options.tag}/`
const manifest = { version: options.version, notes: options.notes, pub_date: new Date().toISOString(), platforms: {} }
for (const { platform, file } of artifacts) {
  if (manifest.platforms[platform]) throw new Error(`duplicate platform: ${platform}`)
  const signature = readFileSync(file, 'utf8').trim()
  if (!signature) throw new Error(`empty signature: ${file}`)
  const artifactName = basename(file).replace(/\.sig$/, '')
  if (`${artifactName}.sig` !== basename(file)) throw new Error(`expected a .sig file: ${file}`)
  verifyUpdaterSignature(publicKeyText, signature, readFileSync(file.slice(0, -4)), artifactName, options.version)
  manifest.platforms[platform] = { signature, url: new URL(artifactName, baseUrl).toString() }
}
writeFileSync(resolve(options.out), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`Wrote ${options.out}`)
