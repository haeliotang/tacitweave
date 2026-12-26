// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import { grantCloudConsent } from '../consent'
import { innerPlan } from '../inner'
import { GenieConsentRequiredError, GenieNotConfiguredError, notConfiguredGenieClient, type GenieConsent, type GenieSessionRequest } from './client'
import { genieReadiness, readGenieConfig } from './config'

describe('Genie adapter readiness', () => {
  it('stays unconfigured until all adapter fields exist', () => {
    expect(readGenieConfig({})).toBeNull()
    expect(genieReadiness({ GENIE_API_KEY: 'placeholder' })).toMatchObject({ configured: false })
    expect(genieReadiness({}).reason).toMatch(/API/)
    expect(readGenieConfig({ GENIE_API_KEY: 'key', GENIE_BASE_URL: 'not-a-url', GENIE_MODEL_ID: 'genie-4' })).toBeNull()
  })

  it('accepts https addresses only', () => {
    for (const GENIE_BASE_URL of ['http://example.invalid', 'https://user:secret@example.invalid', 'file:///tmp/x']) {
      expect(readGenieConfig({ GENIE_API_KEY: 'key', GENIE_BASE_URL, GENIE_MODEL_ID: 'genie-4' })).toBeNull()
    }
  })

  it('reads a complete configuration without contacting a network', () => {
    expect(readGenieConfig({ GENIE_API_KEY: 'key', GENIE_BASE_URL: 'https://example.invalid', GENIE_MODEL_ID: 'genie-4' })).toEqual({
      apiKey: 'key', baseUrl: 'https://example.invalid', modelId: 'genie-4',
    })
    expect(genieReadiness({ GENIE_API_KEY: 'key', GENIE_BASE_URL: 'https://example.invalid', GENIE_MODEL_ID: 'genie-4' })).toMatchObject({ configured: true })
  })

  it('requires consent that covers every field sent and names the recipient', async () => {
    const recipient = 'https://example.invalid'
    const plan = innerPlan({ fragment: '一条走廊尽头有一扇门' })
    const consent = (fields: GenieConsent['fields']): GenieConsent => ({ ...grantCloudConsent('2026-11-01T00:00:00Z'), recipient, fields })
    const create = (request: Partial<GenieSessionRequest>) => notConfiguredGenieClient().createSession({ recipient, plan, ...request })
    await expect(create({})).rejects.toBeInstanceOf(GenieConsentRequiredError)
    await expect(create({ consent: consent([]) })).rejects.toBeInstanceOf(GenieConsentRequiredError)
    await expect(create({ consent: consent(['plan']), referenceFrameUrl: '/private/frame.jpg' })).rejects.toBeInstanceOf(GenieConsentRequiredError)
    await expect(create({ consent: consent(['plan']), recipient: 'https://other.invalid' })).rejects.toBeInstanceOf(GenieConsentRequiredError)
    await expect(create({ consent: { ...consent(['plan']), recipient: 'http://example.invalid' }, recipient: 'http://example.invalid' })).rejects.toThrow('genie_https_required')
    await expect(create({ consent: consent(['plan']) })).rejects.toBeInstanceOf(GenieNotConfiguredError)
    await expect(create({ consent: consent(['plan', 'referenceFrameUrl']), referenceFrameUrl: '/private/frame.jpg' })).rejects.toBeInstanceOf(GenieNotConfiguredError)
  })
})
