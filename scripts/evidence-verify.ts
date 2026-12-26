#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { sha256File, verifyEvidenceManifest } from '../src/evidence-manifest'

const args = process.argv.slice(2)
const valueAfter = (flag: string) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : undefined }
const manifestPath = valueAfter('--manifest')
if (!manifestPath) {
  console.error('usage: pnpm evidence:verify --manifest <manifest.json> --root <bundle-directory> [--expect-manifest-sha256 <hex>]')
  process.exit(2)
}
const root = resolve(valueAfter('--root') ?? '.')
const pinned = args.includes('--expect-manifest-sha256')
const expected = valueAfter('--expect-manifest-sha256')
if (pinned && !/^[a-f0-9]{64}$/.test(expected ?? '')) {
  console.error('evidence-verify: --expect-manifest-sha256 needs 64 lowercase hex characters')
  process.exit(2)
}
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
