// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createInterface } from 'node:readline'
import { WebSocketServer, type WebSocket } from 'ws'
import { bridgeDefaults, bridgeLimits, bridgeUrl, isBridgeInput, parseBridgeHello, signalKinds } from '../src/bci3-packet'
import { bridgeProtocol, createBridgeNonce, createBridgeToken, deriveBridgeSession, parseBridgeToken, proofMatches, readMessage, sealFrame } from '../src/crypto/bridge-auth'

const tokenVariable = 'TACITWEAVE_BRIDGE_TOKEN'
const handshakeTimeoutMs = 5000
/** How long a peer may take to answer a close before the connection is cut. */
const closeTimeoutMs = 1000
const maxConnections = 8
const maxUnauthenticated = 4
const maxBacklogChars = 4 * 1024 * 1024

function fail(message: string): never {
  console.error(`bci3-bridge: ${message}`)
  process.exit(1)
}

const args = process.argv.slice(2)
const valueAfter = (flag: string) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
if (args.some(arg => arg === '--token' || arg.startsWith('--token='))) {
  fail(`--token is not accepted: other users can read process arguments. Omit it for a random token, or use --token-file or ${tokenVariable}.`)
}
const requestedPort = Number(valueAfter('--port') ?? bridgeDefaults.port)
if (!Number.isInteger(requestedPort) || (requestedPort !== 0 && requestedPort < 1024) || requestedPort > 65535) fail('invalid --port (0 picks a free port)')
const hello = parseBridgeHello({
  type: 'hello',
  origin: valueAfter('--origin') ?? 'unknown',
  sampleRateHz: Number(valueAfter('--rate') ?? 1),
  devicePseudonym: valueAfter('--device-pseudonym'),
  adapterVersion: valueAfter('--adapter-version'),
  streamId: valueAfter('--stream-id'),
}) ?? fail('invalid --rate, --origin, --device-pseudonym, --adapter-version or --stream-id')

/** Checks the opened file, not the path, so it cannot be swapped in between. */
function readTokenFile(path: string): string {
  const file = openSync(path, 'r')
  try {
    const stat = fstatSync(file)
    if (!stat.isFile() || stat.size > 1024) fail('--token-file must be a small regular file')
    // Windows reports no usable mode bits; the file's ACL is the operator's responsibility there.
    if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!())) fail('--token-file must belong to you and be readable by you only (chmod 600)')
    return readFileSync(file, 'utf8').trim()
  } finally { closeSync(file) }
}

function loadToken(): { bytes: Uint8Array; generated?: string } {
  const fromEnvironment = process.env[tokenVariable]
  delete process.env[tokenVariable]
  const configured = [fromEnvironment, args.includes('--token-file') ? readTokenFile(valueAfter('--token-file') ?? '') : undefined].filter(text => text !== undefined)
  if (configured.length > 1) fail(`use either --token-file or ${tokenVariable}, not both`)
  const generated = configured.length ? undefined : createBridgeToken()
  try { return { bytes: parseBridgeToken(configured[0] ?? generated!), generated } } catch { fail('the token must be 32 random bytes in unpadded base64url (43 characters)') }
}

let token: ReturnType<typeof loadToken>
try { token = loadToken() } catch (error) { fail(`cannot read --token-file: ${(error as NodeJS.ErrnoException).code ?? 'error'}`) }

let port = requestedPort

function allowedOrigin(origin: string | undefined) {
  // Non-browser clients send no Origin; they still have to prove the token.
  if (origin === undefined) return true
  if (origin === 'tauri://localhost' || origin === 'http://tauri.localhost') return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

/** A rebound DNS name still sends its own name as Host. */
const allowedHost = (request: IncomingMessage) => request.headers.host === `127.0.0.1:${port}` || request.headers.host === `localhost:${port}`

const server = createServer({ headersTimeout: handshakeTimeoutMs, requestTimeout: handshakeTimeoutMs, connectionsCheckingInterval: 1000 }, (request, response) => {
  const status = !allowedHost(request) ? 403 : request.url === '/health' ? 200 : 404
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ ok: status === 200 }))
})
server.maxConnections = 32
// A variable, because the type declarations do not know closeTimeout yet.
const socketOptions = { noServer: true, maxPayload: 4096, closeTimeout: closeTimeoutMs }
const wss = new WebSocketServer(socketOptions)
const unauthenticated = new Set<WebSocket>()

interface Client { socket: WebSocket; frameKey: Uint8Array; seq: number; queuedChars: number; tail: Promise<void> }
let active: Client | null = null

server.on('upgrade', (request, socket, head) => {
  socket.on('error', () => socket.destroy())
  const refuse = (status: string) => {
    socket.once('finish', () => socket.destroy())
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
  if (!allowedHost(request) || !allowedOrigin(request.headers.origin)) return refuse('403 Forbidden')
  if (request.url !== bridgeDefaults.path) return refuse('404 Not Found')
  if (wss.clients.size >= maxConnections || unauthenticated.size >= maxUnauthenticated) return refuse('503 Service Unavailable')
  wss.handleUpgrade(request, socket, head, authenticate)
})

function authenticate(socket: WebSocket) {
  socket.on('error', () => socket.terminate())
  unauthenticated.add(socket)
  const timeout = setTimeout(() => socket.close(1002, 'handshake_timeout'), handshakeTimeoutMs)
  socket.on('close', () => {
    clearTimeout(timeout)
    unauthenticated.delete(socket)
    if (active?.socket === socket) active = null
  })

  let session: Awaited<ReturnType<typeof deriveBridgeSession>> | null = null
  let busy = false
  const step = async (raw: string) => {
    if (!session) {
      const { protocol, nonce } = readMessage(raw, 'client-hello', { protocol: 'string', nonce: 'string' })
      if (protocol !== bridgeProtocol) throw new Error('unsupported_protocol')
      const bridgeNonce = createBridgeNonce()
      session = await deriveBridgeSession(token.bytes, nonce, bridgeNonce, { port, path: bridgeDefaults.path })
      socket.send(JSON.stringify({ type: 'bridge-proof', protocol: bridgeProtocol, nonce: bridgeNonce, proof: session.bridgeProof }))
      return
    }
    const { proof } = readMessage(raw, 'client-proof', { proof: 'string' })
    if (!proofMatches(session.clientProof, proof)) throw new Error('bad_proof')
    clearTimeout(timeout)
    unauthenticated.delete(socket)
    if (active) { socket.close(1013, 'bridge_in_use'); return }
    active = { socket, frameKey: session.frameKey, seq: 0, queuedChars: 0, tail: Promise.resolve() }
    send(active, JSON.stringify({ ...hello, kinds: signalKinds }))
  }
  socket.on('message', (raw, isBinary) => {
    // The client never sends ahead of a reply, and sends nothing once authenticated.
    if (busy || isBinary || active?.socket === socket) { socket.close(1008, 'protocol_error'); return }
    busy = true
    step(String(raw)).then(() => { busy = false }, () => socket.close(1008, 'auth_failed'))
  })
}

function send(client: Client, data: string) {
  if (client.queuedChars + client.socket.bufferedAmount > maxBacklogChars) {
    console.error('Disconnecting a client that is too slow.')
    client.socket.terminate()
    return
  }
  const seq = client.seq++
  client.queuedChars += data.length
  client.tail = client.tail.then(async () => {
    const frame = await sealFrame(client.frameKey, seq, data)
    client.queuedChars -= data.length
    if (client.socket.readyState === client.socket.OPEN) client.socket.send(frame)
  })
}

server.on('error', error => fail(`cannot listen: ${(error as NodeJS.ErrnoException).code ?? error.message}`))
server.listen(requestedPort, '127.0.0.1', () => {
  port = (server.address() as AddressInfo).port
  if (token.generated) console.error(`Token: ${token.generated}\n(A secret for this run only; do not redirect it to a log.)`)
  console.log(`Declared origin: ${hello.origin}; declared source rate: ${hello.sampleRateHz} Hz. The app shows these as unverified.`)
  console.log('Pipe JSONL sample/samples packets via stdin; no samples are stored by this process.')
  console.log(`Tacitweave local bridge listening on ${bridgeUrl(port)}`)
})

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  if (!line.trim()) return
  let packet: unknown
  try { packet = line.length <= bridgeLimits.packetChars ? JSON.parse(line) : null } catch { packet = null }
  const data = isBridgeInput(packet) ? JSON.stringify({ ...packet, sourceId: packet.sourceId ?? 'bci-3-bridge' }) : ''
  if (!data || data.length > bridgeLimits.packetChars) {
    console.error('Ignoring an invalid or oversized packet.')
    return
  }
  if (active) send(active, data)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    for (const socket of wss.clients) socket.close(1001, 'bridge_shutdown')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 1000).unref()
  })
}
