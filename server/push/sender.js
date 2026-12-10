'use strict'

/**
 * Outbound pushes (plan e): an empty body, VAPID (RFC 8292), `TTL: 3600`,
 * `Topic: msg`. With no payload there is nothing for RFC 8291 to encrypt; the
 * service worker always shows "Zapp" / "New message" (W15).
 *
 * - Pings to one subscription coalesce: while one push is queued for it
 *   nothing more is queued, and within `coalesceMs` of the last push at most
 *   one trailing push follows. `Topic` makes the push service replace an
 *   undelivered one too. Each push sent is reported to `onPush` with the
 *   token whose ping scheduled it, for the daily cap and the token's share.
 * - At most `sendConcurrency` requests in flight; at most `sendQueueMax`
 *   queued, the rest dropped (push loss is benign: the app catches up when
 *   opened).
 * - Answers: 2xx counts as a delivery (retention); 404 and 410 drop the
 *   subscription; 401 and 403 mean the push service refuses our VAPID key for
 *   it, so it is marked stale and its owner re-subscribes; 429 backs off that
 *   push-service host; anything else is counted and dropped. No retries.
 * - Nothing is logged per push: aggregate counters only.
 */

const https = require('https')

class Sender {
  /**
   * @param {Object} o
   * @param {Object} o.config
   * @param {import('./store').SubscriptionStore} o.store
   * @param {import('./vapid').VapidKeys} o.keys
   * @param {Object} o.metrics
   * @param {(url: string, req: {method: string, headers: Object}) => Promise<{status: number, headers: Object}>} [o.transport]
   */
  constructor ({ config, store, keys, metrics, transport = null, now = Date.now, timers = { setTimeout, clearTimeout }, onPush = () => {} }) {
    this.config = config
    this.store = store
    this.keys = keys
    this.metrics = metrics
    this.transport = transport || httpsTransport({ timeoutMs: config.sendTimeoutMs })
    this.now = now
    this.timers = timers
    this.queue = [] // subscription ids
    this.queued = new Set()
    this.inFlight = 0
    this.lastSent = new Map() // id -> ms, only for coalescing; bounded by the store's size
    this.trailing = new Map() // id -> timer
    this.cause = new Map() // id -> the token whose ping scheduled its pending push
    this.onPush = onPush // (id, token) for each push sent: the daily cap and shares
    this.backoff = new Map() // push-service host -> until ms
    this.closed = false
    this._idle = []
  }

  /** Whether a push to subscription `id` is waiting, so a ping now adds nothing. */
  pending (id) {
    return this.queued.has(id) || this.trailing.has(id)
  }

  /** Schedule a push to `record`, on behalf of token `token`. Returns false when it was dropped. */
  ping (record, token = null) {
    const id = record.id
    if (this.pending(id)) {
      this.metrics.inc('pingsCoalesced')
      return true
    }
    this.cause.set(id, token)
    const last = this.lastSent.get(id)
    const wait = last === undefined ? 0 : last + this.config.coalesceMs - this.now()
    if (wait > 0) {
      const timer = this.timers.setTimeout(() => {
        this.trailing.delete(id)
        this._enqueue(id)
      }, wait)
      if (timer && timer.unref) timer.unref()
      this.trailing.set(id, timer)
      this.metrics.inc('pingsDeferred')
      return true
    }
    return this._enqueue(id)
  }

  _enqueue (id) {
    if (this.closed) return false
    if (this.queue.length >= this.config.sendQueueMax) {
      this.metrics.inc('pushesDropped')
      this.cause.delete(id)
      return false
    }
    this.queue.push(id)
    this.queued.add(id)
    this._pump()
    return true
  }

  _pump () {
    while (!this.closed && this.inFlight < this.config.sendConcurrency && this.queue.length) {
      const id = this.queue.shift()
      this.queued.delete(id)
      const token = this.cause.get(id)
      this.cause.delete(id)
      const record = this.store.get(id)
      if (!record) continue
      this.inFlight++
      this._send(record, token).catch(() => this.metrics.inc('pushErrors')).finally(() => {
        this.inFlight--
        this._pump()
        if (!this.inFlight && !this.queue.length) for (const fn of this._idle.splice(0)) fn()
      })
    }
  }

  async _send (record, token) {
    const key = this.keys.forId(record.keyId)
    if (!key) {
      this.metrics.inc('pushesStaleKey')
      return
    }
    const host = new URL(record.endpoint).hostname
    const until = this.backoff.get(host)
    if (until !== undefined) {
      if (until > this.now()) {
        this.metrics.inc('pushesBackedOff')
        return
      }
      this.backoff.delete(host)
    }
    this.lastSent.set(record.id, this.now())
    // Counted when handed to the push service, whatever it answers.
    this.onPush(record.id, token)
    const headers = {
      Authorization: key.authorization(record.endpoint, this.config.vapidSubject, this.now()),
      TTL: String(this.config.pushTtlSeconds),
      Topic: this.config.pushTopic,
      Urgency: this.config.pushUrgency,
      'Content-Length': '0'
    }
    let res
    try {
      res = await this.transport(record.endpoint, { method: 'POST', headers })
    } catch (_) {
      this.metrics.inc('pushNetworkErrors')
      return
    }
    const status = res && res.status
    if (status >= 200 && status < 300) {
      this.metrics.inc('pushesDelivered')
      if (this.store.get(record.id) === record) this.store.delivered(record)
    } else if (status === 404 || status === 410) {
      this.metrics.inc('pushesGone')
      this.store.remove(record.id)
      this.lastSent.delete(record.id)
    } else if (status === 401 || status === 403) {
      this.metrics.inc('pushesKeyRefused')
      if (this.store.get(record.id) === record) this.store.markStale(record)
    } else if (status === 429) {
      this.metrics.inc('pushesThrottled')
      this.backoff.set(host, this.now() + retryAfterMs(res.headers, this.config.hostBackoffMaxMs))
    } else {
      this.metrics.inc('pushesFailed')
    }
  }

  /** Forget coalescing state of subscriptions that are gone (called by the sweep). */
  prune () {
    for (const id of this.lastSent.keys()) if (!this.store.get(id)) this.lastSent.delete(id)
  }

  /** Resolves when nothing is queued or in flight (tests, shutdown). */
  idle () {
    if (!this.inFlight && !this.queue.length) return Promise.resolve()
    return new Promise(resolve => this._idle.push(resolve))
  }

  close () {
    this.closed = true
    for (const timer of this.trailing.values()) this.timers.clearTimeout(timer)
    this.trailing.clear()
    this.cause.clear()
    this.queue = []
    this.queued.clear()
    if (!this.inFlight) for (const fn of this._idle.splice(0)) fn()
  }
}

function retryAfterMs (headers, max) {
  const raw = headers && (headers['retry-after'] ?? headers['Retry-After'])
  const seconds = Number(raw)
  const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60000
  return Math.min(ms, max)
}

/**
 * The real transport: one HTTPS request, no redirects followed, the answer's
 * body discarded, a hard timeout. `lib` is injectable so tests can run the
 * same code against a plain-HTTP fake push service.
 */
function httpsTransport ({ timeoutMs, lib = https }) {
  return (url, { method, headers }) => new Promise((resolve, reject) => {
    const req = lib.request(url, { method, headers, timeout: timeoutMs }, (res) => {
      res.resume()
      res.on('error', () => {})
      resolve({ status: res.statusCode, headers: res.headers })
    })
    req.on('timeout', () => req.destroy(new Error('push timeout')))
    req.on('error', reject)
    req.end()
  })
}

module.exports = { Sender, httpsTransport, retryAfterMs }
