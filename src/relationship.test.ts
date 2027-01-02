// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { createRelationshipTrigger, exportRelationshipTriggers, isRelationshipTrigger, summarizeRelationshipTriggers } from './relationship'

const base = { role: '一个总在忙的人', situation: '对方很久没有回复', cue: '看到屏幕暗下去', region: 'chest' as const, sensation: 'tightness' as const, intensity: 4 as const, breath: 'shallow' as const, response: 'freeze' as const }

describe('relationship trigger journal', () => {
  it('creates only user-authored trigger records', () => {
    const entry = createRelationshipTrigger({ ...base, now: '2026-11-01T00:00:00Z' })
    expect(entry).toMatchObject({ version: 'relationship-trigger-v1', ...base })
    expect(isRelationshipTrigger(JSON.parse(JSON.stringify(entry)))).toBe(true)
    expect(isRelationshipTrigger({ version: 'relationship-trigger-v1' })).toBe(false)
  })

  it('trims long fields and rejects empty triggers', () => {
    expect(createRelationshipTrigger({ ...base, situation: 'x'.repeat(200), cue: '' }).situation).toHaveLength(100)
    expect(() => createRelationshipTrigger({ ...base, situation: ' ', cue: '' })).toThrow()
  })

  it('exports user-authored records without analysis fields', () => {
    const exported = JSON.parse(exportRelationshipTriggers([createRelationshipTrigger(base)]))
    expect(exported).toMatchObject({ version: 'relationship-export-v1' })
    expect(exported.entries[0]).toMatchObject(base)
    expect(JSON.stringify(exported)).not.toMatch(/attachment|diagnos|score|matching/i)
  })
})

it('describes counts of user-chosen fields without inferring causes', () => {
  const entries = [
    createRelationshipTrigger(base),
    createRelationshipTrigger({ ...base, region: 'chest', response: 'flee' }),
    createRelationshipTrigger({ ...base, region: 'stomach', response: 'freeze' }),
  ]
  const summary = summarizeRelationshipTriggers(entries)
  expect(summary.total).toBe(3)
  expect(summary.regions[0]).toMatchObject({ value: 'chest', count: 2 })
  expect(summary.responses.find(item => item.value === 'freeze')?.count).toBe(2)
  expect(JSON.stringify(summary)).not.toMatch(/because|cause|attachment|score|diagnos/i)
})
