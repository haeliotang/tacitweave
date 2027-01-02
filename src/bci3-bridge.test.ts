// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { bridgeUrl } from './bci3-packet'
import { waitFor } from './bci3-test-bridge'
import { bridgeProtocol, createBridgeNonce, createBridgeToken, deriveBridgeSession, parseBridgeToken } from './crypto/bridge-auth'
import { WebSocketSignalSource } from './device-signal-source'
import { dedupeSignalSamples, traceToTimeline } from './signal-source'
import { createSignalSession, removeSignalSession } from './signal-session'
import { grantLocalSignalConsent } from './somatic-signal'

const command = ['node_modules/tsx/dist/cli.mjs', 'scripts/bci3-bridge.ts']
const directory = mkdtempSync(join(tmpdir(), 'tacitweave-bridge-'))
const processes: ChildProcessWithoutNullStreams[] = []

/** Starts the real script on a free port. */
async function startBridge(args: string[] = [], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [...command, '--port', '0', ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  processes.push(child)
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  await waitFor(() => /listening on \S+\n/.test(stdout), 15_000).catch(() => { throw new Error(`bridge did not start: ${stderr}`) })
  const url = /listening on (\S+)/.exec(stdout)![1]
  return { child, url, port: Number(new URL(url).port), output: () => ({ stdout, stderr }) }
}

const refusal = (args: string[], env: Record<string, string> = {}) => {
  const result = spawnSync(process.execPath, [...command, '--port', '0', ...args], { encoding: 'utf8', timeout: 15_000, env: { ...process.env, ...env } })
  return { status: result.status, stderr: result.stderr }
}

const token = createBridgeToken()
let bridge: Awaited<ReturnType<typeof startBridge>>
const cleanups: Array<() => unknown> = []

beforeAll(async () => { bridge = await startBridge(['--rate', '2'], { TACITWEAVE_BRIDGE_TOKEN: token }) }, 20_000)
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
afterAll(() => {
  for (const child of processes) child.kill('SIGTERM')
  rmSync(directory, { recursive: true, force: true })
})

const emit = (packet: unknown) => bridge.child.stdin.write(`${JSON.stringify(packet)}\n`)

function client(url = bridge.url, secret = token) {
  const events: string[] = []
  const source = new WebSocketSignalSource(url, secret, (state, reason) => events.push(reason ? `${state}:${reason}` : state))
  source.start(grantLocalSignalConsent('2026-11-01T00:00:00Z'))
  cleanups.push(() => source.stop())
  return { source, events }
}

/** Raw socket; resolves once open, or with the HTTP status that refused it. */
function dial(options: WebSocket.ClientOptions = {}, path = '/bci') {
  const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}${path}`, options)
  const messages: string[] = []
  let closeCode: number | null = null
  socket.on('message', raw => messages.push(String(raw)))
  socket.on('close', code => { closeCode = code })
  cleanups.push(async () => { socket.terminate(); await waitFor(() => socket.readyState === socket.CLOSED) })
  return new Promise<{ status: number; socket: WebSocket; messages: string[]; closeCode: () => number | null }>(resolve => {
    const settle = (status: number) => resolve({ status, socket, messages, closeCode: () => closeCode })
    socket.once('open', () => settle(101))
    socket.once('unexpected-response', (_request, response) => { response.resume(); settle(response.statusCode ?? 0) })
    socket.on('error', () => {})
  })
}

function health(host = `127.0.0.1:${bridge.port}`) {
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const call = request({ host: '127.0.0.1', port: bridge.port, path: '/health', headers: { host }, agent: false }, response => {
      let body = ''
      response.on('data', chunk => { body += chunk })
      response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(body) }))
    })
    call.on('error', reject)
    call.end()
  })
}

const clientHello = (nonce: string) => JSON.stringify({ type: 'client-hello', protocol: bridgeProtocol, nonce })

describe('BCI-3 local bridge', () => {
  it('rejects a bad token and accepts a valid hello', async () => {
    const bad = client(bridge.url, createBridgeToken())
    await waitFor(() => bad.events.at(-1) === 'error:bridge_auth_failed')
    expect(bad.events).not.toContain('connected')

    const good = client()
    await waitFor(() => good.events.includes('connected'))
    expect(good.source.health().expectedIntervalMs).toBe(500)
  }, 10_000)

  it('forwards a stdin sample to authenticated clients', async () => {
    const { source, events } = client()
    await waitFor(() => events.includes('connected'))
    bridge.child.stdin.write('null\nnot json\n')
    emit({ type: 'command' })
    emit({ type: 'sample', kind: 'heart_rate', value: 65, sourceId: 7 })
    emit({ type: 'sample', kind: 'heart_rate', value: 66, tMs: 100 })
    await waitFor(() => source.sampleCount === 1)
    expect(source.stop().samples).toEqual([{ kind: 'heart_rate', value: 66, tMs: 100, sourceId: 'bci-3-bridge' }])
  }, 10_000)

  it('works end to end with the default address and a generated token', async () => {
    const own = await startBridge(['--origin', 'simulated'])
    const generated = /Token: (\S+)/.exec(own.output().stderr)![1]
    expect(parseBridgeToken(generated)).toHaveLength(32)
    expect(own.output().stdout).not.toContain(generated)
    // The panel's default address; only the port differs, so that the test does not need a fixed one.
    const address = new URL(bridgeUrl())
    address.port = String(own.port)
    const { source, events } = client(address.href, generated)
    await waitFor(() => events.includes('connected'))
    own.child.stdin.write('{"type":"sample","kind":"eda","value":2.1,"tMs":5}\n')
    await waitFor(() => source.sampleCount === 1)
    expect(source.stop()).toMatchObject({ origin: 'simulated', simulated: true })
  }, 20_000)

  it('refuses a client that reflects, replays or skips its proof', async () => {
    const reflecting = await dial()
    reflecting.socket.send(clientHello(createBridgeNonce()))
    await waitFor(() => reflecting.messages.length === 1)
    reflecting.socket.send(JSON.stringify({ type: 'client-proof', proof: JSON.parse(reflecting.messages[0]).proof }))
    await waitFor(() => reflecting.closeCode() === 1008)

    // A complete valid run, then the same client messages on a new connection.
    const nonce = createBridgeNonce()
    const first = await dial()
    first.socket.send(clientHello(nonce))
    await waitFor(() => first.messages.length === 1)
    const session = await deriveBridgeSession(parseBridgeToken(token), nonce, JSON.parse(first.messages[0]).nonce, { port: bridge.port, path: '/bci' })
    const proof = JSON.stringify({ type: 'client-proof', proof: session.clientProof })
    first.socket.send(proof)
    await waitFor(() => first.messages.length === 2)
    first.socket.terminate()
    const replayed = await dial()
    replayed.socket.send(clientHello(nonce))
    await waitFor(() => replayed.messages.length === 1)
    replayed.socket.send(proof)
    await waitFor(() => replayed.closeCode() === 1008)
    expect(replayed.messages).toHaveLength(1)

    for (const raw of [JSON.stringify({ type: 'hello', client: 'tacitweave', token }), proof, 'x']) {
      const skipping = await dial()
      skipping.socket.send(raw)
      await waitFor(() => skipping.closeCode() === 1008)
      expect(skipping.messages).toEqual([])
    }
  }, 15_000)

  it('survives an oversized frame from a rejected origin and from an accepted connection', async () => {
    const oversized = 'x'.repeat(300 * 1024)
    // Raw TCP: the 300 KB frame follows the upgrade request without waiting for the refusal.
    const evil = tcpConnect(bridge.port, '127.0.0.1')
    evil.on('error', () => {})
    let reply = ''
    evil.on('data', chunk => { reply += chunk })
    evil.write(`GET /bci HTTP/1.1\r\nHost: 127.0.0.1:${bridge.port}\r\nOrigin: https://evil.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}\r\n\r\n`)
    evil.write(Buffer.concat([Buffer.from([0x82, 0xff, 0, 0, 0, 0, 0, 4, 0xb0, 0, 0, 0, 0, 0]), Buffer.alloc(300 * 1024)]))
    await waitFor(() => evil.destroyed)
    expect(reply === '' || reply.startsWith('HTTP/1.1 403')).toBe(true)
    for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1.evil.example']) expect((await dial({ origin })).status).toBe(403)
    expect((await dial({ origin: 'http://localhost:5173' })).status).toBe(101)

    const accepted = await dial()
    accepted.socket.send(oversized)
    await waitFor(() => accepted.closeCode() === 1009)
    expect(bridge.child.exitCode).toBeNull()
    expect(await health()).toEqual({ status: 200, body: { ok: true } })
  }, 10_000)

  it('checks Host and path, and tells /health callers nothing else', async () => {
    expect(await health()).toEqual({ status: 200, body: { ok: true } })
    expect(await health('evil.example')).toEqual({ status: 403, body: { ok: false } })
    expect(await health('127.0.0.1:1')).toEqual({ status: 403, body: { ok: false } })
    expect((await dial({ headers: { Host: 'evil.example' } })).status).toBe(403)
    expect((await dial({}, '/')).status).toBe(404)
  }, 10_000)

  it('limits unauthenticated connections and serves one client at a time', async () => {
    const { events } = client()
    await waitFor(() => events.includes('connected'))
    const idle = await Promise.all(Array.from({ length: 12 }, () => dial()))
    const open = idle.filter(result => result.status === 101)
    expect(open).toHaveLength(4)
    expect(idle.filter(result => result.status === 503)).toHaveLength(8)
    for (const { socket } of open) socket.terminate()
    await waitFor(() => open.every(result => result.closeCode() !== null))
    const second = client()
    await waitFor(() => second.events.includes('reconnecting'))
    expect(second.events).not.toContain('connected')
    expect(events.at(-1)).toBe('connected')
  }, 10_000)

  it('frees every place held by silent peers within seconds, so a waiting client gets in', async () => {
    const own = await startBridge([], { TACITWEAVE_BRIDGE_TOKEN: token })
    // The most connections the server takes: four upgraded peers that never answer a close, the rest never send anything.
    const upgrade = `GET /bci HTTP/1.1\r\nHost: 127.0.0.1:${own.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}\r\n\r\n`
    let upgraded = 0
    for (let index = 0; index < 32; index += 1) {
      const peer = tcpConnect({ port: own.port, host: '127.0.0.1', allowHalfOpen: true })
      cleanups.push(() => peer.destroy())
      peer.on('error', () => {})
      peer.once('data', chunk => { if (String(chunk).startsWith('HTTP/1.1 101')) upgraded += 1 })
      if (index < 4) peer.write(upgrade)
    }
    await waitFor(() => upgraded === 4)
    const { events } = client(own.url)
    await waitFor(() => events.includes('connected') || events.at(-1)!.startsWith('error'), 40_000)
    expect(events.at(-1)).toBe('connected')
    // Five seconds for the handshake, one for the close; the client's fifth or sixth attempt.
    expect(events.filter(event => event === 'connecting' || event === 'reconnecting').length).toBeLessThan(16)
  }, 60_000)

  it('disconnects a client that stops reading instead of queueing without limit', async () => {
    const own = await startBridge([], { TACITWEAVE_BRIDGE_TOKEN: token })
    const nonce = createBridgeNonce()
    const slow = new WebSocket(own.url)
    cleanups.push(() => slow.terminate())
    slow.on('error', () => {})
    slow.once('open', () => slow.send(JSON.stringify({ type: 'client-hello', protocol: bridgeProtocol, nonce })))
    const proof = await new Promise<string>(resolve => slow.once('message', raw => resolve(String(raw))))
    const session = await deriveBridgeSession(parseBridgeToken(token), nonce, JSON.parse(proof).nonce, { port: own.port, path: '/bci' })
    const hello = new Promise(resolve => slow.once('message', resolve))
    slow.send(JSON.stringify({ type: 'client-proof', proof: session.clientProof }))
    await hello
    slow.pause()
    const packet = `${JSON.stringify({ type: 'samples', samples: Array.from({ length: 400 }, () => ({ kind: 'eda', value: 1, tMs: 0, label: 'x'.repeat(200) })) })}\n`
    for (let count = 0; count < 200; count += 1) own.child.stdin.write(packet)
    await waitFor(() => own.output().stderr.includes('too slow'))
    expect(own.child.exitCode).toBeNull()
  }, 20_000)
})

describe('SIL bridge reconnect and session boundary', () => {
  it('dedupes a sample repeated after reconnect and keeps an explicit retraction boundary', async () => {
    const { source, events } = client()
    await waitFor(() => events.includes('connected'))
    emit({ type: 'sample', kind: 'heart_rate', value: 70, tMs: 0 })
    await waitFor(() => source.sampleCount === 1)
    // Drop the connection underneath the client, as a crashed bridge would.
    ;(source as unknown as { socket: globalThis.WebSocket }).socket.close()
    await waitFor(() => events.filter(event => event === 'connected').length === 2)
    emit({ type: 'samples', samples: [{ kind: 'heart_rate', value: 70, tMs: 0 }, { kind: 'heart_rate', value: 71, tMs: 1000 }] })
    await waitFor(() => source.sampleCount === 3)
    const trace = source.stop()
    expect(dedupeSignalSamples(trace.samples)).toHaveLength(2)
    const session = createSignalSession(traceToTimeline(trace), '2026-01-01T00:00:01.000Z', 'sil-bridge-session')
    expect(session.summary.sampleCount).toBe(2)
    expect(session.summary.bySource?.[0]).toMatchObject({ sourceId: 'bci-3-bridge', sampleCount: 2 })
    expect(removeSignalSession([session], session.id)).toEqual([])
  }, 10_000)
})

describe('bridge token sources', () => {
  it('reads a private token file', async () => {
    const path = join(directory, 'token')
    writeFileSync(path, `${token}\n`, { mode: 0o600 })
    const own = await startBridge(['--token-file', path])
    expect(own.output().stderr).not.toContain('Token:')
    const { events } = client(own.url)
    await waitFor(() => events.includes('connected'))
    chmodSync(path, 0o644)
    if (process.platform !== 'win32') expect(refusal(['--token-file', path])).toMatchObject({ status: 1, stderr: expect.stringContaining('chmod 600') })
  }, 30_000)

  it('refuses tokens on the command line, weak tokens and ambiguous sources', () => {
    const argument = refusal(['--token', token])
    expect(argument).toMatchObject({ status: 1, stderr: expect.stringContaining('--token is not accepted') })
    expect(argument.stderr).not.toContain(token)
    for (const weak of ['', 'local-dev-token']) expect(refusal([], { TACITWEAVE_BRIDGE_TOKEN: weak })).toMatchObject({ status: 1, stderr: expect.stringContaining('32 random bytes') })
    expect(refusal(['--token-file', join(directory, 'missing')])).toMatchObject({ status: 1, stderr: expect.stringContaining('ENOENT') })
  }, 60_000)
})
