// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'

const root = join(process.cwd(), 'dist')
const mainBudgetBytes = 320_000
const html = await readFile(join(root, 'index.html'), 'utf8')
const assets = await readdir(join(root, 'assets'))
const scene = assets.find(name => name.startsWith('scene-') && name.endsWith('.js'))
const tags = html.match(/<(?:script|link)\b[^>]*>/g) ?? []
const attribute = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1]
const entry = tags.filter(tag => tag.startsWith('<script')).map(tag => attribute(tag, 'src')).find(src => src?.endsWith('.js'))
const main = entry ? basename(entry) : undefined
// Preloaded chunks are startup cost too, so moving code into one must not hide it from the budget.
const preloaded = tags.filter(tag => attribute(tag, 'rel') === 'modulepreload').map(tag => basename(attribute(tag, 'href') ?? '')).filter(Boolean)
if (!main) {
  process.stderr.write('missing main bundle; run pnpm build\n')
  process.exit(1)
}
const sizes = await Promise.all([main, ...preloaded].map(async name => (await stat(join(root, 'assets', name))).size))
const mainBytes = sizes.reduce((total, size) => total + size, 0)
const scenePreloaded = scene ? html.includes(scene) : false
const problems: string[] = []
if (scenePreloaded) problems.push(`scene chunk must not be preloaded: ${scene}`)
if (mainBytes > mainBudgetBytes) problems.push(`main bundle (entry + preloads) ${mainBytes}B exceeds ${mainBudgetBytes}B budget`)
const report = { main, preloaded, mainBytes, mainBudgetBytes, scene: scene ?? null, scenePreloaded, ok: problems.length === 0, problems }
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
process.exit(problems.length ? 1 : 0)
