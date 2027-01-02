// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { createMotif, exportMotifs, isMotifEntry, motifDisplayName } from './motif-journal'
import type { SomaticCapture } from './somatic'
import { grantLocalSignalConsent, voiceTraceFromSamples } from './somatic-signal'

const capture: SomaticCapture = { region: 'chest', sensation: 'pressure', intensity: 4, breath: 'held', fragments: ['wet-corridor'] }

describe('local motif journal', () => {
  it('creates user-named entries that survive JSON', () => {
    const entry = createMotif({ name: '胸口的旧门', capture, now: '2026-11-01T00:00:00Z' })
    expect(entry).toMatchObject({ version: 'motif-v1', name: '胸口的旧门', capture })
    expect(isMotifEntry(JSON.parse(JSON.stringify(entry)))).toBe(true)
    expect(motifDisplayName(entry)).toBe('胸口的旧门')
  })

  it('trims names and uses an unnamed fallback', () => {
    const unnamed = createMotif({ name: '   ', capture })
    expect(unnamed.name).toBe('')
    expect(motifDisplayName(unnamed)).toBe('未命名')
    expect(createMotif({ name: 'x'.repeat(80), capture }).name).toHaveLength(60)
  })

  it('does not cut a character in half', () => {
    const { name } = createMotif({ name: `${'x'.repeat(59)}\u{1F30A}`, capture })
    expect(name).toBe('x'.repeat(59))
  })

  it('rejects malformed entries', () => {
    expect(isMotifEntry({ version: 'motif-v1' })).toBe(false)
  })

  it('keeps optional local signal summaries with consent', () => {
    const signals = { consent: grantLocalSignalConsent('2026-11-01T00:00:00Z'), voice: voiceTraceFromSamples([0.1, 0.2, 0.05], 8, 10) }
    const entry = createMotif({ name: '带声音', capture, signals })
    expect(entry.signals?.voice?.version).toBe('voice-v1')
    expect(entry.signals?.consent.localOnly).toBe(true)
    expect(isMotifEntry(entry)).toBe(true)
  })

  it('keeps optional derived symbolic parameters with the motif', () => {
    const entry = createMotif({ name: '符号', capture, symbolic: { format: 'encounter', motifs: ['door', 'corridor'], figure: 'shadow' } })
    expect(entry.symbolic).toEqual({ format: 'encounter', motifs: ['door', 'corridor'], figure: 'shadow' })
    expect(isMotifEntry(entry)).toBe(true)
    expect(JSON.stringify(entry)).not.toMatch(/diagnos|interpretation|score/i)
  })

  it('exports a portable local JSON record without interpretation', () => {
    const exported = JSON.parse(exportMotifs([createMotif({ name: '雨', capture, now: '2026-11-01T00:00:00Z' })]))
    expect(exported).toMatchObject({ version: 'motif-export-v1', entries: [{ name: '雨' }] })
    expect(JSON.stringify(exported)).not.toMatch(/diagnos|interpretation|score/i)
  })
})
