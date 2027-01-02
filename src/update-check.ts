// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
export interface ReleaseInfo {
  tagName: string
  url: string
}

const repository = 'haeliotang/tacitweave'
const releaseApi = `https://api.github.com/repos/${repository}/releases/latest`
const timeoutMs = 10_000
const maxResponseCharacters = 1_000_000

function parseVersion(value: string) {
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9A-Za-z.-]{1,40})?$/.exec(value)
  return match && { numbers: match.slice(1, 4).map(Number), prerelease: match[4] !== undefined }
}

export function compareReleaseVersion(current: string, latestTag: string): 'current' | 'available' | 'unknown' {
  const left = parseVersion(current)
  const right = parseVersion(latestTag)
  if (!left || !right) return 'unknown'
  for (let index = 0; index < 3; index += 1) {
    if (right.numbers[index] !== left.numbers[index]) return right.numbers[index] > left.numbers[index] ? 'available' : 'current'
  }
  return left.prerelease && !right.prerelease ? 'available' : 'current'
}

/** Uses only the tag from the response; the link always points to this project's releases. */
export async function fetchLatestRelease(fetcher: typeof fetch = fetch): Promise<ReleaseInfo> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetcher(releaseApi, { headers: { Accept: 'application/vnd.github+json' }, signal: controller.signal })
    if (!response.ok) throw new Error(`github_release_${response.status}`)
    const text = await response.text()
    if (text.length > maxResponseCharacters) throw new Error('invalid_release_payload')
    const tagName = (JSON.parse(text) as { tag_name?: unknown } | null)?.tag_name
    if (typeof tagName !== 'string' || !parseVersion(tagName)) throw new Error('invalid_release_payload')
    return { tagName, url: `https://github.com/${repository}/releases/tag/${tagName}` }
  } finally { clearTimeout(timer) }
}
