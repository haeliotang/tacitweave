// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isTauriRuntime, writeExport } from './host'

/**
 * The only way a file leaves the app. The desktop WebView ignores download
 * links, so the host writes to the Downloads folder and returns the path;
 * the browser returns null because it does not say where the file went.
 */
export async function exportFile(name: string, contents: string): Promise<string | null> {
  if (isTauriRuntime()) return writeExport(name, contents)
  const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return null
}
