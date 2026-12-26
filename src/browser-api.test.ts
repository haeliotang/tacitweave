// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

// The macOS WebView implements neither browser dialogs nor download links:
// confirm() returns false and a blob link does nothing, both without an error.
const forbidden = /(?<![\w$.])(?:(?:window|globalThis|self)\s*\??\.\s*)?(?:confirm|prompt|alert)\s*(?:\?\.)?\(|createObjectURL/

const source = new URL('.', import.meta.url)
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

it('uses in-app dialogs, and one function for every export', () => {
  for (const sample of ["if (confirm('x')) y()", 'window.alert(1)', 'globalThis.prompt(1)', 'URL.createObjectURL(blob)']) expect(sample).toMatch(forbidden)
  for (const sample of ["ask({ confirm: t('x') })", 'dialog.confirm(1)', 'requestPrompt(1)']) expect(sample).not.toMatch(forbidden)
  const files = (readdirSync(source, { recursive: true }) as string[]).filter(name => /\.tsx?$/.test(name) && !/\.test\.|\.test-helper\./.test(name))
  expect(files.length).toBeGreaterThan(80)
  expect(files.filter(name => forbidden.test(withoutComments(readFileSync(new URL(name, source), 'utf8'))))).toEqual(['export-file.ts'])
})
