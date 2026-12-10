'use strict'

/**
 * VAPID (RFC 8292) with node:crypto only: an ES256 JWT per push-service
 * origin, sent as `Authorization: vapid t=<jwt>, k=<public key>`.
 *
 * Keys are P-256 private keys in PKCS#8 PEM files (scripts/generate-vapid-key.js).
 * The server holds a current key and, during a rotation, optionally the
 * previous one: subscriptions made under the previous key still get pushes,
 * signed with it, until their browser re-subscribes under the current key.
 * A subscription under any other key is stale and is answered 410.
 */

const crypto = require('crypto')
const fs = require('fs')

const JWT_LIFETIME_S = 12 * 60 * 60 // RFC 8292 §2: at most 24 hours
const JWT_REUSE_S = 60 * 60 // re-sign when less than this is left
const MAX_CACHED_JWTS = 256

function b64url (buf) {
  return Buffer.from(buf).toString('base64url')
}

class VapidKey {
  constructor (privateKey) {
    if (!privateKey || privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error('vapid: the key must be a P-256 (prime256v1) private key')
    }
    const jwk = privateKey.export({ format: 'jwk' })
    this.privateKey = privateKey
    this.publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])
    if (this.publicKey.length !== 65) throw new Error('vapid: unexpected public key size')
    this.publicKeyText = b64url(this.publicKey)
    /** A short stable id stored with each subscription. */
    this.id = crypto.createHash('sha256').update(this.publicKey).digest('hex').slice(0, 16)
    this._jwts = new Map() // audience -> { jwt, exp }
  }

  static fromPem (pem) {
    return new VapidKey(crypto.createPrivateKey({ key: pem, format: 'pem' }))
  }

  static fromFile (file) {
    return VapidKey.fromPem(fs.readFileSync(file, 'utf8'))
  }

  static generate () {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    return new VapidKey(privateKey)
  }

  toPem () {
    return this.privateKey.export({ format: 'pem', type: 'pkcs8' })
  }

  /** The Authorization header for a push to `endpoint`. */
  authorization (endpoint, subject, nowMs) {
    const audience = new URL(endpoint).origin
    const now = Math.floor(nowMs / 1000)
    let cached = this._jwts.get(audience)
    if (!cached || cached.exp - now < JWT_REUSE_S) {
      const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
      const exp = now + JWT_LIFETIME_S
      const claims = b64url(JSON.stringify({ aud: audience, exp, sub: subject }))
      const input = header + '.' + claims
      const sig = crypto.sign('sha256', Buffer.from(input), { key: this.privateKey, dsaEncoding: 'ieee-p1363' })
      cached = { jwt: input + '.' + b64url(sig), exp }
      // The allowlist has wildcard hosts (.push.apple.com, .notify.windows.com),
      // so a registrant can make the audiences many: keep the cache bounded.
      if (this._jwts.size >= MAX_CACHED_JWTS) this._jwts.clear()
      this._jwts.set(audience, cached)
    }
    return 'vapid t=' + cached.jwt + ', k=' + this.publicKeyText
  }
}

/** The current key and, optionally, the previous one. */
class VapidKeys {
  constructor ({ current, previous = null }) {
    if (!(current instanceof VapidKey)) throw new Error('vapid: a current key is required')
    this.current = current
    this.previous = previous && previous.id !== current.id ? previous : null
  }

  /** The key for a subscription made under `keyId`, or null when it is stale. */
  forId (keyId) {
    if (keyId === this.current.id) return this.current
    if (this.previous && keyId === this.previous.id) return this.previous
    return null
  }

  /** The current key's id when `text` (base64url) is the current public key. */
  idOfCurrent (text) {
    return typeof text === 'string' && text === this.current.publicKeyText ? this.current.id : null
  }
}

module.exports = { VapidKey, VapidKeys, JWT_LIFETIME_S }
