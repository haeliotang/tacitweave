// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { CryptoError } from './errors'

/**
 * The only place that decides which algorithms may be used. Envelopes name a
 * suite, but the name is looked up here: stored data can never select an
 * algorithm, or parameters, that this policy does not allow.
 */
export type SuiteStatus = 'approved' | 'decrypt-only' | 'forbidden'

export interface Argon2idParameters { memoryKiB: number; passes: number; lanes: number }

export interface CipherSuite {
  id: string
  status: SuiteStatus
  aead: 'AES-256-GCM'
  /** Hash used by HKDF and by the slot digest. */
  hash: 'SHA-256' | 'SHA-512'
  passwordKdf: 'argon2id'
  /** Cost used for new data. */
  defaults: Argon2idParameters
  /** Costs accepted from stored data: below is a downgrade, above is a denial of service. */
  accepted: { min: Argon2idParameters; max: Argon2idParameters }
}

export interface CryptoPolicy {
  version: number
  defaultSuite: string
  suites: readonly CipherSuite[]
  maxPlaintextBytes: number
}

export const cryptoPolicy: CryptoPolicy = {
  version: 1,
  defaultSuite: 'TW-A256GCM-HKDFSHA256-ARGON2ID-1',
  suites: [{
    id: 'TW-A256GCM-HKDFSHA256-ARGON2ID-1',
    status: 'approved',
    aead: 'AES-256-GCM',
    hash: 'SHA-256',
    passwordKdf: 'argon2id',
    // RFC 9106 second recommended option, with one lane: the implementation is
    // single-threaded, so more lanes would only help an attacker.
    defaults: { memoryKiB: 65_536, passes: 3, lanes: 1 },
    accepted: { min: { memoryKiB: 19_456, passes: 2, lanes: 1 }, max: { memoryKiB: 262_144, passes: 8, lanes: 4 } },
  }],
  maxPlaintextBytes: 32 * 1024 * 1024,
}

export function resolveSuite(id: unknown, operation: 'encrypt' | 'decrypt', policy: CryptoPolicy = cryptoPolicy): CipherSuite {
  const suite = policy.suites.find(entry => entry.id === id)
  if (!suite) throw new CryptoError('unsupported', 'suite')
  if (suite.status === 'forbidden' || (operation === 'encrypt' && suite.status !== 'approved')) throw new CryptoError('policy', suite.id)
  return suite
}

export function assertArgon2idParameters(suite: CipherSuite, value: Argon2idParameters): void {
  const { min, max } = suite.accepted
  for (const key of ['memoryKiB', 'passes', 'lanes'] as const) {
    if (!Number.isSafeInteger(value[key])) throw new CryptoError('corrupt', key)
    if (value[key] < min[key] || value[key] > max[key]) throw new CryptoError('policy', key)
  }
}

export const passphrasePolicy = { unlockMinLength: 8, backupMinLength: 15, digitsOnlyMinLength: 12, maxLength: 256 }

/** One character for one, so that positions still match the original text. */
const foldLookalikes = (text: string) => text.replace(/[013457@$!l]/g, char => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i', l: 'i' })[char]!)

const commonWords = ['administrator', 'familiweave', 'tacitweave', 'passphrase', 'password', 'passwort', 'trustno1', 'iloveyou', 'sunshine', 'princess', 'football', 'baseball', 'starwars', 'superman', 'changeme', 'whatever', 'letmein', 'welcome', '5201314', 'monkey', 'dragon', 'shadow', 'master', 'secret', 'woaini', 'admin', 'login', 'hello', '我爱你', '密码'].map(foldLookalikes)

const keyboardRows = ['12345678901234567890', 'qwertyuiop', 'qwertzuiop', 'azertyuiop', 'asdfghjkl', 'zxcvbnm', 'abcdefghijklmnopqrstuvwxyz', '1qaz2wsx3edc4rfv5tgb6yhn7ujm']
const runs = new Set(keyboardRows.flatMap(row => [row, [...row].reverse().join('')]).map(foldLookalikes)
  .flatMap(row => Array.from({ length: row.length - 3 }, (_, index) => row.slice(index, index + 4))))

/** The text with each common word, keyboard run and repetition reduced to almost nothing. */
function withoutPatterns(text: string) {
  const plain = text.toLowerCase().replace(/[^\p{L}\p{N}@$!]/gu, '')
  const folded = foldLookalikes(plain)
  let rest = ''
  for (let at = 0; at < plain.length;) {
    let size = commonWords.find(word => folded.startsWith(word, at))?.length ?? 0
    if (!size && runs.has(folded.slice(at, at + 4))) for (size = 4; runs.has(folded.slice(at + size - 3, at + size + 1));) size += 1
    rest += size ? '*' : plain[at]
    at += size || 1
  }
  const short = rest.replace(/(.)\1{3,}|(.{2,}?)\2+/gu, '$1$2')
  return { rest: short, reason: rest.includes('*') ? 'common' : short !== rest ? 'repetitive' : null }
}

/**
 * Rejects some secrets that are cheap to guess offline. Passing does not prove
 * that a secret is strong: the word list is short and knows no personal data.
 */
export function assertNewPassphrase(value: string, purpose: 'unlock' | 'backup'): void {
  const text = normalizePassphrase(value)
  const length = [...text].length
  const minimum = purpose === 'backup' ? passphrasePolicy.backupMinLength : passphrasePolicy.unlockMinLength
  if (length < minimum) throw new CryptoError('weak_secret', 'too_short')
  if (length > passphrasePolicy.maxLength) throw new CryptoError('weak_secret', 'too_long')
  if (/^\d+$/.test(text) && length < passphrasePolicy.digitsOnlyMinLength) throw new CryptoError('weak_secret', 'digits_only')
  if (new Set(text.toLowerCase()).size < 4) throw new CryptoError('weak_secret', 'repetitive')
  const chars = [...text]
  const codes = chars.map(char => char.codePointAt(0)!)
  // Runs such as 123..., cba..., including digits that wrap from 9 to 0.
  const steps = codes.slice(1).map((code, index) => /\d/.test(chars[index]) && /\d/.test(chars[index + 1]) ? (code - codes[index] + 15) % 10 - 5 : code - codes[index])
  if (Math.abs(steps[0]) <= 1 && steps.every(step => step === steps[0])) throw new CryptoError('weak_secret', 'sequence')
  // What remains beside the patterns must be long enough to be a passphrase of its own.
  const { rest, reason } = withoutPatterns(text)
  if (reason && [...rest].length < (/^[\d*]*$/.test(rest) ? passphrasePolicy.digitsOnlyMinLength : passphrasePolicy.unlockMinLength)) throw new CryptoError('weak_secret', reason)
}

/** SP 800-63B: normalise so the same passphrase typed on another platform gives the same bytes. */
export const normalizePassphrase = (value: string) => value.normalize('NFKC')
