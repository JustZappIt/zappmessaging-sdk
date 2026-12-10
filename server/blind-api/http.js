'use strict'

/**
 * The blind-peer HTTPS API's listener (plan b2 point 9). It runs on loopback
 * behind Caddy, which terminates TLS and writes no access log; the web app
 * reaches it through mixFetch.
 *
 *   POST /v3/blind/hold   → { ok: true } | { ok: true, purged: true }
 *   POST /v3/blind/ack    → { ok: true }
 *   POST /v3/blind/history → a page of the signed listing (M9, history.js)
 *   OPTIONS               → CORS preflight, for the configured origins only
 *
 * Errors are { error } with 400 (malformed), 403 (refused: bad signature,
 * stale, replayed, token not held, proof of work), 404, 405, 413 (too large),
 * 429 (rate limited, with retry-after) and 503 (full). A refused proof of
 * work also carries the server's `powBits`.
 *
 * Nothing here logs a request: no address, no key, no body. Every failure is
 * caught per request, so malformed input can't take the process down.
 * Further routes register through `routes` (index.js adds M9's listing).
 */

const http = require('http')
const { ApiError } = require('./holds')

const PREFLIGHT_MAX_AGE = 600

function createRoutes (holds) {
  return new Map([
    ['/v3/blind/hold', body => holds.hold(body)],
    ['/v3/blind/ack', body => holds.ack(body)]
  ])
}

/** Fixed one-minute window over every request, whatever the route. */
function aggregateLimiter (maxPerMinute, now) {
  let windowStart = now()
  let count = 0
  return () => {
    const t = now()
    if (t - windowStart >= 60000) {
      windowStart = t
      count = 0
    }
    if (count >= maxPerMinute) return false
    count++
    return true
  }
}

function readBody (request, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length'])
    if (Number.isFinite(declared) && declared > maxBytes) return reject(new ApiError(413, 'request too large'))
    const chunks = []
    let length = 0
    request.on('data', chunk => {
      length += chunk.length
      if (length > maxBytes) {
        request.removeAllListeners('data')
        request.resume()
        reject(new ApiError(413, 'request too large'))
        return
      }
      chunks.push(chunk)
    })
    request.on('error', () => reject(new ApiError(400, 'request aborted')))
    request.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

function parseJson (raw) {
  let body
  try {
    body = JSON.parse(raw.toString('utf8'))
  } catch (_) {
    throw new ApiError(400, 'invalid json')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'body must be an object')
  return body
}

/**
 * @param {object} o
 * @param {Map<string, (body: object) => Promise<object>>} o.routes
 * @param {object} o.config resolved config
 * @param {object} o.metrics
 * @param {() => number} [o.now]
 */
function createHttpServer ({ routes, config, metrics, now = Date.now }) {
  const allow = aggregateLimiter(config.maxRequestsPerMinute, now)
  const origins = new Set(config.corsOrigins)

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

  async function handle (request, response) {
    const path = String(request.url || '').split('?')[0].replace(/\/+$/, '')
    const policy = cors(request)
    if (request.method === 'OPTIONS') {
      if (!policy.ok || !routes.has(path)) return send(response, 403, { error: 'origin not allowed' }, policy.headers)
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
    const route = routes.get(path)
    if (!route) return send(response, 404, { error: 'not found' }, policy.headers)
    if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' }, { ...policy.headers, allow: 'POST' })
    if (!allow()) {
      metrics.inc('http.limited')
      return send(response, 429, { error: 'rate limited' }, { ...policy.headers, 'retry-after': '60' })
    }
    try {
      const body = parseJson(await readBody(request, config.maxBodyBytes))
      const result = await route(body)
      metrics.inc('http.ok')
      return send(response, 200, result, policy.headers)
    } catch (err) {
      if (err instanceof ApiError) {
        metrics.inc('http.' + err.status)
        let headers = err.status === 429 ? { ...policy.headers, 'retry-after': '60' } : policy.headers
        if (err.status === 413) {
          // Don't drain an oversized body: answer and drop the connection.
          headers = { ...headers, connection: 'close' }
          response.on('finish', () => request.destroy())
        }
        return send(response, err.status, { error: err.message, ...(err.extra || {}) }, headers)
      }
      metrics.inc('http.500')
      return send(response, 500, { error: 'internal error' }, policy.headers)
    }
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

module.exports = { createHttpServer, createRoutes, aggregateLimiter, readBody, parseJson }
