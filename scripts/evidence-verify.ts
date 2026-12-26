#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { sha256File, verifyEvidenceManifest } from '../src/evidence-manifest'

const string = { type: 'string' } as const
function usage(message: string): never {
  console.error(`evidence-verify: ${message}\nusage: pnpm evidence:verify --manifest <manifest.json> --root <bundle-directory> [--expect-manifest-sha256 <hex>]`)
  process.exit(2)
}
// Strict: a misspelled option must stop the check, not weaken it.
function options() {
  try { return parseArgs({ options: { manifest: string, root: string, 'expect-manifest-sha256': string } }).values } catch (error) { return usage((error as Error).message) }
}
const { manifest: manifestPath, root: rootPath = '.', 'expect-manifest-sha256': expected } = options()
if (!manifestPath) usage('--manifest is required')
const root = resolve(rootPath)
const pinned = expected !== undefined
if (pinned && !/^[a-f0-9]{64}$/.test(expected)) usage('--expect-manifest-sha256 needs 64 lowercase hex characters')
try {
  const digest = await sha256File(resolve(manifestPath))
  if (pinned && digest !== expected) {
    console.error(`manifest_mismatch: expected ${expected}, got ${digest}`)
    process.exit(1)
  }
  const manifest: unknown = JSON.parse(await readFile(resolve(manifestPath), 'utf8'))
  const result = await verifyEvidenceManifest(manifest, root)
  if (!result.ok) {
    for (const issue of result.issues) console.error(`${issue.code}${issue.path ? ` (${issue.path})` : ''}: ${issue.message}`)
    process.exit(1)
  }
  console.log(`files match manifest: ${resolve(manifestPath)}`)
  console.log(pinned ? 'the manifest has the expected SHA-256' : `manifest SHA-256 ${digest} was not compared with a published value; anyone who can edit the files can also edit the manifest`)
} catch (error) {
  console.error(`evidence-verify: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}
