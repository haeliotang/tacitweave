// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { addCaptureProvenance, removeCaptureProvenance } from './capture-ledger'
import type { CaptureProvenance } from './capture'

const capture = (id: string, createdAt: string): CaptureProvenance => ({
  version: 'capture-v1',
  captureId: id,
  rendererKind: 'captured',
  mimeType: 'video/mp4',
  durationSec: 75,
  sha256: 'a'.repeat(64),
  synthId: false,
  createdAt,
})

describe('capture provenance ledger', () => {
  it('deduplicates and keeps newest provenance', () => {
    const next = addCaptureProvenance([capture('a', '2026-11-01T00:00:00Z')], capture('a', '2026-11-02T00:00:00Z'))
    expect(next).toHaveLength(1)
    expect(next[0].createdAt).toBe('2026-11-02T00:00:00Z')
    expect(removeCaptureProvenance(next, 'a')).toEqual([])
  })

  it('keeps every capture', () => {
    let entries: CaptureProvenance[] = []
    for (let index = 0; index < 150; index += 1) entries = addCaptureProvenance(entries, capture(`c${index}`, '2026-11-01T00:00:00Z'))
    expect(entries).toHaveLength(150)
  })
})
