'use strict'

/**
 * The push API's logic (plan e, g). Every handler takes the parsed JSON body
 * and returns `{ status, body }`, or throws ApiError. Binary values travel as
 * base64url strings.
 *
 *   vapid       {}                                → 200 { key }
 *   register    { endpoint, keys: { p256dh, auth }, vapidKey }
 *                                                 → 201 { id, secret, tokenKey, maxTokenTtlMs }
 *   status      { id, secret }                    → 200 { ok } | 410 gone | 410 stale-key
 *   unregister  { id, secret }                    → 200 { ok }
 *   revoke      { id, secret, tokens: [token…] }  → 200 { revoked, invalid }
 *   ping        { token }                         → 202 { ok }
 *
 * A token that can't work any more (unknown subscription, bad tag, expired,
 * revoked, stale key) is answered 410, so the holder forgets it. 429 is a rate
 * limit, 503 a full bound, 403 a wrong secret, 400 a malformed request.
 */

const tokens = require('./token')

class ApiError extends Error {
  constructor (status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

const B64URL = /^[A-Za-z0-9_-]+$/

function bytes (value, length, name) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(length / 3) + 4 || !B64URL.test(value)) throw new ApiError(400, 'bad-' + name)
  const buf = Buffer.from(value, 'base64url')
  if (buf.length !== length || buf.toString('base64url') !== value) throw new ApiError(400, 'bad-' + name)
  return buf
}

function object (body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'bad-request')
  return body
}

class PushService {
  constructor ({ config, store, keys, limits, sender, metrics, now = Date.now }) {
    this.config = config
    this.store = store
    this.keys = keys
    this.limits = limits
    this.sender = sender
    this.metrics = metrics
    this.now = now
  }

  vapid () {
    return { status: 200, body: { key: this.keys.current.publicKeyText } }
  }

  register (raw) {
    const body = object(raw)
    const endpoint = this._endpoint(body.endpoint)
    const keys = object(body.keys)
    const p256dh = bytes(keys.p256dh, 65, 'p256dh')
    if (p256dh[0] !== 4) throw new ApiError(400, 'bad-p256dh')
    bytes(keys.auth, 16, 'auth')
    const keyId = this.keys.idOfCurrent(body.vapidKey)
    if (!keyId) {
      this.metrics.inc('registerStaleKey')
      throw new ApiError(410, 'stale-key')
    }
    if (!this.limits.register()) throw new ApiError(429, 'rate-limited')
    const added = this.store.add({ endpoint, keyId })
    if (!added) throw new ApiError(503, 'full')
    this.metrics.inc('registered')
    return {
      status: 201,
      body: {
        id: added.id.toString('base64url'),
        secret: added.secret.toString('base64url'),
        tokenKey: added.tokenKey.toString('base64url'),
        maxTokenTtlMs: this.config.maxTokenTtlMs
      }
    }
  }

  status (raw) {
    const record = this._manage(raw)
    if (record.stale || record.keyId !== this.keys.current.id) throw new ApiError(410, 'stale-key')
    return { status: 200, body: { ok: true } }
  }

  unregister (raw) {
    let record
    try {
      record = this._manage(raw)
    } catch (err) {
      if (err.status === 410) return { status: 200, body: { ok: true } }
      throw err
    }
    this.store.remove(record.id)
    this.limits.forget(record.id)
    this.metrics.inc('unregistered')
    return { status: 200, body: { ok: true } }
  }

  revoke (raw) {
    const body = object(raw)
    const record = this._manage(body)
    const list = body.tokens
    if (!Array.isArray(list) || list.length === 0 || list.length > this.config.maxRevokeBatch) throw new ApiError(400, 'bad-tokens')
    const key = Buffer.from(record.tokenKey, 'hex')
    let revoked = 0
    let invalid = 0
    for (const text of list) {
      let parsed = null
      try {
        parsed = tokens.parse(bytes(text, tokens.TOKEN_BYTES, 'token'))
      } catch (_) {}
      if (!parsed || parsed.id.toString('hex') !== record.id || !tokens.verify(parsed, key)) {
        invalid++
        continue
      }
      // An expired token needs no entry: the ping check refuses it anyway.
      if (parsed.expiresAt > this.now()) {
        const done = this.store.revoke(record, parsed.tokenId.toString('hex'), parsed.expiresAt)
        if (done === 'full') {
          this.metrics.inc('revocationsFull')
          throw new ApiError(503, 'revocations-full')
        }
      }
      revoked++
    }
    this.metrics.inc('revoked', revoked)
    return { status: 200, body: { revoked, invalid } }
  }

  ping (raw) {
    const body = object(raw)
    const token = bytes(body.token, tokens.TOKEN_BYTES, 'token')
    const parsed = tokens.parse(token)
    if (!parsed) throw new ApiError(400, 'bad-token')
    const record = this.store.get(parsed.id.toString('hex'))
    const now = this.now()
    const tokenId = parsed.tokenId.toString('hex')
    if (!record ||
        !tokens.verify(parsed, Buffer.from(record.tokenKey, 'hex')) ||
        parsed.expiresAt <= now ||
        parsed.expiresAt > now + this.config.maxTokenTtlMs ||
        this.store.isRevoked(record, tokenId) ||
        record.stale ||
        !this.keys.forId(record.keyId)) {
      this.metrics.inc('pingsGone')
      throw new ApiError(410, 'gone')
    }
    const key = record.id + tokenId
    if (!this.limits.token(key)) {
      this.metrics.inc('pingsLimitedToken')
      throw new ApiError(429, 'rate-limited')
    }
    // The daily cap and the token's share count pushes sent, so a ping that
    // joins a push already waiting costs neither (M5). Past either, a ping is
    // refused whether or not a push is waiting: a 202 there would tell the
    // sender that someone else had just pinged.
    const refused = this.limits.pushRefused(record.id, key)
    if (refused) {
      this.metrics.inc(refused === 'share' ? 'pingsLimitedShare' : 'pingsLimitedDaily')
      throw new ApiError(429, 'rate-limited')
    }
    if (!this.sender.ping(record, key)) throw new ApiError(503, 'busy')
    this.metrics.inc('pingsAccepted')
    return { status: 202, body: { ok: true } }
  }

  /** The record a management call names, after its secret and rate checks. */
  _manage (raw) {
    const body = object(raw)
    const id = bytes(body.id, 16, 'id').toString('hex')
    const secret = bytes(body.secret, 32, 'secret')
    const record = this.store.auth(id, secret)
    if (record === null) throw new ApiError(410, 'gone')
    if (record === 'forbidden') {
      this.metrics.inc('forbidden')
      throw new ApiError(403, 'forbidden')
    }
    if (!this.limits.subscriptionCall(record.id)) throw new ApiError(429, 'rate-limited')
    return record
  }

  _endpoint (value) {
    if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > this.config.maxEndpointBytes) throw new ApiError(400, 'bad-endpoint')
    let url
    try {
      url = new URL(value)
    } catch (_) {
      throw new ApiError(400, 'bad-endpoint')
    }
    const insecure = this.config.insecureEndpointsForTests === true && url.protocol === 'http:'
    if ((url.protocol !== 'https:' && !insecure) || url.username || url.password || url.hash || url.href !== value) throw new ApiError(400, 'bad-endpoint')
    if (url.port && !insecure && url.port !== '443') throw new ApiError(400, 'bad-endpoint')
    const host = url.hostname
    const allowed = this.config.endpointHosts.some(h => h.startsWith('.') ? host.endsWith(h) && host.length > h.length : host === h)
    if (!allowed) {
      this.metrics.inc('registerHostRefused')
      throw new ApiError(403, 'endpoint-host')
    }
    return value
  }
}

module.exports = { PushService, ApiError }
