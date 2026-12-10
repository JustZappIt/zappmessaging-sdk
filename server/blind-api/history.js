'use strict'

/**
 * The signed history listing (plan c H4, g, h; PR M9): the v2 cores that
 * still carry an identity as their referrer, for that identity only.
 *
 *   POST /v3/blind/history  { v: 1, identity, ts, nonce, cursor, sig }
 *     → { v: 1, cores: [{ key, length, blocksCleared }], cursor, truncated }
 *
 * The request is checked with the client's own code (wire/history.js): the
 * identity's signature under `zapp-history:v1`, a 5-minute window, and a
 * nonce remembered for that window. Only then is the identity counted
 * against its rate limit and its referrer index read, so nobody can learn
 * anything about an identity whose key they don't hold: no new lookup of
 * who messages whom (the leak M1 closed).
 *
 * What a listing names (plan b3, c):
 * - v2 cores whose blind-peer record carries the identity as referrer and
 *   still holds a block (length > blocksCleared). A tombstone has no referrer
 *   (retention.js drops it with the last block), so swept history never
 *   shows; a core partly aged out shows its first held block.
 * - Never a v3 core: a held core is registered without a referrer
 *   (peer.js), and held cores are skipped besides.
 * - Never an announced core (trusted peers only).
 * - At most MAX_CORES (200). The referrer index is ordered by last update,
 *   so the listing takes the newest half and the oldest half. Anyone can
 *   register cores under someone else's referrer (rate limited, plan g). A
 *   flood planted all at once crowds out only the middle, but 100 cores
 *   planted early plus 100 kept newest (a block appended moves `updated`)
 *   hide every real core; `truncated` is then set. The cap bounds the work,
 *   not the attack: SR owns that trade.
 *
 * Bounded work per request: at most `historyScanLimit` index entries per
 * direction. Bounded memory: the nonce table and the per-identity limiter
 * have ceilings, and keys are free to mint. Logs and metrics are counts.
 */

const crypto = require('crypto')
const b4a = require('b4a')
const wire = require('./wire/history')
const { ApiError } = require('./holds')
const { KeyedLimiter } = require('./limits')
const { NonceTable } = require('../mailbox/nonces')

// W7 sends a request up to three times; an identical retry must not be refused.
const MAX_IDENTICAL_REQUESTS = 3
const STATUS = { malformed: 400, stale: 403, 'bad signature': 403 }

class HistoryService {
  /**
   * @param {object} o
   * @param {import('blind-peer')} o.blindPeer
   * @param {Map} o.held core hex -> entry: cores the v3 API holds
   * @param {object} o.config resolved config
   * @param {object} o.metrics
   * @param {() => number} o.now
   */
  constructor ({ blindPeer, held, config, metrics, now }) {
    this.blindPeer = blindPeer
    this.held = held
    this.config = config
    this.metrics = metrics
    this.now = now
    this.maxCores = Math.min(config.historyMaxCores, wire.MAX_CORES)
    this.pageSize = Math.min(config.historyPageSize, wire.MAX_PAGE)
    // A request is good while its ts is within the window either side of
    // now, so one dated ahead stays valid for up to two windows after it is
    // first seen: its nonce must be remembered that long.
    this.nonces = new NonceTable({ maxAgeMs: 2 * wire.MAX_AGE_MS, max: config.historyMaxNonces, now })
    this.limiter = new KeyedLimiter({ ratePerMinute: config.historyPerIdentityPerMinute, maxKeys: 50000, now })
  }

  async list (body) {
    const request = this._auth(body)
    const { cores, truncated } = await this._select(b4a.from(request.identity, 'hex'))
    cores.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    const from = request.cursor === null ? 0 : firstAfter(cores, request.cursor)
    const page = cores.slice(from, from + this.pageSize)
    const more = from + page.length < cores.length
    this.metrics.inc('history.pages')
    this.metrics.inc('history.cores', page.length)
    if (truncated && request.cursor === null) this.metrics.inc('history.truncated')
    return { v: wire.VERSION, cores: page, cursor: more ? page[page.length - 1].key : null, truncated }
  }

  /** Signature, freshness, replay and rate, in that order. */
  _auth (body) {
    let request
    try {
      request = wire.verifyListingRequest(body, { now: this.now() })
    } catch (err) {
      const reason = /^history: (.+)$/.exec(err.message)
      const status = (reason && STATUS[reason[1]]) || 400
      this.metrics.inc('historyRefused.' + (reason && STATUS[reason[1]] ? reason[1].replace(/ /g, '-') : 'malformed'))
      throw new ApiError(status, err.message)
    }
    const digest = crypto.createHash('sha256').update(body.sig).digest('hex')
    if (!this.nonces.use(request.identity + ':' + request.nonce, digest, MAX_IDENTICAL_REQUESTS)) {
      this.metrics.inc('historyRefused.replayed')
      throw new ApiError(403, 'history: replayed')
    }
    if (!this.limiter.take(request.identity)) {
      this.metrics.inc('rateLimited.history')
      throw new ApiError(429, 'history: rate limited')
    }
    return request
  }

  _eligible (record, referrer) {
    if (!record || !record.referrer || !b4a.equals(record.referrer, referrer) || record.announce) return false
    if (!(record.length > (record.blocksCleared || 0))) return false
    return !this.held.has(b4a.toString(record.key, 'hex'))
  }

  /** Up to `want` eligible records, newest or oldest first. */
  async _scan (referrer, { reverse, want }) {
    const query = { gte: { referrer }, lte: { referrer }, reverse, limit: this.config.historyScanLimit }
    const out = []
    let seen = 0
    for await (const record of this.blindPeer.db.find('@blind-peer/cores-by-referrer', query)) {
      seen++
      if (!this._eligible(record, referrer)) continue
      out.push({ key: b4a.toString(record.key, 'hex'), length: record.length, blocksCleared: record.blocksCleared || 0 })
      if (out.length >= want) return { list: out, complete: false }
    }
    return { list: out, complete: seen < this.config.historyScanLimit }
  }

  /**
   * Every eligible core if there are at most maxCores of them and the scan
   * saw the whole index; else the newest half and the oldest half.
   */
  async _select (referrer) {
    const newest = await this._scan(referrer, { reverse: true, want: this.maxCores + 1 })
    if (newest.complete && newest.list.length <= this.maxCores) return { cores: newest.list, truncated: false }
    const head = newest.list.slice(0, Math.ceil(this.maxCores / 2))
    const keys = new Set(head.map(c => c.key))
    // The whole index fit in one scan: its tail, reversed, is the oldest.
    const older = newest.complete
      ? newest.list.slice(head.length).reverse()
      : (await this._scan(referrer, { reverse: false, want: this.maxCores })).list
    const tail = []
    for (const core of older) {
      if (head.length + tail.length >= this.maxCores) break
      if (keys.has(core.key)) continue
      keys.add(core.key)
      tail.push(core)
    }
    return { cores: head.concat(tail), truncated: true }
  }
}

/** Index of the first core whose key sorts after `cursor`. */
function firstAfter (sorted, cursor) {
  let i = 0
  while (i < sorted.length && sorted[i].key <= cursor) i++
  return i
}

module.exports = { HistoryService }
