// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { base64ToBytes, bytesToBase64, equalBytes, utf8 } from './encoding'
import { CryptoError } from './errors'
import { hkdf, hmacSha256, randomBytes } from './provider'

/**
 * Device bridge protocol, shared by the client and scripts/bci3-bridge.ts:
 *
 *   client -> bridge  client-hello  { protocol, nonce }
 *   bridge -> client  bridge-proof  { protocol, nonce, proof }
 *   client -> bridge  client-proof  { proof }
 *   bridge -> client  frame         { seq, data, mac }   seq counts up from 0
 *
 * The token never travels. Frames are authenticated, not encrypted.
 */
export const bridgeProtocol = 'tacitweave-bridge-2'

/** The port and path the client dialled; the bridge uses the ones it serves. */
export interface BridgeEndpoint { port: number; path: string }

export interface BridgeSession {
  bridgeProof: string
  clientProof: string
  frameKey: Uint8Array
}

const context = (label: string, ...fields: Array<string | number>) => utf8(JSON.stringify([bridgeProtocol, label, ...fields]))

export const createBridgeNonce = () => bytesToBase64(randomBytes(32))

export const createBridgeToken = () => bytesToBase64(randomBytes(32)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** Only a full 256-bit token is accepted: base64url, no padding. */
export function parseBridgeToken(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) throw new CryptoError('policy', 'bridge_token')
  return base64ToBytes(`${text.replace(/-/g, '+').replace(/_/g, '/')}=`, 32)
}

export async function deriveBridgeSession(token: Uint8Array, clientNonce: string, bridgeNonce: string, endpoint: BridgeEndpoint): Promise<BridgeSession> {
  if (token.length !== 32) throw new CryptoError('policy', 'bridge_token')
  const salt = new Uint8Array(64)
  salt.set(base64ToBytes(clientNonce, 32))
  salt.set(base64ToBytes(bridgeNonce, 32), 32)
  if (clientNonce === bridgeNonce) throw new CryptoError('corrupt', 'reflected_nonce')
  const key = (label: string) => hkdf('SHA-256', token, salt, context(label))
  const prove = async (role: 'bridge' | 'client') =>
    bytesToBase64(await hmacSha256(await key(`${role}-proof-key`), context(`${role}-proof`, endpoint.port, endpoint.path, clientNonce, bridgeNonce)))
  const [bridgeProof, clientProof, frameKey] = await Promise.all([prove('bridge'), prove('client'), key('bridge-frame-key')])
  return { bridgeProof, clientProof, frameKey }
}

export function proofMatches(expected: string, received: string): boolean {
  return equalBytes(base64ToBytes(expected, 32), base64ToBytes(received, 32))
}

const frameMac = (key: Uint8Array, seq: number, data: string) => hmacSha256(key, context('bridge-frame', seq, data))

export async function sealFrame(key: Uint8Array, seq: number, data: string): Promise<string> {
  return JSON.stringify({ type: 'frame', seq, data, mac: bytesToBase64(await frameMac(key, seq, data)) })
}

/** Returns the data only if the MAC is valid and the frame is exactly the next one. */
export async function openFrame(key: Uint8Array, expectedSeq: number, raw: string): Promise<string> {
  const { seq, data, mac } = readMessage(raw, 'frame', { seq: 'number', data: 'string', mac: 'string' })
  if (seq !== expectedSeq) throw new CryptoError('corrupt', 'sequence')
  if (!equalBytes(await frameMac(key, expectedSeq, data), base64ToBytes(mac, 32))) throw new CryptoError('corrupt', 'authentication')
  return data
}

type Shape = Record<string, 'string' | 'number'>
type Message<S extends Shape> = { [K in keyof S]: S[K] extends 'number' ? number : string }

/** Accepts one message type with exactly the listed fields. */
export function readMessage<const S extends Shape>(raw: string, type: string, shape: S): Message<S> {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw new CryptoError('corrupt', 'json') }
  if (!value || typeof value !== 'object' || (value as { type?: unknown }).type !== type) throw new CryptoError('corrupt', 'message_type')
  const fields = Object.entries(shape)
  if (Object.keys(value).length !== fields.length + 1 || fields.some(([name, kind]) => typeof (value as Record<string, unknown>)[name] !== kind)) throw new CryptoError('corrupt', 'message_shape')
  return value as Message<S>
}
