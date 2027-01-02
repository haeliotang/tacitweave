// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { bridgeLimits, parseBridgeHello, parseBridgePacket, signalKinds } from './bci3-packet'
import { bridgeProtocol, createBridgeNonce, deriveBridgeSession, openFrame, parseBridgeToken, proofMatches, readMessage, type BridgeEndpoint } from './crypto/bridge-auth'
import { isSignalConsent, type SignalConsent } from './somatic-signal'
import type { SignalOrigin, SignalSample, SignalSource, SignalSourceCapabilities, SignalTrace } from './signal-source'

/** `error` is final: the source has disconnected for good but keeps its samples until stop(). */
export type DeviceSourceState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'stopped' | 'error'

const handshakeTimeoutMs = 5000

/** The bridge listens on 127.0.0.1 only; another process could answer on ::1 or localhost. */
export function parseBridgeUrl(value: string): BridgeEndpoint | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.search || url.hash) return null
    return { port: Number(url.port || 80), path: url.pathname }
  } catch {
    return null
  }
}

export interface BridgeHealth {
  samples: number
  reconnects: number
  rejected: number
  expectedIntervalMs: number | null
  meanIntervalMs: number | null
  maxGapMs: number | null
  jitterPercent: number | null
}

/** Deterministic exponential backoff used by the local bridge client. */
export function reconnectDelay(attempt: number): number {
  return Math.min(5_000, 250 * 2 ** Math.max(0, attempt - 1))
}

/**
 * Client of the local device bridge. The bridge must prove the shared token
 * before anything it sends is used; it still only declares its own origin.
 */
export class WebSocketSignalSource implements SignalSource {
  readonly id = 'local-bridge'
  readonly label = '本机 LSL/设备桥接'
  readonly capabilities: SignalSourceCapabilities = {
    kinds: [...signalKinds],
    requiresPermission: true,
    rawSignal: true,
    localOnly: true,
    simulated: false,
  }

  private socket: WebSocket | null = null
  private consent: SignalConsent | null = null
  private startedAt: Date | null = null
  private samples: SignalSample[] = []
  private listeners = new Set<(sample: SignalSample) => void>()
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false
  private expectedIntervalMs: number | null = null
  private durationTimer: ReturnType<typeof setTimeout> | null = null
  private sourceIds = new Set<string>()
  private rejected = 0
  private reconnects = 0
  private origin: SignalOrigin | null = null
  private devicePseudonym: string | undefined
  private adapterVersion: string | undefined
  private streamId: string | undefined

  private readonly endpoint: BridgeEndpoint
  private readonly token: Uint8Array

  constructor(
    private readonly url: string,
    token: string,
    private readonly onState?: (state: DeviceSourceState, message?: string) => void,
    private readonly limits: Pick<typeof bridgeLimits, 'totalSamples' | 'durationMs'> = bridgeLimits,
  ) {
    const endpoint = parseBridgeUrl(url)
    if (!endpoint) throw new Error('local_bridge_url_required')
    this.endpoint = endpoint
    try { this.token = parseBridgeToken(token) } catch { throw new Error('bridge_token_invalid') }
  }

  get sampleCount() { return this.samples.length }

  start(consent: SignalConsent) {
    if (!isSignalConsent(consent)) throw new Error('local_signal_consent_required')
    if (this.startedAt && !this.stopped) return
    this.consent = consent
    this.startedAt = new Date()
    this.samples = []
    this.sourceIds.clear()
    this.rejected = 0
    this.reconnects = 0
    this.reconnectAttempts = 0
    this.expectedIntervalMs = null
    this.origin = null
    this.devicePseudonym = undefined
    this.adapterVersion = undefined
    this.streamId = undefined
    this.stopped = false
    this.durationTimer = setTimeout(() => this.fail('bridge_duration_limit'), this.limits.durationMs)
    this.open()
  }

  private disconnect() {
    this.stopped = true
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    if (this.durationTimer !== null) clearTimeout(this.durationTimer)
    this.reconnectTimer = null
    this.durationTimer = null
    const socket = this.socket
    this.socket = null
    socket?.close()
  }

  private fail(reason: string) {
    if (this.stopped) return
    this.disconnect()
    this.onState?.('error', reason)
  }

  private open() {
    const socket = new WebSocket(this.url)
    this.socket = socket
    this.onState?.(this.reconnects ? 'reconnecting' : 'connecting')
    const clientNonce = createBridgeNonce()
    let frameKey: Uint8Array | null = null
    let answered = false
    let seq = 0
    const lost = () => {
      clearTimeout(timer)
      if (this.socket !== socket) return
      this.socket = null
      socket.close()
      this.scheduleReconnect()
    }
    // A peer that accepts and stays silent may never complete a close, so do not wait for one.
    const timer = setTimeout(lost, handshakeTimeoutMs)

    const receive = async (raw: string) => {
      if (!frameKey) {
        const { protocol, nonce, proof } = readMessage(raw, 'bridge-proof', { protocol: 'string', nonce: 'string', proof: 'string' })
        if (protocol !== bridgeProtocol) throw new Error('unsupported_protocol')
        const session = await deriveBridgeSession(this.token, clientNonce, nonce, this.endpoint)
        if (!proofMatches(session.bridgeProof, proof)) throw new Error('bad_proof')
        if (this.socket !== socket) return
        frameKey = session.frameKey
        socket.send(JSON.stringify({ type: 'client-proof', proof: session.clientProof }))
        return
      }
      const packet: unknown = JSON.parse(await openFrame(frameKey, seq, raw))
      if (this.socket !== socket) return
      seq += 1
      if (seq > 1) { this.ingest(packet); return }
      const hello = parseBridgeHello(packet)
      if (!hello) throw new Error('hello_expected')
      clearTimeout(timer)
      this.reconnectAttempts = 0
      this.expectedIntervalMs = 1000 / hello.sampleRateHz
      // One timeline has one origin; a bridge that changes its claim midway has none.
      this.origin = this.origin === null || this.origin === hello.origin ? hello.origin : 'unknown'
      this.devicePseudonym = hello.devicePseudonym
      this.adapterVersion = hello.adapterVersion
      this.streamId = hello.streamId
      this.onState?.('connected')
    }

    // Verification is asynchronous; the queue keeps messages, and the close after them, in order.
    let queue = Promise.resolve()
    const enqueue = (task: () => void | Promise<void>) => {
      queue = queue.then(() => this.socket === socket ? task() : undefined).catch(() => {
        clearTimeout(timer)
        if (this.socket === socket) this.fail(frameKey ? 'bridge_frame_rejected' : 'bridge_auth_failed')
      })
    }
    socket.onopen = () => socket.send(JSON.stringify({ type: 'client-hello', protocol: bridgeProtocol, nonce: clientNonce }))
    socket.onmessage = event => {
      const raw: unknown = event.data
      // Until its proof is checked the peer gets exactly one message.
      const acceptable = typeof raw === 'string' && raw.length <= bridgeLimits.frameChars && (frameKey !== null || !answered)
      answered = true
      enqueue(() => {
        if (!acceptable) throw new Error('unexpected_message')
        return receive(raw)
      })
    }
    socket.onclose = event => enqueue(() => {
      if (event.code === 1008) throw new Error('refused')
      lost()
    })
  }

  private ingest(packet: unknown) {
    const type = (packet as { type?: unknown } | null)?.type
    if (type !== 'sample' && type !== 'samples') throw new Error('unknown_packet_type')
    const parsed = parseBridgePacket(packet, Date.now() - this.startedAt!.getTime(), this.id)
    const sources = new Set([...this.sourceIds, ...parsed.map(sample => sample.sourceId)])
    if (!parsed.length || sources.size > bridgeLimits.sources) { this.rejected += 1; return }
    this.sourceIds = sources
    const accepted = parsed.slice(0, this.limits.totalSamples - this.samples.length)
    this.samples.push(...accepted)
    for (const sample of accepted) for (const listener of this.listeners) listener(sample)
    if (this.samples.length >= this.limits.totalSamples) this.fail('bridge_sample_limit')
  }

  private scheduleReconnect() {
    // Gives up only on a bridge that has never been verified. Once capture has
    // started, an outage of any length ends by itself or by the duration limit.
    if (this.origin === null && this.reconnectAttempts >= 8) {
      this.fail('bridge_reconnect_exhausted')
      return
    }
    this.reconnectAttempts += 1
    this.reconnects += 1
    this.onState?.('reconnecting')
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.open()
    }, reconnectDelay(this.reconnectAttempts))
  }

  health(): BridgeHealth {
    const ordered = this.samples.map(sample => sample.tMs).sort((left, right) => left - right)
    const gaps = ordered.slice(1).map((value, index) => value - ordered[index]).filter(value => value > 0)
    const meanIntervalMs = gaps.length ? gaps.reduce((sum, value) => sum + value, 0) / gaps.length : null
    const jitterMs = meanIntervalMs === null || this.expectedIntervalMs === null
      ? null
      : Number(gaps.reduce((sum, value) => sum + Math.abs(value - this.expectedIntervalMs!), 0) / gaps.length / this.expectedIntervalMs! * 100).toFixed(2)
    return {
      samples: this.samples.length,
      reconnects: this.reconnects,
      rejected: this.rejected,
      expectedIntervalMs: this.expectedIntervalMs,
      meanIntervalMs: meanIntervalMs === null ? null : Number(meanIntervalMs.toFixed(2)),
      maxGapMs: gaps.length ? gaps.reduce((largest, gap) => Math.max(largest, gap)) : null,
      jitterPercent: jitterMs === null ? null : Number(jitterMs),
    }
  }

  stop(): SignalTrace {
    this.disconnect()
    this.onState?.('stopped')
    if (!this.consent || !this.startedAt) throw new Error('signal_source_not_started')
    return {
      version: 'signal-trace-v1',
      sourceId: this.id,
      startedAt: this.startedAt.toISOString(),
      endedAt: new Date().toISOString(),
      consent: this.consent,
      samples: [...this.samples],
      simulated: this.origin !== 'hardware',
      origin: this.origin ?? 'unknown',
      ...(this.devicePseudonym ? { devicePseudonym: this.devicePseudonym } : {}),
      ...(this.adapterVersion ? { adapterVersion: this.adapterVersion } : {}),
      ...(this.streamId ? { streamId: this.streamId } : {}),
    }
  }

  subscribe(listener: (sample: SignalSample) => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
}
