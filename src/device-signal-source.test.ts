// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest'
import { bridgeLimits, isBridgeInput, parseBridgeHello, parseBridgePacket } from './bci3-packet'
import { listen, sendPackets, serveHandshake, testHello, waitFor } from './bci3-test-bridge'
import { createBridgeToken } from './crypto/bridge-auth'
import { grantLocalSignalConsent } from './somatic-signal'
import { parseBridgeUrl, reconnectDelay, WebSocketSignalSource } from './device-signal-source'
import { dedupeSignalSamples } from './signal-source'

const consent = grantLocalSignalConsent('2026-11-01T00:00:00Z')
const token = createBridgeToken()

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

/** An honest bridge that sends these packets on each connection, then optionally drops it. */
async function honestBridge(packetsFor: (connection: number) => unknown[], dropFirst = false) {
  const server = await listen((socket, connection) => serveHandshake(socket, token, server.port, async frameKey => {
    await sendPackets(socket, frameKey, packetsFor(connection))
    if (dropFirst && connection === 1) socket.close(1001)
  }))
  cleanups.push(server.close)
  return server
}

function connect(url: string, limits?: ConstructorParameters<typeof WebSocketSignalSource>[3]) {
  const events: string[] = []
  const source = new WebSocketSignalSource(url, token, (state, reason) => events.push(reason ? `${state}:${reason}` : state), limits)
  source.start(consent)
  cleanups.push(() => source.stop())
  return { source, events }
}

describe('BCI-2 device bridge contract', () => {
  it('only allows a local WebSocket bridge', () => {
    expect(parseBridgeUrl('ws://127.0.0.1:8765/bci')).toEqual({ port: 8765, path: '/bci' })
    for (const url of ['wss://example.com', 'https://127.0.0.1:8765', 'ws://localhost:8765/bci', 'ws://[::1]:8765/bci', 'ws://user:pw@127.0.0.1:8765/bci', 'ws://127.0.0.1:8765/bci?token=x', 'nonsense']) expect(parseBridgeUrl(url)).toBeNull()
    expect(() => new WebSocketSignalSource('ws://example.com:8765', token)).toThrow('local_bridge_url_required')
    expect(() => new WebSocketSignalSource('ws://127.0.0.1:8765/bci', '')).toThrow('bridge_token_invalid')
  })

  it('parses single and batched bridge samples', () => {
    const single = parseBridgePacket({ type: 'sample', kind: 'heart_rate', value: 68, tMs: 1200 }, 2000, 'bridge')
    expect(single).toEqual([{ tMs: 1200, kind: 'heart_rate', value: 68, sourceId: 'bridge' }])
    const batch = parseBridgePacket({ type: 'samples', samples: [{ kind: 'eda', value: 2.1 }, { kind: 'unknown' as never, value: 1 }] }, 5000, 'bridge')
    expect(batch).toEqual([{ tMs: 5000, kind: 'eda', value: 2.1, sourceId: 'bridge' }])
    expect(parseBridgePacket({ type: 'hello' }, 0, 'bridge')).toEqual([])
    expect(parseBridgePacket({ type: 'samples', samples: [{ kind: 'eda', value: Number.NaN }, { kind: 'eda', tMs: -1 }] }, 7000, 'bridge')).toEqual([
      { tMs: 7000, kind: 'eda', sourceId: 'bridge' },
      { tMs: 7000, kind: 'eda', sourceId: 'bridge' },
    ])
  })

  it('rejects packets with malformed identities, long text or too many samples', () => {
    const sample = { type: 'sample', kind: 'eda', value: 1, tMs: 0 }
    const accepted = (packet: unknown) => parseBridgePacket(packet, 0, 'bridge').length > 0
    expect(accepted({ ...sample, sourceId: 'device-A' })).toBe(true)
    for (const change of [{ sourceId: 7 }, { sourceId: '' }, { sourceId: null }, { sourceId: 'x'.repeat(129) }, { streamId: {} }, { channel: 3 }, { unit: 'x'.repeat(33) }, { label: 'x'.repeat(257) }]) {
      expect(accepted({ ...sample, ...change })).toBe(false)
      expect(isBridgeInput({ ...sample, ...change })).toBe(false)
    }
    const many = (count: number) => ({ type: 'samples', samples: Array.from({ length: count }, () => ({ kind: 'eda', value: 1, tMs: 0 })) })
    expect(accepted(many(bridgeLimits.samplesPerPacket))).toBe(true)
    expect(accepted(many(bridgeLimits.samplesPerPacket + 1))).toBe(false)
    expect(accepted({ type: 'samples', samples: 'x' })).toBe(false)
    expect(accepted({ type: 'samples', samples: [null] })).toBe(false)
    for (const change of [{ devicePseudonym: 5 }, { adapterVersion: 'x'.repeat(129) }, { origin: 'verified' }, { sampleRateHz: 0 }]) expect(parseBridgeHello({ ...testHello, ...change })).toBeNull()
  })

  it('uses bounded exponential reconnect delays', () => {
    expect([1, 2, 3, 5, 8, 20].map(reconnectDelay)).toEqual([250, 500, 1000, 4000, 5000, 5000])
  })

  it('requires local consent before starting', () => {
    const source = new WebSocketSignalSource('ws://127.0.0.1:8765/bci', token)
    expect(() => source.start({ ...consent, localOnly: false } as unknown as typeof consent)).toThrow()
    expect(() => source.stop()).toThrow()
  })
})

describe('WebSocketSignalSource reconnect path', () => {
  it('auto-reconnects, keeps source identity and deduplicates replay samples', async () => {
    const server = await honestBridge(() => [
      { type: 'hello', sampleRateHz: 1, origin: 'hardware', devicePseudonym: 'dev-1', adapterVersion: 'adapter-1' },
      { type: 'samples', sourceId: 'device-A', samples: [{ kind: 'heart_rate', value: 70, tMs: 0, seq: 1, streamId: 'stream-1' }] },
    ], true)
    const { source, events } = connect(server.url)
    await waitFor(() => source.sampleCount === 2)
    const trace = source.stop()
    expect(events).toEqual(['connecting', 'connected', 'reconnecting', 'reconnecting', 'connected', 'stopped'])
    expect(source.health().reconnects).toBe(1)
    expect(trace).toMatchObject({ origin: 'hardware', simulated: false, devicePseudonym: 'dev-1', adapterVersion: 'adapter-1' })
    expect(trace.samples).toHaveLength(2)
    expect(trace.samples[0]).toMatchObject({ streamId: 'stream-1', seq: 1, sourceId: 'device-A' })
    expect(dedupeSignalSamples(trace.samples)).toHaveLength(1)
  })
})

describe('signal provenance', () => {
  it('marks a bridge that does not declare hardware origin as simulated', async () => {
    const server = await honestBridge(() => [testHello, { type: 'sample', kind: 'heart_rate', value: 60, tMs: 0 }])
    const { source } = connect(server.url)
    await waitFor(() => source.sampleCount === 1)
    expect(source.stop()).toMatchObject({ origin: 'unknown', simulated: true })
  })

  it('stops calling a timeline hardware when the declared origin changes', async () => {
    const server = await honestBridge(connection => [{ ...testHello, origin: connection === 1 ? 'simulated' : 'hardware' }, { type: 'sample', kind: 'eda', value: connection, tMs: connection }], true)
    const { source } = connect(server.url)
    await waitFor(() => source.sampleCount === 2)
    expect(source.stop()).toMatchObject({ origin: 'unknown', simulated: true })
  })
})

describe('collection limits', () => {
  const samples = (count: number) => ({ type: 'samples', samples: Array.from({ length: count }, (_, tMs) => ({ kind: 'eda', value: 1, tMs })) })

  it('stops at the sample limit and keeps what was collected', async () => {
    const server = await honestBridge(() => [testHello, samples(6), samples(6), samples(6)])
    const { source, events } = connect(server.url, { totalSamples: 10, durationMs: 60_000 })
    await waitFor(() => events.at(-1) === 'error:bridge_sample_limit')
    expect(source.stop().samples).toHaveLength(10)
    expect(server.connections).toBe(1)
  })

  it('stops at the time limit and keeps what was collected', async () => {
    const server = await honestBridge(() => [testHello, samples(3)])
    const { source, events } = connect(server.url, { totalSamples: 100, durationMs: 400 })
    await waitFor(() => events.at(-1) === 'error:bridge_duration_limit')
    expect(source.stop().samples).toHaveLength(3)
  })

  it('counts malformed packets and an excessive number of sources as rejected', async () => {
    const packets = Array.from({ length: bridgeLimits.sources + 1 }, (_, index) => ({ type: 'sample', kind: 'eda', value: 1, tMs: index, sourceId: `s${index}` }))
    const server = await honestBridge(() => [testHello, { type: 'sample', kind: 'eda', sourceId: 7 }, ...packets])
    const { source } = connect(server.url)
    await waitFor(() => source.health().rejected === 2)
    expect(source.stop().samples).toHaveLength(bridgeLimits.sources)
  })

  it('reports health for a long recording without overflowing the stack', async () => {
    const server = await honestBridge(() => [testHello, ...Array.from({ length: 200 }, () => samples(1000))])
    const { source } = connect(server.url)
    await waitFor(() => source.sampleCount === 200_000, 20_000)
    expect(source.health()).toMatchObject({ samples: 200_000, maxGapMs: 1 })
  }, 30_000)
})
