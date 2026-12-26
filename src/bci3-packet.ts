// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { SignalKind, SignalOrigin, SignalSample } from './signal-source'

/** Where scripts/bci3-bridge.ts listens unless told otherwise; the panel dials the same address. */
export const bridgeDefaults = { port: 8765, path: '/bci' }
export const bridgeUrl = (port = bridgeDefaults.port) => `ws://127.0.0.1:${port}${bridgeDefaults.path}`

export const bridgeLimits = {
  /** One WebSocket message as received by the client. */
  frameChars: 256 * 1024,
  /** Packet JSON inside a frame; escaping at most doubles it, so a frame stays under frameChars. */
  packetChars: 120 * 1024,
  samplesPerPacket: 1000,
  totalSamples: 500_000,
  durationMs: 12 * 60 * 60_000,
  sources: 32,
}

export const signalKinds: readonly SignalKind[] = ['heart_rate', 'eda', 'breath_phase', 'voice_energy', 'body_event', 'imagery_event', 'relationship_event']

export interface BridgeHello {
  type: 'hello'
  origin: SignalOrigin
  sampleRateHz: number
  devicePseudonym?: string
  adapterVersion?: string
  streamId?: string
}

const textLimits = { sourceId: 128, streamId: 128, channel: 64, unit: 32, label: 256, devicePseudonym: 128, adapterVersion: 128 }

/** Every listed text field is absent, or a non-empty string within its limit. */
export function hasValidText(value: object, fields: Array<keyof typeof textLimits>): boolean {
  return fields.every(field => {
    const text = (value as Record<string, unknown>)[field]
    return text === undefined || (typeof text === 'string' && text.length > 0 && text.length <= textLimits[field])
  })
}

const sampleText: Array<keyof typeof textLimits> = ['streamId', 'channel', 'unit', 'label']
const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function parseBridgeHello(value: unknown): BridgeHello | null {
  if (!value || typeof value !== 'object') return null
  const hello = value as BridgeHello
  return hello.type === 'hello'
    && ['simulated', 'hardware', 'unknown'].includes(hello.origin)
    && typeof hello.sampleRateHz === 'number' && Number.isFinite(hello.sampleRateHz) && hello.sampleRateHz > 0
    && hasValidText(hello, ['devicePseudonym', 'adapterVersion', 'streamId'])
    ? hello : null
}

/**
 * Samples of a `sample` or `samples` packet. A malformed identity or text field
 * rejects the whole packet; an unknown kind drops only that sample.
 */
export function parseBridgePacket(packet: unknown, receivedAtMs: number, defaultSourceId: string): SignalSample[] {
  if (!packet || typeof packet !== 'object') return []
  const { type, samples, sourceId = defaultSourceId } = packet as { type?: unknown; samples?: unknown; sourceId?: string }
  if (type !== 'sample' && type !== 'samples') return []
  const raw: unknown = type === 'sample' ? [packet] : samples
  if (!Array.isArray(raw) || raw.length > bridgeLimits.samplesPerPacket || !hasValidText(packet, ['sourceId'])) return []
  if (raw.some(sample => !sample || typeof sample !== 'object' || !hasValidText(sample, sampleText))) return []
  return (raw as SignalSample[])
    .filter(sample => signalKinds.includes(sample.kind))
    .map(sample => ({
      tMs: isTime(sample.tMs) ? sample.tMs : receivedAtMs,
      kind: sample.kind,
      ...(typeof sample.value === 'number' && Number.isFinite(sample.value) ? { value: sample.value } : {}),
      ...(sample.unit !== undefined ? { unit: sample.unit } : {}),
      ...(sample.label !== undefined ? { label: sample.label } : {}),
      ...(Number.isSafeInteger(sample.seq) && sample.seq! >= 0 ? { seq: sample.seq } : {}),
      ...(sample.streamId !== undefined ? { streamId: sample.streamId } : {}),
      ...(sample.channel !== undefined ? { channel: sample.channel } : {}),
      sourceId,
    }))
}

/** Stricter check for adapter input: the bridge refuses what the client would have to drop or repair. */
export function isBridgeInput(packet: unknown): packet is { type: 'sample' | 'samples'; sourceId?: string } {
  if (!packet || typeof packet !== 'object') return false
  const { type, samples } = packet as { type?: unknown; samples?: unknown }
  const raw: unknown = type === 'sample' ? [packet] : type === 'samples' ? samples : null
  return Array.isArray(raw) && raw.length > 0
    && parseBridgePacket(packet, 0, 'bridge').length === raw.length
    && raw.every((sample: SignalSample) => (sample.tMs === undefined || isTime(sample.tMs)) && (sample.value === undefined || Number.isFinite(sample.value)))
}
