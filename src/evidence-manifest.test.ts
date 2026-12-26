// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EVIDENCE_MANIFEST_VERSION, validateEvidenceManifest, verifyEvidenceManifest, type EvidenceManifest } from './evidence-manifest'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

function entry(path: string, text: string) {
  return { path, sha256: digest(text), bytes: Buffer.byteLength(text) }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'evidence-manifest-'))
  dirs.push(root)
  const source = 'synthetic source\n'
  const canonical = '{"version":"lsm0-public-session-v1"}\n'
  const report = 'report\n'
  await writeFile(join(root, 'source.csv'), source)
  await writeFile(join(root, 'canonical.jsonl'), canonical)
  await writeFile(join(root, 'report.md'), report)
  const manifest: EvidenceManifest = {
    version: EVIDENCE_MANIFEST_VERSION,
    bundleId: 'test-bundle',
    createdAt: '2026-11-13T00:00:00.000Z',
    dataset: { name: 'synthetic', doi: '10.0000/test', license: 'CC0-1.0', sourceFiles: [entry('source.csv', source)] },
    adapter: { name: 'test-adapter', version: 'v1' },
    canonical: { ...entry('canonical.jsonl', canonical), sessions: 1, participants: 1 },
    analysis: { command: 'pnpm test', feature: 'x', outcome: 'y', exclusions: [], scriptVersion: 'v1' },
    reports: [entry('report.md', report)],
    limitations: ['synthetic fixture only'],
  }
  return { root, manifest }
}

describe('evidence manifest', () => {
  it('accepts a complete manifest with matching files', async () => {
    const { root, manifest } = await fixture()
    expect(validateEvidenceManifest(manifest)).toEqual({ ok: true, issues: [] })
    expect(await verifyEvidenceManifest(manifest, root)).toEqual({ ok: true, issues: [] })
  })

  it('detects a tampered canonical file', async () => {
    const { root, manifest } = await fixture()
    await writeFile(join(root, 'canonical.jsonl'), 'tampered\n')
    const result = await verifyEvidenceManifest(manifest, root)
    expect(result.ok).toBe(false)
    expect(result.issues.some(issue => issue.code === 'size_mismatch' || issue.code === 'hash_mismatch')).toBe(true)
  })

  it('rejects symbolic links, for a file and for a directory on the way to it', async () => {
    const { root, manifest } = await fixture()
    const outside = await mkdtemp(join(tmpdir(), 'evidence-outside-'))
    dirs.push(outside)
    await rename(join(root, 'report.md'), join(outside, 'report.md'))
    await symlink(join(outside, 'report.md'), join(root, 'report.md'))
    expect((await verifyEvidenceManifest(manifest, root)).issues).toMatchObject([{ code: 'symlink', path: 'report.md' }])
    await symlink(outside, join(root, 'linked'))
    const linked = { ...manifest, reports: [{ ...manifest.reports[0], path: 'linked/report.md' }] }
    expect((await verifyEvidenceManifest(linked, root)).issues).toMatchObject([{ code: 'symlink' }])
    await mkdir(join(root, 'nested'))
    await writeFile(join(root, 'nested', 'report.md'), 'report\n')
    expect((await verifyEvidenceManifest({ ...manifest, reports: [{ ...manifest.reports[0], path: 'nested/report.md' }] }, root)).ok).toBe(true)
  })

  it('compares the manifest with a pinned SHA-256 and does not claim more than it checked', async () => {
    const { root, manifest } = await fixture()
    const path = join(root, 'manifest.json')
    const text = JSON.stringify(manifest)
    await writeFile(path, text)
    const run = (...extra: string[]) => spawnSync(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), 'scripts/evidence-verify.ts', '--manifest', path, '--root', root, ...extra], { encoding: 'utf8' })
    const plain = run()
    expect(plain.status).toBe(0)
    expect(plain.stdout).toMatch(/files match manifest/)
    expect(plain.stdout).toMatch(/was not compared/)
    expect(run('--expect-manifest-sha256', digest(text)).stdout).toMatch(/has the expected SHA-256/)
    expect(run('--expect-manifest-sha256', digest('other')).status).toBe(1)
    expect(run('--expect-manifest-sha256').status).toBe(2)
    // A misspelled or empty pin must not turn the check off.
    expect(run(`--expect-manifest-sha256=${digest(text)}`).status).toBe(0)
    expect(run(`--expect-manifest-sha256=${digest('other')}`).status).toBe(1)
    for (const wrong of [['--expected-manifest-sha256', digest(text)], [`--expect-manifest-sha=${digest(text)}`], ['--expect-manifest-sha256='], [digest(text)]]) {
      const result = run(...wrong)
      expect(result.status, wrong[0]).toBe(2)
      expect(result.stdout).toBe('')
    }
  }, 60_000)

  it.each(['case', 'qol'])('the %s bundle document pins the manifest hash that it records', async name => {
    const guide = await readFile(`docs/research/${name}-evidence-bundle.md`, 'utf8')
    const recorded = /^manifest\.json\s+(?:SHA-256 )?([0-9a-f]{64})$/m.exec(guide)![1]
    expect(guide).toContain(`--expect-manifest-sha256 ${recorded}`)
  })

  it('requires explicit limitations and reject path traversal', async () => {
    const { manifest } = await fixture()
    expect(validateEvidenceManifest({ ...manifest, limitations: [] }).issues.some(issue => issue.code === 'missing_limitation')).toBe(true)
    expect(validateEvidenceManifest({ ...manifest, canonical: { ...manifest.canonical, path: '../escape' } }).issues.some(issue => issue.code === 'invalid_path')).toBe(true)
  })

  it('requires positive canonical counts and source files', async () => {
    const { manifest } = await fixture()
    expect(validateEvidenceManifest({ ...manifest, canonical: { ...manifest.canonical, sessions: 0 } }).issues.some(issue => issue.code === 'invalid_counts')).toBe(true)
    expect(validateEvidenceManifest({ ...manifest, dataset: { ...manifest.dataset, sourceFiles: [] } }).issues.some(issue => issue.code === 'missing_source')).toBe(true)
  })
})
