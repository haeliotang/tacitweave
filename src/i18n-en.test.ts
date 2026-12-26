// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')

it('every Chinese source string has an English entry', () => {
  const known = new Set([...read('./i18n-en.ts').matchAll(/^ {2}'((?:[^'\\]|\\.)*)':/gm)].map(match => match[1]))
  const used = new Set<string>()
  for (const name of readdirSync(new URL('.', import.meta.url)).filter(name => /\.tsx?$/.test(name) && !/\.test\.|\.test-helper\.|^i18n/.test(name))) {
    for (const match of read(`./${name}`).matchAll(/\bt\('((?:[^'\\]|\\.)*)'\)/g)) used.add(match[1])
  }
  // Files whose texts reach t() through tables.
  for (const name of ['app-lock-view.tsx', 'store-messages.ts', 'local-data-panel.tsx']) {
    for (const match of read(`./${name}`).matchAll(/'([^'\n]*[\u4e00-\u9fff][^'\n]*)'/g)) used.add(match[1])
  }
  expect(used.size).toBeGreaterThan(300)
  expect([...used].filter(text => !known.has(text))).toEqual([])
})
