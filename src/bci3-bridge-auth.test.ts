// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHmac, hkdfSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createBridgeNonce, createBridgeToken, deriveBridgeSession, openFrame, parseBridgeToken, proofMatches, readMessage, sealFrame } from './crypto/bridge-auth'

// Synthetic: token bytes 0..31, client nonce 32..63, bridge nonce 64..95.
const sequence = (start: number) => Buffer.from(Array.from({ length: 32 }, (_, index) => start + index))
const tokenText = sequence(0).toString('base64url')
const token = parseBridgeToken(tokenText)
const clientNonce = sequence(32).toString('base64')
const bridgeNonce = sequence(64).toString('base64')
const endpoint = { port: 8765, path: '/bci' }

const vector = {
  bridgeProof: '68H8waEDh2rwzS6V/fXiFQOwjTCApTVGYN1AO3Vxe5A=',
  clientProof: 'WlJ/FrwF0A4JpmudQ+FixRiZmvjl4P0+Y8W5L6XC6zQ=',
  frame: 'HorwNeWetQy1xC6ZbwNCk65picghXgjNcYzCIbgbPWg=',
}

/** Written against the protocol text with node:crypto only; shares no code with bridge-auth.ts. */
function reference() {
  const salt = Buffer.concat([sequence(32), sequence(64)])
  const key = (label: string) => Buffer.from(hkdfSync('sha256', sequence(0), salt, `["tacitweave-bridge-2","${label}"]`, 32))
  const mac = (secret: Buffer, text: string) => createHmac('sha256', secret).update(text, 'utf8').digest('base64')
  const transcript = `8765,"/bci","${clientNonce}","${bridgeNonce}"]`
  return {
    bridgeProof: mac(key('bridge-proof-key'), `["tacitweave-bridge-2","bridge-proof",${transcript}`),
    clientProof: mac(key('client-proof-key'), `["tacitweave-bridge-2","client-proof",${transcript}`),
    frame: mac(key('bridge-frame-key'), '["tacitweave-bridge-2","bridge-frame",3,"{\\"value\\":\\"心率\\"}"]'),
  }
}

describe('bridge protocol', () => {
  it('matches a fixed vector and an independent node:crypto computation', async () => {
    const session = await deriveBridgeSession(token, clientNonce, bridgeNonce, endpoint)
    const frame = JSON.parse(await sealFrame(session.frameKey, 3, '{"value":"心率"}'))
    const actual = { bridgeProof: session.bridgeProof, clientProof: session.clientProof, frame: frame.mac }
    expect(actual).toEqual(reference())
    expect(actual).toEqual(vector)
  })

  it('binds the token, both nonces, the port, the path and the role', async () => {
    const base = await deriveBridgeSession(token, clientNonce, bridgeNonce, endpoint)
    const others = await Promise.all([
      deriveBridgeSession(parseBridgeToken(createBridgeToken()), clientNonce, bridgeNonce, endpoint),
      deriveBridgeSession(token, createBridgeNonce(), bridgeNonce, endpoint),
      deriveBridgeSession(token, clientNonce, createBridgeNonce(), endpoint),
      deriveBridgeSession(token, bridgeNonce, clientNonce, endpoint),
      deriveBridgeSession(token, clientNonce, bridgeNonce, { ...endpoint, port: 8766 }),
      deriveBridgeSession(token, clientNonce, bridgeNonce, { ...endpoint, path: '/' }),
    ])
    const proofs = [base, ...others].flatMap(session => [session.bridgeProof, session.clientProof])
    expect(new Set(proofs).size).toBe(proofs.length)
    expect(proofMatches(base.bridgeProof, base.clientProof)).toBe(false)
    await expect(deriveBridgeSession(token, clientNonce, clientNonce, endpoint)).rejects.toThrow('reflected_nonce')
  })

  it('accepts only full-length tokens', () => {
    expect(parseBridgeToken(createBridgeToken())).toHaveLength(32)
    for (const bad of ['', 'local-dev-token', tokenText.slice(1), `${tokenText}=`, ` ${tokenText}`, `${tokenText.slice(0, -1)}9`]) expect(() => parseBridgeToken(bad)).toThrow()
  })

  it('opens only the exact next frame', async () => {
    const { frameKey } = await deriveBridgeSession(token, clientNonce, bridgeNonce, endpoint)
    const other = await deriveBridgeSession(token, createBridgeNonce(), bridgeNonce, endpoint)
    const frame = await sealFrame(frameKey, 1, '{"a":1}')
    await expect(openFrame(frameKey, 1, frame)).resolves.toBe('{"a":1}')
    await expect(openFrame(frameKey, 0, frame)).rejects.toThrow('sequence')
    await expect(openFrame(frameKey, 2, frame)).rejects.toThrow('sequence')
    await expect(openFrame(other.frameKey, 1, frame)).rejects.toThrow('authentication')
    for (const change of [{ data: '{"a":2}' }, { mac: createBridgeNonce() }]) await expect(openFrame(frameKey, 1, JSON.stringify({ ...JSON.parse(frame), ...change }))).rejects.toThrow('authentication')
    await expect(openFrame(frameKey, 2, JSON.stringify({ ...JSON.parse(frame), seq: 2 }))).rejects.toThrow('authentication')
  })

  it('refuses unknown types and unexpected shapes', () => {
    const shape = { proof: 'string' } as const
    expect(readMessage('{"type":"client-proof","proof":"x"}', 'client-proof', shape)).toMatchObject({ proof: 'x' })
    for (const raw of ['', 'null', '[]', '{"type":"hello","proof":"x"}', '{"type":"client-proof"}', '{"type":"client-proof","proof":1}', '{"type":"client-proof","proof":"x","extra":1}']) expect(() => readMessage(raw, 'client-proof', shape)).toThrow()
  })
})
