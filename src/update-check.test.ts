// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compareReleaseVersion, fetchLatestRelease } from './update-check'

const release = (value: unknown, status = 200) => fetchLatestRelease(async () => new Response(JSON.stringify(value), { status }))
afterEach(() => { vi.useRealTimers() })

describe('update check', () => {
  it('compares semantic release versions', () => {
    expect(compareReleaseVersion('0.1.0', 'v0.2.0')).toBe('available')
    expect(compareReleaseVersion('0.2.0', 'v0.2.0')).toBe('current')
    expect(compareReleaseVersion('0.3.0', 'v0.2.1')).toBe('current')
    expect(compareReleaseVersion('0.2.0-rc.1', 'v0.2.0')).toBe('available')
    expect(compareReleaseVersion('0.2.0', 'v0.2.0-rc.1')).toBe('current')
    expect(compareReleaseVersion('dev', 'v0.2.0')).toBe('unknown')
  })

  it('builds the link from the tag and ignores the one in the response', async () => {
    expect(await release({ tag_name: 'v0.2.0', html_url: 'https://example.test/release' })).toEqual({ tagName: 'v0.2.0', url: 'https://github.com/haeliotang/tacitweave/releases/tag/v0.2.0' })
  })

  it('rejects bad responses and tags', async () => {
    await expect(release({}, 500)).rejects.toThrow('github_release_500')
    for (const tag of ['v0.2.0/../../../evil', 'v0.2', 'v0.2.0 ', 'v0.2.0\n', 'v0.2.0-<b>', 7, undefined]) await expect(release({ tag_name: tag })).rejects.toThrow('invalid_release_payload')
    await expect(release(null)).rejects.toThrow('invalid_release_payload')
    await expect(release({ tag_name: 'v0.2.0', body: 'x'.repeat(1_000_001) })).rejects.toThrow('invalid_release_payload')
  })

  it('gives up after ten seconds', async () => {
    vi.useFakeTimers()
    const result = expect(fetchLatestRelease((_url, init) => new Promise((_resolve, reject) => { init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))) }))).rejects.toThrow('aborted')
    await vi.advanceTimersByTimeAsync(10_000)
    await result
  })
})
