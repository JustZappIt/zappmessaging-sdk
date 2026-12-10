'use strict'

/**
 * Push sender test fixtures: the server in-process on loopback, a fake push
 * service (a plain HTTP server standing in for FCM, Mozilla and Apple; nothing
 * real is ever contacted), a controllable clock, and the client's HTTP seam
 * (M5's jsonCall shape: JSON POST, err.status on non-2xx, route class kept).
 */

const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { createPushServer } = require('../../../server/push')
const { VapidKey, VapidKeys } = require('../../../server/push/vapid')
const { httpsTransport } = require('../../../server/push/sender')

const SUBJECT = 'mailto:push-ops@example.invalid'
const ORIGIN = 'https://app.example.invalid'

function clock (start = Date.UTC(2026, 11, 10, 12, 0, 0)) {
  const c = { t: start, now: () => c.t, advance: (ms) => { c.t += ms } }
  return c
}

/** A stand-in push service. `status(path)` picks each answer (default 201). */
async function fakePushService () {
  const svc = {
    requests: [],
    answers: new Map(), // path -> status or { status, headers }
    delayMs: 0, // how long each answer takes
    server: null,
    base: null
  }
  svc.server = http.createServer((req, res) => {
    let bytes = 0
    req.on('data', (c) => { bytes += c.length })
    req.on('end', () => {
      svc.requests.push({ path: req.url, method: req.method, headers: req.headers, bytes })
      const a = svc.answers.get(req.url) ?? 201
      const { status, headers = {} } = typeof a === 'number' ? { status: a } : a
      setTimeout(() => {
        res.writeHead(status, headers)
        res.end()
      }, svc.delayMs)
    })
  })
  await new Promise(resolve => svc.server.listen(0, '127.0.0.1', resolve))
  svc.base = 'http://127.0.0.1:' + svc.server.address().port
  svc.endpoint = (name) => svc.base + '/push/' + name
  svc.close = () => new Promise(resolve => { svc.server.closeAllConnections?.(); svc.server.close(() => resolve()) })
  return svc
}

function subscriptionKeys () {
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.generateKeys()
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
}

/**
 * Start a push server. Options: `config` overrides, `keys` (VapidKeys),
 * `clock`, `dataDir` (true for a fresh temp dir), `timers` (the sender's).
 */
async function startPush (opts = {}) {
  const svc = opts.service || await fakePushService()
  const c = opts.clock || clock()
  const keys = opts.keys || new VapidKeys({ current: VapidKey.generate() })
  const dataDir = opts.dataDir === true ? fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-push-')) : (opts.dataDir || null)
  const logs = []
  const push = createPushServer({
    config: {
      port: 0,
      vapidSubject: SUBJECT,
      allowedOrigins: [ORIGIN],
      endpointHosts: ['127.0.0.1'],
      insecureEndpointsForTests: true,
      dataDir,
      persistDebounceMs: 10,
      ...(opts.config || {})
    },
    keys,
    now: c.now,
    transport: httpsTransport({ timeoutMs: 5000, lib: http }),
    timers: opts.timers,
    log: (line) => logs.push(line)
  })
  const { port } = await push.listen()
  const url = 'http://127.0.0.1:' + port
  const calls = []

  async function raw (p, { method = 'POST', body, headers = {} } = {}) {
    const res = await fetch(url + p, {
      method,
      headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch (_) {}
    return { status: res.status, headers: res.headers, json, text }
  }

  /** The client seam: call(cls, path, body). */
  async function call (cls, p, body) {
    calls.push({ cls, path: p })
    const res = await raw(p, { body })
    if (res.status < 200 || res.status >= 300) {
      const err = new Error('HTTP ' + res.status + (res.json && res.json.error ? ': ' + res.json.error : ''))
      err.status = res.status
      throw err
    }
    return res.json || {}
  }

  async function register (name, extra = {}) {
    const res = await raw('/v1/push/register', { body: { endpoint: svc.endpoint(name), keys: subscriptionKeys(), vapidKey: keys.current.publicKeyText, ...extra } })
    return res
  }

  async function stop () {
    await push.close()
    if (!opts.service) await svc.close()
    if (opts.dataDir === true) fs.rmSync(dataDir, { recursive: true, force: true })
  }

  return { push, svc, clock: c, keys, url, raw, call, calls, register, logs, dataDir, stop }
}

module.exports = { startPush, fakePushService, clock, subscriptionKeys, SUBJECT, ORIGIN }
