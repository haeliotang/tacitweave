// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'

// The Tauri command line creates the throwaway keys and signatures, so this
// checks our reader against the real signer.
const base = mkdtempSync(join(tmpdir(), 'tacitweave-updater-'))
const file = (name: string) => join(base, name)
const node = (...args: string[]) => spawnSync(process.execPath, args, { encoding: 'utf8' })
const tauri = 'node_modules/@tauri-apps/cli/tauri.js'
const make = (options: Record<string, string> = {}) => {
  rmSync(file('latest.json'), { force: true })
  const values = { version: '0.2.0', tag: 'v0.2.0', repo: 'owner/repo', 'public-key': file('one.pub'), platform: `windows-x86_64=${file('App.exe.sig')}`, out: file('latest.json'), ...options }
  return node('scripts/make-updater-manifest.mjs', ...Object.entries(values).flatMap(([key, value]) => [`--${key}`, value]))
}

beforeAll(() => {
  for (const name of ['one', 'two']) expect(node(tauri, 'signer', 'generate', '--ci', '-p', '', '-w', file(name)).status).toBe(0)
  writeFileSync(file('App.exe'), 'synthetic installer')
  expect(node(tauri, 'signer', 'sign', '-f', file('one'), '-p', '', '--app-version', '0.2.0', file('App.exe')).status).toBe(0)
}, 30_000)
afterAll(() => rmSync(base, { recursive: true, force: true }))

it('writes a manifest for a correctly signed artifact', () => {
  expect(make().status).toBe(0)
  expect(JSON.parse(readFileSync(file('latest.json'), 'utf8')).platforms['windows-x86_64'].url).toBe('https://github.com/owner/repo/releases/download/v0.2.0/App.exe')
})

it('writes nothing for a wrong tag, key, file or content', () => {
  const rejects = (message: RegExp, options?: Record<string, string>) => {
    const result = make(options)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(message)
    expect(existsSync(file('latest.json'))).toBe(false)
  }
  rejects(/does not match version/, { tag: 'v0.1.0' })
  rejects(/not bound to version 0.3.0/, { version: '0.3.0', tag: 'v0.3.0' })
  rejects(/another updater key/, { 'public-key': file('two.pub') })
  writeFileSync(file('App.exe'), 'synthetic installeR')
  rejects(/is not valid/)
  writeFileSync(file('App.exe'), 'synthetic installer')
  renameSync(file('App.exe'), file('Older.exe'))
  renameSync(file('App.exe.sig'), file('Older.exe.sig'))
  rejects(/for another file/, { platform: `windows-x86_64=${file('Older.exe.sig')}` })
})
