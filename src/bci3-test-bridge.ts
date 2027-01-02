// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'
import { bridgeDefaults, bridgeUrl } from './bci3-packet'
import { bridgeProtocol, createBridgeNonce, deriveBridgeSession, parseBridgeToken, proofMatches, readMessage, sealFrame } from './crypto/bridge-auth'

/** In-process peers for tests only: an honest bridge that a test can also make misbehave. */
export async function waitFor(check: () => boolean, timeoutMs = 5000) {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

export async function listen(onConnection: (socket: WebSocket, connection: number) => void) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  let connections = 0
  server.on('connection', socket => {
    connections += 1
    onConnection(socket, connections)
  })
  const { port } = server.address() as AddressInfo
  return {
    port,
    url: bridgeUrl(port),
    get connections() { return connections },
    close: () => new Promise<void>(resolve => {
      for (const socket of server.clients) socket.terminate()
      server.close(() => resolve())
    }),
  }
}

export const testHello = { type: 'hello', origin: 'unknown', sampleRateHz: 1 }

/** Speaks the bridge side honestly, then hands over the frame key. */
export function serveHandshake(socket: WebSocket, tokenText: string, port: number, ready: (frameKey: Uint8Array) => Promise<void>) {
  let session: Awaited<ReturnType<typeof deriveBridgeSession>> | null = null
  socket.on('message', async raw => {
    if (!session) {
      const { nonce } = readMessage(String(raw), 'client-hello', { protocol: 'string', nonce: 'string' })
      const bridgeNonce = createBridgeNonce()
      session = await deriveBridgeSession(parseBridgeToken(tokenText), nonce, bridgeNonce, { port, path: bridgeDefaults.path })
      socket.send(JSON.stringify({ type: 'bridge-proof', protocol: bridgeProtocol, nonce: bridgeNonce, proof: session.bridgeProof }))
      return
    }
    const { proof } = readMessage(String(raw), 'client-proof', { proof: 'string' })
    if (proofMatches(session.clientProof, proof)) await ready(session.frameKey)
  })
}

/** Sends the packets as frames 0, 1, 2 ... */
export async function sendPackets(socket: WebSocket, frameKey: Uint8Array, packets: unknown[], firstSeq = 0) {
  for (const [index, packet] of packets.entries()) socket.send(await sealFrame(frameKey, firstSeq + index, JSON.stringify(packet)))
}
