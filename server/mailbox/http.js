'use strict'

/**
 * The invite mailbox's HTTP listener. It runs on loopback behind Caddy,
 * which terminates TLS, strips the `/zapp-invite` prefix and writes no
 * access log. Two sets of routes share it:
 *
 *   v1 (phones, unchanged): POST /put, /list, /ack. Any refusal is 400, the
 *     aggregate limit 429, as before M7. No CORS: phones send no Origin.
 *   v3 (web, sealed):       POST /v3/put, /v3/list, /v3/ack (v3.js), with CORS
 *     for the configured origins only, and M8's statuses: 400 malformed,
 *     403 refused (proof of work, with `powBits`; signature; stale; replay),
 *     413 too large, 429 rate or quota (with retry-after), 503 full.
 *
 * Nothing here logs a request. The depositor's address is read from the
 * TLS terminator's header (`sourceHeader`), salted and hashed in memory and
 * only used to cap and rank depositors for eviction (store.js). Every failure is
 * caught per request, so malformed input can't take the process down.
 */

const http = require('http')
const net = require('net')
const crypto = require('crypto')
const { ApiError } = require('../blind-api/holds')
const { aggregateLimiter, readBody, parseJson } = require('../blind-api/http')
const v1 = require('./v1')

const PREFLIGHT_MAX_AGE = 600
const V1_BODY = v1.MAX_HTTP_BODY_BYTES
// A full 96 KiB box is 128 KiB of base64, plus the stamp and the JSON.
const V3_PUT_BODY = 136 * 1024
const V3_READ_BODY = 16 * 1024

/**
 * One source per IPv4 address or IPv6 /64: a single host is routinely given
 * a whole /64, so counting each IPv6 address apart would hand one flooder
 * endless sources (and fresh daily caps).
 * @param {string} address
 */
function sourceAddress (address) {
  return prefix(address, 4, '/64')
}

/**
 * The block a source is ranked in for eviction (store.js): an IPv6 /48,
 * else the source itself. A /48 holds 65,536 /64s, so a flood spread thin
 * over them, each /64 holding less than one honest invite, still ranks as
 * the one large source it is. Daily caps stay per source.
 * @param {string} address
 */
function sourceGroup (address) {
  return prefix(address, 3, '/48')
}

function prefix (address, groupCount, suffix) {
  const a = address.split('%')[0]
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a)
  if (mapped) return mapped[1]
  if (!net.isIPv6(a)) return a
  const [head, tail] = a.toLowerCase().split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const groups = tail === undefined ? h : [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t]
  return groups.slice(0, groupCount).map(g => parseInt(g, 16).toString(16)).join(':') + '::' + suffix
}

/**
 * A depositor as the store takes it, salted and hashed: its source, and the
 * group it is ranked in (the same hash unless it is IPv6).
 * @param {Buffer} salt per process
 * @param {string} address
 * @returns {{ id: string, group: string }}
 */
function hashSource (salt, address) {
  const hash = value => crypto.createHmac('sha256', salt).update(value).digest('hex').slice(0, 16)
  const source = sourceAddress(address)
  const group = sourceGroup(address)
  const id = hash(source)
  return { id, group: group === source ? id : hash(group) }
}

/**
 * @param {object} o
 * @param {object} o.config resolved config
 * @param {import('./store').MailboxStore} o.store
 * @param {import('./v3').MailboxV3} o.v3
 * @param {import('./nonces').NonceTable} o.nonces
 * @param {import('../blind-api/metrics').Metrics} o.metrics
 * @param {() => number} [o.now]
 */
function createMailboxHttp ({ config, store, v3, nonces, metrics, now = Date.now }) {
  // One ceiling for the phones' routes, as before M7, and an overload guard
  // for the web's: a flood of web requests must not 429 the phones, and junk
  // must not 429 the web (deposits have their own limit, after the work).
  const allowV1 = aggregateLimiter(config.maxHttpRequestsPerMinute, now)
  const allowV3 = aggregateLimiter(config.maxV3RequestsPerMinute, now)
  const origins = new Set(config.corsOrigins)
  const salt = crypto.randomBytes(32)

  const v1Routes = new Map([
    ['/put', (body, source) => {
      store.put(v1.readRecipient(body), v1.readEnvelope(body), null, source)
      metrics.inc('v1.stored')
      return { ok: true }
    }],
    ['/list', body => store.list(v1.verifyAuth(body, 'list', nonces, now()))],
    ['/ack', body => {
      const identity = v1.verifyAuth(body, 'ack', nonces, now())
      metrics.inc('v1.acked', store.ack(identity, body.ids))
      return { ok: true }
    }]
  ])
  const v3Routes = new Map([
    ['/v3/put', { max: V3_PUT_BODY, run: (body, source) => v3.deposit(body, source) }],
    ['/v3/list', { max: V3_READ_BODY, run: body => v3.list(body) }],
    ['/v3/ack', { max: V3_READ_BODY, run: body => v3.ack(body) }]
  ])

  function sourceOf (request) {
    let address = ''
    if (config.sourceHeader) {
      const header = request.headers[config.sourceHeader]
      // The terminator appends what it saw last; anything before is the client's say.
      if (typeof header === 'string') address = header.split(',').pop().trim()
    }
    if (!address) address = request.socket.remoteAddress || ''
    return hashSource(salt, address)
  }

  function send (response, status, body, headers = {}) {
    const raw = JSON.stringify(body)
    response.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(raw),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers
    })
    response.end(raw)
  }

  function cors (request) {
    const origin = request.headers.origin
    if (origin === undefined) return { ok: true, headers: {} }
    if (!origins.has(origin)) return { ok: false, headers: { vary: 'Origin' } }
    return { ok: true, headers: { 'access-control-allow-origin': origin, vary: 'Origin' } }
  }

  /** The phones' routes, answered exactly as before M7. */
  async function handleV1 (request, response, route) {
    if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' })
    if (!allowV1()) {
      metrics.inc('http.limited')
      return send(response, 429, { error: 'rate limited' })
    }
    try {
      const body = parseJson(await readBody(request, V1_BODY))
      return send(response, 200, await route(body, sourceOf(request)))
    } catch (err) {
      metrics.inc('v1.refused')
      if (err instanceof ApiError && err.status === 413) {
        response.on('finish', () => request.destroy())
        return send(response, 400, { error: 'invalid mailbox request' }, { connection: 'close' })
      }
      return send(response, 400, { error: 'invalid mailbox request' })
    }
  }

  async function handleV3 (request, response, route) {
    const policy = cors(request)
    if (request.method === 'OPTIONS') {
      if (!policy.ok) return send(response, 403, { error: 'origin not allowed' }, policy.headers)
      response.writeHead(204, {
        ...policy.headers,
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': String(PREFLIGHT_MAX_AGE),
        'cache-control': 'no-store'
      })
      return response.end()
    }
    if (!policy.ok) {
      metrics.inc('http.origin')
      return send(response, 403, { error: 'origin not allowed' }, policy.headers)
    }
    if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' }, { ...policy.headers, allow: 'POST' })
    if (!allowV3()) {
      metrics.inc('http.limited')
      return send(response, 429, { error: 'rate limited' }, { ...policy.headers, 'retry-after': '60' })
    }
    try {
      const body = parseJson(await readBody(request, route.max))
      const result = await route.run(body, sourceOf(request))
      return send(response, 200, result, policy.headers)
    } catch (err) {
      if (!(err instanceof ApiError)) {
        metrics.inc('http.500')
        return send(response, 500, { error: 'internal error' }, policy.headers)
      }
      metrics.inc('http.' + err.status)
      let headers = policy.headers
      if (err.status === 429) headers = { ...headers, 'retry-after': /recipient|daily/.test(err.message) ? '3600' : '60' }
      if (err.status === 503) headers = { ...headers, 'retry-after': '3600' }
      if (err.status === 413) {
        // Don't drain an oversized body: answer and drop the connection.
        headers = { ...headers, connection: 'close' }
        response.on('finish', () => request.destroy())
      }
      return send(response, err.status, { error: err.message, ...(err.extra || {}) }, headers)
    }
  }

  async function handle (request, response) {
    const path = String(request.url || '').split('?')[0].replace(/\/+$/, '')
    const old = v1Routes.get(path.replace(/^\/+/, '/'))
    if (old) return handleV1(request, response, old)
    const route = v3Routes.get(path)
    if (route) return handleV3(request, response, route)
    const policy = cors(request)
    return send(response, request.method === 'OPTIONS' ? 403 : 404, { error: 'not found' }, policy.headers)
  }

  const server = http.createServer({
    requestTimeout: config.requestTimeoutMs,
    headersTimeout: config.requestTimeoutMs,
    keepAliveTimeout: 5000,
    maxHeaderSize: 8192
  }, (request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'internal error' })
      else response.destroy()
    })
  })
  server.maxConnections = config.maxConnections
  server.maxHeadersCount = 32
  server.on('clientError', (err, socket) => {
    metrics.inc('http.clientError')
    if (err && err.code === 'ECONNRESET') return socket.destroy()
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n')
    else socket.destroy()
  })
  return server
}

module.exports = { createMailboxHttp, sourceAddress, sourceGroup, hashSource, V3_PUT_BODY, V3_READ_BODY }
