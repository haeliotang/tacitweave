// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * wrong_secret - the passphrase or recovery key does not match a well-formed envelope
 * corrupt      - the envelope is recognised but malformed, or fails authentication
 * unsupported  - a format, version or suite this build does not know; never overwrite it
 * policy       - the suite or parameters are known but not allowed for this operation
 * weak_secret  - a new passphrase does not meet the minimum
 * rng_failure  - the random source failed; nothing may be encrypted
 */
export type CryptoErrorCode = 'wrong_secret' | 'corrupt' | 'unsupported' | 'policy' | 'weak_secret' | 'rng_failure'

export class CryptoError extends Error {
  constructor(readonly code: CryptoErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'CryptoError'
  }
}
