'use strict'

/**
 * The sealed v3 mailbox's requests (v4 plan D1, d, g, h; PR M7). The bytes
 * are the client's own code (core/lib/v3/mailbox.js and pow.js, copied into
 * blind-api/wire/ so server/ deploys on its own):
 *
 *   POST /v3/put   { v: 3, to: hex tag, box: base64, pow }
 *                  → { ok: true, id }            (the same id on a retry)
 *   POST /v3/list  signed { v: 3, action: 'list', identity, ts, nonce, ids: [], sig }
 *                  → { entries: [{ id, box }], more }
 *   POST /v3/ack   signed { ..., action: 'ack', ids: [id, …] } → { ok: true }
 *
 * The server never learns who deposited: the sender is inside the box. It
 * files the box under the tag, a hash of the recipient's key, and needs the
 * recipient's signature (whose key hashes to that tag) to list or delete.
 */

const b4a = require('b4a')
const crypto = require('crypto')
const { ApiError } = require('../blind-api/holds')
const { KeyedLimiter } = require('../blind-api/limits')
const wire = require('../blind-api/wire/mailbox')
const { mailboxRecipientTag } = require('../blind-api/wire/kdf')
const { verifyDepositStamp } = require('../blind-api/wire/pow')
const { MailboxError } = require('./store')

const HEX64 = /^[0-9a-f]{64}$/
const HEX32 = /^[0-9a-f]{32}$/
const HEX128 = /^[0-9a-f]{128}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
// crypto_box_seal overhead (48) + version, sender, signature, and "{}".
const MIN_BOX_BYTES = 48 + 1 + 32 + 64 + 2
const AUTH_MAX_AGE_MS = 5 * 60 * 1000
const MAX_ACK_IDS = 100
const MAX_IDENTICAL_REQUESTS = 3
// A page carries at least one entry, so one full group invite (128 KiB of
// base64) always fits; over Nym (about 15 KiB/s) this is about 10 s.
const MAX_LIST_BYTES = 160 * 1024

const STATUS = { invalid: 400, quota: 429, daily: 429, 'recipient-full': 429, full: 503, depositLimited: 429 }

function decodeBox (value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64.test(value)) {
    throw new ApiError(400, 'mailbox: box must be base64')
  }
  if (value.length > Math.ceil(wire.MAX_BOX_BYTES / 3) * 4) throw new ApiError(413, 'mailbox: box too large')
  const box = Buffer.from(value, 'base64')
  if (box.toString('base64') !== value) throw new ApiError(400, 'mailbox: box must be base64')
  if (box.byteLength < MIN_BOX_BYTES) throw new ApiError(400, 'mailbox: box too small')
  if (box.byteLength > wire.MAX_BOX_BYTES) throw new ApiError(413, 'mailbox: box too large')
  return box
}

class MailboxV3 {
  /**
   * @param {object} o
   * @param {import('./store').MailboxStore} o.store
   * @param {object} o.config resolved config
   * @param {import('./nonces').NonceTable} o.nonces
   * @param {import('../blind-api/metrics').Metrics} o.metrics
   * @param {() => number} [o.now]
   */
  constructor ({ store, config, nonces, metrics, now = Date.now }) {
    this.store = store
    this.config = config
    this.nonces = nonces
    this.metrics = metrics
    this.now = now
    this.reads = new KeyedLimiter({ ratePerMinute: config.readsPerIdentityPerMinute, maxKeys: 50000, now })
    this.deposits = new KeyedLimiter({ ratePerMinute: config.v3DepositsPerMinute, maxKeys: 1, now })
  }

  deposit (body, source) {
    if (body.v !== wire.VERSION) throw new ApiError(400, 'mailbox: unsupported version')
    if (typeof body.to !== 'string' || !HEX64.test(body.to)) throw new ApiError(400, 'mailbox: bad recipient tag')
    const box = decodeBox(body.box)
    try {
      verifyDepositStamp(body.pow, { to: body.to, box, bits: this.config.powBits })
    } catch (err) {
      this.metrics.inc('v3.pow')
      throw new ApiError(403, err.message, { powBits: this.config.powBits })
    }
    // Shared by every depositor, so charged only once the work is done, and
    // only for a new box: the stamp binds the box, not the time, so one
    // stamped deposit sent again and again would otherwise spend it all.
    const { id, duplicate } = this._store(() => this.store.putV3(body.to, box, source, () => this.deposits.take('*')))
    this.metrics.inc(duplicate ? 'v3.duplicate' : 'v3.stored')
    return { ok: true, id }
  }

  list (body) {
    const tag = this._auth(body, 'list')
    if (body.ids.length !== 0) throw new ApiError(400, 'mailbox: list takes no ids')
    this.metrics.inc('v3.list')
    return this.store.listV3(tag, MAX_LIST_BYTES)
  }

  ack (body) {
    const tag = this._auth(body, 'ack')
    const removed = this.store.ackV3(tag, body.ids)
    this.metrics.inc('v3.acked', removed)
    return { ok: true }
  }

  /** The recipient's signature, freshness, replay and rate; returns its tag. */
  _auth (body, action) {
    if (body.v !== wire.VERSION || body.action !== action || typeof body.identity !== 'string' ||
        !HEX64.test(body.identity) || !Number.isSafeInteger(body.ts) || typeof body.nonce !== 'string' ||
        !HEX32.test(body.nonce) || typeof body.sig !== 'string' || !HEX128.test(body.sig) ||
        !Array.isArray(body.ids) || body.ids.length > MAX_ACK_IDS || body.ids.some(id => typeof id !== 'string' || !HEX32.test(id))) {
      throw new ApiError(400, 'mailbox: malformed request')
    }
    if (Math.abs(this.now() - body.ts) > AUTH_MAX_AGE_MS) throw new ApiError(403, 'mailbox: stale request')
    // Signature first, so an unauthenticated caller reaches neither the
    // nonce table nor the per-identity limiter.
    if (!wire.verifyAuthRequest(body)) throw new ApiError(403, 'mailbox: bad signature')
    const digest = crypto.createHash('sha256').update(body.sig).digest('hex')
    if (!this.nonces.use('v3:' + body.identity + ':' + body.nonce, digest, MAX_IDENTICAL_REQUESTS)) {
      throw new ApiError(403, 'mailbox: replayed request')
    }
    if (!this.reads.take(body.identity)) {
      this.metrics.inc('v3.readLimited')
      throw new ApiError(429, 'mailbox: rate limited')
    }
    return b4a.toString(mailboxRecipientTag(body.identity), 'hex')
  }

  _store (fn) {
    try {
      return fn()
    } catch (err) {
      if (err instanceof MailboxError) {
        this.metrics.inc('v3.' + err.code)
        throw new ApiError(STATUS[err.code] || 400, 'mailbox: ' + err.message.replace(/^invite mailbox /, ''))
      }
      throw err
    }
  }
}

module.exports = { MailboxV3, MAX_LIST_BYTES, MIN_BOX_BYTES, AUTH_MAX_AGE_MS, MAX_ACK_IDS }
