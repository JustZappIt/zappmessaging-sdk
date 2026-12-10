'use strict'

/**
 * Subscriptions, their token keys and their revocations: everything the push
 * sender keeps (plan b3, the push-server row).
 *
 * - Kept until the user turns notifications off (unregister), or until 30
 *   days pass with no successful delivery. Times are kept rounded down to the
 *   hour, so a seized disk shows no per-ping timing; the sweep allows for the
 *   rounding, so nothing goes early and nothing stays more than about two
 *   hours late.
 * - Per subscription: an id, the hash of its management secret, its token key,
 *   the endpoint, the VAPID key id it was made under, and revoked token ids
 *   until those tokens expire. Not stored: the browser's p256dh and auth keys
 *   (the push body is empty, so they are never needed), IPs, origins.
 * - Bounded: a cap on subscriptions, on revocations per subscription and in
 *   all. When full, the oldest subscription that has never had a delivery is
 *   evicted first; one that works is never evicted for a newcomer.
 * - One JSON file, written atomically (temporary file, then rename), mode 0600.
 */

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const HOUR_MS = 60 * 60 * 1000
const FILE = 'subscriptions.json'
const HEX = (n) => new RegExp('^[0-9a-f]{' + n + '}$')
const ID_RE = HEX(32)
const H64_RE = HEX(64)
const TOKEN_ID_RE = HEX(16)

const hourOf = (ms) => Math.floor(ms / HOUR_MS) * HOUR_MS
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest()

class SubscriptionStore {
  constructor ({ config, now = Date.now, metrics }) {
    this.config = config
    this.now = now
    this.metrics = metrics
    this.subs = new Map() // id hex -> record
    this.byEndpoint = new Map() // sha256(endpoint) hex -> id hex
    this.revocations = 0
    this._saveTimer = null
    this._file = config.dataDir ? path.join(config.dataDir, FILE) : null
  }

  get size () {
    return this.subs.size
  }

  /** A new subscription. Replaces one with the same endpoint. Null when full. */
  add ({ endpoint, keyId }) {
    const endpointHash = sha256(Buffer.from(endpoint)).toString('hex')
    const old = this.byEndpoint.get(endpointHash)
    if (old) this.remove(old)
    if (this.subs.size >= this.config.maxSubscriptions && !this._evictOne()) return null
    const id = crypto.randomBytes(16)
    const secret = crypto.randomBytes(32)
    const tokenKey = crypto.randomBytes(32)
    const record = {
      id: id.toString('hex'),
      secretHash: sha256(secret).toString('hex'),
      tokenKey: tokenKey.toString('hex'),
      endpoint,
      endpointHash,
      keyId,
      since: hourOf(this.now()),
      lastOk: 0,
      stale: false,
      revoked: Object.create(null)
    }
    this._insert(record)
    this.changed()
    return { record, id, secret, tokenKey }
  }

  get (idHex) {
    return typeof idHex === 'string' ? this.subs.get(idHex) || null : null
  }

  /** The record when `secret` manages it; 'forbidden' for a wrong secret; null when unknown. */
  auth (idHex, secret) {
    const record = this.get(idHex)
    if (!record) return null
    const want = Buffer.from(record.secretHash, 'hex')
    return crypto.timingSafeEqual(sha256(secret), want) ? record : 'forbidden'
  }

  remove (idHex) {
    const record = this.subs.get(idHex)
    if (!record) return false
    this.subs.delete(idHex)
    if (this.byEndpoint.get(record.endpointHash) === idHex) this.byEndpoint.delete(record.endpointHash)
    this.revocations -= Object.keys(record.revoked).length
    this.changed()
    return true
  }

  isRevoked (record, tokenIdHex) {
    return tokenIdHex in record.revoked
  }

  /** Revoke one token until it expires. 'full' when a bound is reached. */
  revoke (record, tokenIdHex, expiresAt) {
    if (this.isRevoked(record, tokenIdHex)) return true
    const count = Object.keys(record.revoked).length
    if (count >= this.config.maxRevocationsPerSubscription || this.revocations >= this.config.maxRevocationsTotal) return 'full'
    record.revoked[tokenIdHex] = expiresAt
    this.revocations++
    this.changed()
    return true
  }

  delivered (record) {
    const hour = hourOf(this.now())
    record.stale = false
    if (record.lastOk !== hour) {
      record.lastOk = hour
      this.changed()
    }
  }

  markStale (record) {
    if (!record.stale) {
      record.stale = true
      this.changed()
    }
  }

  /** Drop subscriptions past retention and revocations past their token's expiry. */
  sweep () {
    const now = this.now()
    let removed = 0
    for (const record of [...this.subs.values()]) {
      if (now - Math.max(record.since, record.lastOk) >= this.config.retentionMs + HOUR_MS) {
        this.remove(record.id)
        removed++
        continue
      }
      for (const [tokenId, expiresAt] of Object.entries(record.revoked)) {
        if (expiresAt <= now) {
          delete record.revoked[tokenId]
          this.revocations--
          this.changed()
        }
      }
    }
    if (removed) this.metrics.inc('subscriptionsExpired', removed)
    return removed
  }

  _evictOne () {
    let victim = null
    for (const record of this.subs.values()) {
      if (record.lastOk) continue
      if (!victim || record.since < victim.since) victim = record
    }
    if (!victim) return false
    this.remove(victim.id)
    this.metrics.inc('subscriptionsEvicted')
    return true
  }

  _insert (record) {
    this.subs.set(record.id, record)
    this.byEndpoint.set(record.endpointHash, record.id)
    this.revocations += Object.keys(record.revoked).length
  }

  // ── Persistence ───────────────────────────────────────────────────────────

  changed () {
    if (!this._file || this._saveTimer) return
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      try {
        this.save()
      } catch (_) {
        this.metrics.inc('saveErrors')
      }
    }, this.config.persistDebounceMs)
    if (this._saveTimer.unref) this._saveTimer.unref()
  }

  save () {
    if (!this._file) return
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
    }
    const tmp = this._file + '.tmp'
    const data = JSON.stringify({ v: 1, subs: [...this.subs.values()] })
    const fd = fs.openSync(tmp, 'w', 0o600)
    try {
      fs.writeSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, this._file)
  }

  /** Load the file, keeping only well-formed records, within the bounds. */
  load () {
    if (!this._file) return 0
    fs.mkdirSync(path.dirname(this._file), { recursive: true, mode: 0o700 })
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(this._file, 'utf8'))
    } catch (err) {
      if (err.code === 'ENOENT') return 0
      this.metrics.inc('loadErrors')
      return 0
    }
    const list = parsed && parsed.v === 1 && Array.isArray(parsed.subs) ? parsed.subs : []
    let skipped = 0
    for (const raw of list) {
      const record = this._valid(raw)
      if (!record || this.subs.has(record.id) || this.byEndpoint.has(record.endpointHash) || this.subs.size >= this.config.maxSubscriptions) {
        skipped++
        continue
      }
      this._insert(record)
    }
    if (skipped) this.metrics.inc('loadSkipped', skipped)
    return this.subs.size
  }

  _valid (r) {
    if (!r || typeof r !== 'object') return null
    if (!ID_RE.test(r.id) || !H64_RE.test(r.secretHash) || !H64_RE.test(r.tokenKey) || !H64_RE.test(r.endpointHash)) return null
    if (typeof r.endpoint !== 'string' || Buffer.byteLength(r.endpoint) > this.config.maxEndpointBytes) return null
    if (sha256(Buffer.from(r.endpoint)).toString('hex') !== r.endpointHash) return null
    if (typeof r.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(r.keyId)) return null
    if (!Number.isSafeInteger(r.since) || !Number.isSafeInteger(r.lastOk)) return null
    const revoked = Object.create(null)
    const entries = r.revoked && typeof r.revoked === 'object' ? Object.entries(r.revoked) : []
    for (const [k, v] of entries.slice(0, this.config.maxRevocationsPerSubscription)) {
      if (TOKEN_ID_RE.test(k) && Number.isSafeInteger(v) && this.revocations + Object.keys(revoked).length < this.config.maxRevocationsTotal) revoked[k] = v
    }
    return {
      id: r.id,
      secretHash: r.secretHash,
      tokenKey: r.tokenKey,
      endpoint: r.endpoint,
      endpointHash: r.endpointHash,
      keyId: r.keyId,
      since: hourOf(r.since),
      lastOk: hourOf(r.lastOk),
      stale: r.stale === true,
      revoked
    }
  }

  close () {
    if (this._saveTimer) this.save()
  }
}

module.exports = { SubscriptionStore, HOUR_MS, hourOf, FILE }
