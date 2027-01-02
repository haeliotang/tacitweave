// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { isCloudConsentRecord, type CloudConsentRecord } from '../consent'
import type { InnerPlan } from '../inner'
import type { WorldRenderSession } from '../world-renderer'
import { isSecureGenieUrl } from './config'

/** Everything a request can send; consent names each field that is present. */
export type GenieRequestField = 'plan' | 'referenceFrameUrl'

export interface GenieConsent extends CloudConsentRecord {
  recipient: string
  fields: GenieRequestField[]
}

export interface GenieSessionRequest {
  /** Address the request is sent to; must be the one the consent names. */
  recipient: string
  /** Derived from the user's own words, so it needs consent like any reference. */
  plan: InnerPlan
  referenceFrameUrl?: string
  consent?: GenieConsent
}

export interface GenieClient {
  createSession(request: GenieSessionRequest): Promise<WorldRenderSession>
}

export class GenieNotConfiguredError extends Error {}
export class GenieConsentRequiredError extends Error {}

export function assertGenieRequestAllowed(request: GenieSessionRequest) {
  if (!isSecureGenieUrl(request.recipient)) throw new Error('genie_https_required')
  const { consent } = request
  const sent: GenieRequestField[] = request.referenceFrameUrl === undefined ? ['plan'] : ['plan', 'referenceFrameUrl']
  if (!consent || !isCloudConsentRecord(consent) || consent.recipient !== request.recipient || !sent.every(field => consent.fields?.includes(field))) {
    throw new GenieConsentRequiredError('request_requires_explicit_consent')
  }
}

/** Placeholder client used until the real API access and adapter are available. */
export function notConfiguredGenieClient(): GenieClient {
  return {
    async createSession(request) {
      assertGenieRequestAllowed(request)
      throw new GenieNotConfiguredError('genie_not_configured')
    },
  }
}
