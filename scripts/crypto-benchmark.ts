// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Measures the shipped cryptography on this machine and prints JSON.
 *
 *   node_modules/.bin/tsx scripts/crypto-benchmark.ts
 *
 * The numbers describe one machine at one moment. Other load changes them, so
 * the load average is part of the output. The app itself runs in a WebView,
 * whose JavaScript engine is not measured here.
 */
import { generateKeyPairSync, sign, verify } from 'node:crypto'
import { availableParallelism, cpus, loadavg, totalmem } from 'node:os'
import { createEnvelope, cryptoPolicy, openEnvelope, sealEnvelope } from '../src/crypto'
import { createBridgeNonce, createBridgeToken, deriveBridgeSession, openFrame, parseBridgeToken, sealFrame } from '../src/crypto/bridge-auth'
import { argon2id, randomBytes } from '../src/crypto/provider'

const minimumRuns = 3
const maximumRuns = 25
/** After the minimum number of runs, a measurement stops at this total. */
const budgetMs = 700
/** On a busy machine, two runs each from here on, so that the whole stays near a minute. */
const hurryAfterMs = 40_000

const benchmarkStarted = performance.now()
const round = (value: number) => Number(value.toPrecision(4))

/** Milliseconds per operation. `batch` operations are timed together when one is too short to time. */
async function measure(operation: () => unknown, batch = 1) {
  const times: number[] = []
  const started = performance.now()
  const minimum = started - benchmarkStarted > hurryAfterMs ? 2 : minimumRuns
  while (times.length < minimum || (times.length < maximumRuns && performance.now() - started < budgetMs)) {
    const before = performance.now()
    for (let index = 0; index < batch; index += 1) await operation()
    times.push((performance.now() - before) / batch)
  }
  times.sort((left, right) => left - right)
  const middle = times.length >> 1
  const median = times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2
  return { runs: times.length, ...(batch > 1 ? { batch } : {}), medianMs: round(median), minMs: round(times[0]), maxMs: round(times.at(-1)!) }
}

/** Highest resident memory of this process so far, in MiB; it never goes down. */
const peakMiB = () => Math.round(process.resourceUsage().maxRSS / 1024)

const loadAverageBefore = loadavg().map(round)
const peakResidentMiB: Record<string, number> = { start: peakMiB() }

const passphrase = 'violet kettle 42 over the river'
const cost = cryptoPolicy.suites.find(suite => suite.id === cryptoPolicy.defaultSuite)!.defaults
const secret = { kind: 'passphrase', value: passphrase } as const
const purpose = 'local-vault'
const endpoint = { port: 8765, path: '/bci' }
const salt = randomBytes(16)
const argon2idResult = { ...cost, ...await measure(() => argon2id(new TextEncoder().encode(passphrase), salt, cost)) }
peakResidentMiB.afterArgon2id = peakMiB()

const envelopes = []
for (const [size, bytes] of [['10 kB', 10_000], ['1 MB', 1_000_000], ['10 MB', 10_000_000]] as const) {
  // {"text":"..."} is 11 bytes longer than its text.
  const value = { text: 'x'.repeat(bytes - 11) }
  const plaintextBytes = Buffer.byteLength(JSON.stringify(value))
  const options = { purpose, passphrase, recovery: true } as const
  let created!: Awaited<ReturnType<typeof createEnvelope>>
  const create = await measure(async () => { created = await createEnvelope(value, options) })
  const { envelope, session } = created
  const envelopeBytes = Buffer.byteLength(JSON.stringify(envelope))
  envelopes.push({
    size,
    plaintextBytes,
    envelopeBytes,
    overheadBytes: envelopeBytes - plaintextBytes,
    // Creating and opening include one Argon2id run; sealing, which every save does, does not.
    create,
    open: await measure(() => openEnvelope(envelope, secret, purpose)),
    seal: await measure(() => sealEnvelope(session, value)),
  })
  peakResidentMiB[`after ${size}`] = peakMiB()
}

const { frameKey } = await deriveBridgeSession(parseBridgeToken(createBridgeToken()), createBridgeNonce(), createBridgeNonce(), endpoint)
const bridgeFrames = []
for (const [name, count, batch] of [['1 sample', 1, 200], ['1000 samples', 1000, 20]] as const) {
  const data = JSON.stringify({ type: 'samples', samples: Array.from({ length: count }, (_, tMs) => ({ kind: 'eda', value: 2.1, tMs })) })
  const frame = await sealFrame(frameKey, 0, data)
  bridgeFrames.push({ name, dataBytes: Buffer.byteLength(data), frameBytes: Buffer.byteLength(frame), seal: await measure(() => sealFrame(frameKey, 0, data), batch), open: await measure(() => openFrame(frameKey, 0, frame), batch) })
}

const signatures = []
const message = randomBytes(1024)
for (const [name, type, batch] of [['Ed25519', 'ed25519', 20], ['ML-DSA-65', 'ml-dsa-65', 5], ['SLH-DSA-SHA2-128s', 'slh-dsa-sha2-128s', 1]] as const) {
  // The type declarations do not list the post-quantum key types yet.
  const generate = () => generateKeyPairSync(type as 'ed25519')
  const { publicKey, privateKey } = generate()
  const signature = sign(null, message, privateKey)
  if (!verify(null, message, publicKey, signature)) throw new Error(`${name} does not verify its own signature`)
  signatures.push({
    name,
    messageBytes: message.length,
    // SubjectPublicKeyInfo, as stored in the trust file, not the bare key.
    publicKeySpkiBytes: publicKey.export({ type: 'spki', format: 'der' }).length,
    signatureBytes: signature.length,
    keygen: await measure(generate, batch),
    sign: await measure(() => sign(null, message, privateKey), batch),
    verify: await measure(() => verify(null, message, publicKey, signature), batch),
  })
}
peakResidentMiB.end = peakMiB()

console.log(JSON.stringify({
  measuredAt: new Date().toISOString(),
  machine: { cpu: cpus()[0]?.model ?? 'unknown', logicalCpus: availableParallelism(), memoryGiB: round(totalmem() / 2 ** 30), platform: process.platform, arch: process.arch },
  versions: { node: process.versions.node, openssl: process.versions.openssl },
  loadAverage: { before: loadAverageBefore, after: loadavg().map(round) },
  suite: cryptoPolicy.defaultSuite,
  argon2id: argon2idResult,
  envelopes,
  bridgeFrames,
  signatures,
  peakResidentMiB,
  durationSeconds: round((performance.now() - benchmarkStarted) / 1000),
}, null, 2))
