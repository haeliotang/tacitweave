// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket, { type WebSocket as Socket } from 'ws'
import { bridgeLimits } from './bci3-packet'
import { listen, sendPackets, serveHandshake, testHello, waitFor } from './bci3-test-bridge'
import { bridgeProtocol, createBridgeNonce, createBridgeToken, deriveBridgeSession, parseBridgeToken, sealFrame } from './crypto/bridge-auth'
import { WebSocketSignalSource } from './device-signal-source'
import { grantLocalSignalConsent } from './somatic-signal'

const token = createBridgeToken()
const forged = { type: 'sample', kind: 'heart_rate', value: 199, tMs: 0 }
const genuine = { type: 'sample', kind: 'heart_rate', value: 60, tMs: 0 }

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function serve(onConnection: (socket: Socket, port: number) => void) {
  const received: string[] = []
  const server = await listen(socket => {
    socket.on('message', raw => received.push(String(raw)))
    onConnection(socket, server.port)
  })
  cleanups.push(server.close)
  return { server, received }
}

function connect(url: string) {
  const events: string[] = []
  const source = new WebSocketSignalSource(url, token, (state, reason) => events.push(reason ? `${state}:${reason}` : state))
  source.start(grantLocalSignalConsent('2026-11-01T00:00:00Z'))
  cleanups.push(() => source.stop())
  return { source, events }
}

const longerThanFirstReconnect = () => new Promise(resolve => setTimeout(resolve, 600))

/** The client must give up at once, never report a connection and keep nothing. */
async function expectAuthenticationFailure(onConnection: (socket: Socket, port: number) => void) {
  const { server, received } = await serve(onConnection)
  const { source, events } = connect(server.url)
  await waitFor(() => events.length > 1)
  await longerThanFirstReconnect()
  expect(events).toEqual(['connecting', 'error:bridge_auth_failed'])
  expect(server.connections).toBe(1)
  expect(source.stop().samples).toEqual([])
  expect(received.join()).not.toContain(token)
  return received
}

describe('a peer that does not hold the token', () => {
  it('is refused when it skips authentication and sends data', async () => {
    await expectAuthenticationFailure(socket => {
      socket.send(JSON.stringify({ ...testHello, origin: 'hardware' }))
      socket.send(JSON.stringify(forged))
    })
  })

  it('is refused when it answers with another token', async () => {
    const received = await expectAuthenticationFailure((socket, port) => serveHandshake(socket, createBridgeToken(), port, async () => {}))
    // The client keeps its own proof to itself.
    expect(received).toHaveLength(1)
  })

  it('is refused when it reflects the client nonce or message', async () => {
    await expectAuthenticationFailure(socket => socket.on('message', raw => {
      const { nonce } = JSON.parse(String(raw))
      socket.send(JSON.stringify({ type: 'bridge-proof', protocol: bridgeProtocol, nonce, proof: nonce }))
    }))
    await expectAuthenticationFailure(socket => socket.on('message', raw => socket.send(String(raw))))
  })

  it('is refused when it replays a proof recorded from the real bridge', async () => {
    let recorded = ''
    await expectAuthenticationFailure((socket, port) => socket.on('message', async () => {
      const nonce = createBridgeNonce()
      const old = await deriveBridgeSession(parseBridgeToken(token), createBridgeNonce(), nonce, { port, path: '/bci' })
      recorded = JSON.stringify({ type: 'bridge-proof', protocol: bridgeProtocol, nonce, proof: old.bridgeProof })
      socket.send(recorded)
    }))
    expect(recorded).not.toBe('')
  })

  it('cannot relay from another port, because the dialled port is bound', async () => {
    await expectAuthenticationFailure((socket, port) => serveHandshake(socket, token, port + 1, async () => {}))
  })

  it('is refused when it sends more than one message before its proof is checked', async () => {
    await expectAuthenticationFailure((socket, port) => {
      serveHandshake(socket, token, port, async () => {})
      socket.on('message', () => { socket.send('{}'); socket.send('{}') })
    })
  })
})

describe('an active relay between the client and the real bridge', () => {
  /** The relay sits on the dialled port; the bridge behind it serves the same port number as far as proofs go. */
  async function relayed(frames: (frameKey: Uint8Array) => Promise<string[]>) {
    const upstream = await listen(socket => serveHandshake(socket, token, relay.server.port, async frameKey => { for (const frame of await frames(frameKey)) socket.send(frame) }))
    cleanups.push(upstream.close)
    const relay = await serve(socket => {
      const forward = new WebSocket(upstream.url)
      const early: string[] = []
      socket.on('message', raw => forward.readyState === forward.OPEN ? forward.send(String(raw)) : early.push(String(raw)))
      forward.on('open', () => { for (const raw of early) forward.send(raw) })
      forward.on('message', raw => socket.send(String(raw).replace('\\"value\\":61', '\\"value\\":199')))
    })
    const { source, events } = connect(relay.server.url)
    await waitFor(() => events.at(-1) === 'error:bridge_frame_rejected')
    await longerThanFirstReconnect()
    expect(relay.server.connections).toBe(1)
    return { samples: source.stop().samples, events }
  }
  const seal = async (frameKey: Uint8Array, packets: unknown[]) => Promise.all(packets.map((packet, seq) => sealFrame(frameKey, seq, JSON.stringify(packet))))

  it('cannot alter a frame; verified samples before it are kept', async () => {
    const { samples, events } = await relayed(frameKey => seal(frameKey, [testHello, genuine, { ...genuine, value: 61 }]))
    expect(events).toContain('connected')
    expect(samples.map(sample => sample.value)).toEqual([60])
  })

  it('cannot repeat, drop or reorder frames', async () => {
    const packets = [testHello, genuine, { ...genuine, value: 62 }, { ...genuine, value: 63 }]
    for (const order of [[0, 1, 1], [0, 1, 3], [0, 1, 3, 2]]) {
      const { samples } = await relayed(async frameKey => { const sealed = await seal(frameKey, packets); return order.map(index => sealed[index]) })
      expect(samples.map(sample => sample.value)).toEqual([60])
    }
  })
})

describe('an authenticated bridge', () => {
  it('must say hello first and may only send known packets', async () => {
    for (const packets of [[genuine], [testHello, { type: 'command' }], [testHello, testHello]]) {
      const { server } = await serve((socket, port) => serveHandshake(socket, token, port, frameKey => sendPackets(socket, frameKey, packets)))
      const { source, events } = connect(server.url)
      await waitFor(() => events.at(-1) === 'error:bridge_frame_rejected')
      expect(source.stop().samples).toEqual([])
    }
  })

  it('is disconnected when a frame exceeds the size limit', async () => {
    const { server } = await serve((socket, port) => serveHandshake(socket, token, port, frameKey => sendPackets(socket, frameKey, [testHello, genuine, { ...genuine, label: 'x'.repeat(bridgeLimits.frameChars) }])))
    const { source, events } = connect(server.url)
    await waitFor(() => events.at(-1) === 'error:bridge_frame_rejected')
    expect(source.stop().samples).toHaveLength(1)
  })
})

describe('WebSocketSignalSource reconnect', () => {
  it('reconnects after a dropped bridge and keeps one timeline', async () => {
    let connection = 0
    const { server } = await serve((socket, port) => serveHandshake(socket, token, port, async frameKey => {
      connection += 1
      await sendPackets(socket, frameKey, [testHello, { ...genuine, value: 60 + connection, tMs: 100 + (connection - 1) * 800 }])
      if (connection === 1) socket.close()
    }))
    const { source, events } = connect(server.url)
    await waitFor(() => source.sampleCount === 2)
    expect(events).toContain('reconnecting')
    expect(source.stop().samples).toHaveLength(2)
    expect(source.health()).toMatchObject({ reconnects: 1, samples: 2, maxGapMs: 800 })
  })

  /** Real sockets, but no long waits between attempts. */
  const shortenDelays = () => {
    const real = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...rest: []) => real(run, ms > 200 && ms < 5000 ? 1 : ms === 5000 ? 500 : ms, ...rest)) as typeof setTimeout)
    cleanups.push(() => spy.mockRestore())
  }

  it('gives up on a bridge that was never verified', async () => {
    const { server } = await serve(socket => socket.close(1001))
    shortenDelays()
    const { events } = connect(server.url)
    await waitFor(() => events.at(-1) === 'error:bridge_reconnect_exhausted', 15_000)
    expect(server.connections).toBe(9)
  }, 20_000)

  it('keeps trying after an outage longer than that once capture has started', async () => {
    let connection = 0
    const { server } = await serve((socket, port) => {
      connection += 1
      const attempt = connection
      if (attempt > 1 && attempt < 13) { socket.close(1013); return }
      serveHandshake(socket, token, port, async frameKey => {
        await sendPackets(socket, frameKey, [testHello, { ...genuine, tMs: attempt }])
        if (attempt === 1) socket.close(1001)
      })
    })
    shortenDelays()
    const { source, events } = connect(server.url)
    await waitFor(() => source.sampleCount === 2 || events.at(-1)!.startsWith('error'), 20_000)
    expect(events.at(-1)).toBe('connected')
    expect(source.stop().samples.map(sample => sample.tMs)).toEqual([1, 13])
  }, 30_000)

  it('does not report a connection, and does not reset its attempts, for a peer that only accepts', async () => {
    const { server } = await serve(socket => socket.close(1001))
    const { source, events } = connect(server.url)
    await waitFor(() => server.connections === 3)
    expect(events).not.toContain('connected')
    expect(source.health().reconnects).toBeGreaterThanOrEqual(2)
  })
})
