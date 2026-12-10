'use strict'

/**
 * The push sender's HTTP listener. It binds to loopback; on the Pi, Caddy
 * terminates TLS in front of it and writes no access log (README.md). The web
 * app reaches it over mixFetch, or directly after the session's Yes (W7).
 *
 *   GET|POST /v1/push/vapid       POST /v1/push/register   POST /v1/push/status
 *   POST /v1/push/unregister      POST /v1/push/revoke     POST /v1/push/ping
 *   OPTIONS                       CORS preflight
 *
 * CORS: a request carrying an Origin is served only for the configured
 * origins (403 otherwise); one without (mixFetch, curl) is served. Errors are
 * `{ error }`. Nothing here logs a request: no address, no body, no header.
 * Every failure is caught per request, so malformed input can't crash it.
 */

const http = require('http')
const { ApiError } = require('./service')

const PREFIX = '/v1/push/'
const ROUTES = ['vapid', 'register', 'status', 'unregister', 'revoke', 'ping']
const PREFLIGHT_MAX_AGE = 600
const BODY_TIMEOUT_MS = 10000

function readBody (req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > maxBytes) return reject(new ApiError(413, 'too-large'))
    const chunks = []
    let length = 0
    const timer = setTimeout(() => reject(new ApiError(408, 'timeout')), BODY_TIMEOUT_MS)
    req.on('data', chunk => {
      length += chunk.length
      if (length > maxBytes) {
        clearTimeout(timer)
        req.removeAllListeners('data')
        req.resume()
        reject(new ApiError(413, 'too-large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

function parseJson (buf) {
  if (buf.length === 0) return {}
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch (_) {
    throw new ApiError(400, 'bad-json')
  }
}

function createHttpServer ({ service, config, limits, metrics }) {
  const origins = new Set(config.allowedOrigins)

  function cors (req, res) {
    const origin = req.headers.origin
    if (origin === undefined) return true
    if (!origins.has(origin)) return false
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    return true
  }

  function send (res, status, body) {
    if (res.headersSent || res.destroyed) return
    const data = JSON.stringify(body)
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(data),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(status === 429 ? { 'Retry-After': '20' } : {})
    })
    res.end(data)
  }

  async function handle (req, res) {
    if (!cors(req, res)) {
      metrics.inc('httpOriginRefused')
      return send(res, 403, { error: 'origin' })
    }
    const url = req.url || ''
    const name = url.startsWith(PREFIX) ? url.slice(PREFIX.length) : null
    if (!name || !ROUTES.includes(name)) return send(res, 404, { error: 'not-found' })

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type',
        'Access-Control-Max-Age': String(PREFLIGHT_MAX_AGE)
      })
      return res.end()
    }
    const getVapid = req.method === 'GET' && name === 'vapid'
    if (req.method !== 'POST' && !getVapid) return send(res, 405, { error: 'method' })
    if (!limits.request()) {
      metrics.inc('httpLimited')
      return send(res, 429, { error: 'rate-limited' })
    }
    const body = getVapid ? {} : parseJson(await readBody(req, config.maxBodyBytes))
    const result = service[name](body)
    metrics.inc('http.' + name + '.' + result.status)
    send(res, result.status, result.body)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      const status = err instanceof ApiError ? err.status : 500
      metrics.inc('httpError.' + status)
      send(res, status, { error: err instanceof ApiError ? err.code : 'internal' })
    })
  })
  server.headersTimeout = 15000
  server.requestTimeout = 20000
  server.keepAliveTimeout = 5000
  server.maxHeadersCount = 50
  server.on('clientError', (_, socket) => {
    metrics.inc('httpClientErrors')
    socket.destroy()
  })
  return server
}

module.exports = { createHttpServer, PREFIX, ROUTES }
