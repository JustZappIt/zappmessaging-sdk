'use strict'

/**
 * Rate limits (plan g, the push row), all in memory and all bounded:
 * - per token: a token bucket, `tokenBurst` pings, refilled one per
 *   `tokenRefillMs` (1 per 20 s with a burst of 3), and the pushes it caused
 *   today, at most `tokenDailyPushes` (its share);
 * - per subscription: pushes sent per UTC day (pings coalesced into one push
 *   count once), and management calls (status, revoke, unregister) per hour;
 * - global: registrations and all requests per minute, a last guard for the
 *   Pi's CPU. Per-IP limits are useless here: every request arrives through
 *   Nym exits or the relay's tunnel.
 * Counters reset on restart; they bound abuse, they are not accounting.
 */

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

/** A Map that forgets its least recently used entry past `max`. */
class Lru {
  constructor (max) {
    this.max = max
    this.map = new Map()
  }

  get (key) {
    const v = this.map.get(key)
    if (v !== undefined) {
      this.map.delete(key)
      this.map.set(key, v)
    }
    return v
  }

  set (key, value) {
    this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value)
  }

  delete (key) {
    this.map.delete(key)
  }

  get size () {
    return this.map.size
  }
}

function windowLimiter (max, windowMs, now) {
  let start = now()
  let count = 0
  return () => {
    const t = now()
    if (t - start >= windowMs) {
      start = t
      count = 0
    }
    if (count >= max) return false
    count++
    return true
  }
}

class Limits {
  constructor ({ config, now = Date.now }) {
    this.config = config
    this.now = now
    this.buckets = new Lru(config.maxTrackedTokens)
    this.daily = new Lru(config.maxSubscriptions)
    this.hourly = new Lru(config.maxSubscriptions)
    this.register = windowLimiter(config.registerPerMinute, 60000, now)
    this.request = windowLimiter(config.requestsPerMinute, 60000, now)
  }

  /** One ping on this token, if its bucket allows. */
  token (key) {
    const { tokenBurst: burst, tokenRefillMs: refill } = this.config
    const t = this.now()
    let b = this.buckets.get(key)
    if (!b) b = { level: burst, at: t }
    if (refill > 0) {
      const gained = Math.floor((t - b.at) / refill)
      if (gained > 0) {
        b.level = Math.min(burst, b.level + gained)
        b.at = b.level === burst ? t : b.at + gained * refill
      }
    }
    if (b.level < 1) {
      this.buckets.set(key, b)
      return false
    }
    b.level--
    this.buckets.set(key, b)
    return true
  }

  _count (lru, id, period, max) {
    const slot = Math.floor(this.now() / period)
    let c = lru.get(id)
    if (!c || c.slot !== slot) c = { slot, n: 0 }
    if (c.n >= max) {
      lru.set(id, c)
      return false
    }
    c.n++
    lru.set(id, c)
    return true
  }

  /**
   * Whether one more push for subscription `id`, caused by token `key`, fits
   * today: null, or which cap is reached. Counts nothing.
   */
  pushRefused (id, key) {
    const slot = Math.floor(this.now() / DAY_MS)
    const c = this.daily.get(id)
    if (c && c.slot === slot && c.n >= this.config.subscriptionDailyPings) return 'daily'
    const b = this.buckets.get(key)
    if (b && b.slot === slot && b.n >= this.config.tokenDailyPushes) return 'share'
    return null
  }

  /** One push sent to the push service for `id`, caused by token `key`. */
  pushed (id, key) {
    this._count(this.daily, id, DAY_MS, Infinity)
    if (key == null) return
    const slot = Math.floor(this.now() / DAY_MS)
    // The share lives in the token's bucket: one bounded map, kept as long
    // as the token is in use.
    const b = this.buckets.get(key) || { level: this.config.tokenBurst, at: this.now() }
    if (b.slot !== slot) {
      b.slot = slot
      b.n = 0
    }
    b.n++
    this.buckets.set(key, b)
  }

  /** One management call for this subscription this hour. */
  subscriptionCall (id) {
    return this._count(this.hourly, id, HOUR_MS, this.config.subscriptionHourlyCalls)
  }

  forget (id) {
    this.daily.delete(id)
    this.hourly.delete(id)
  }
}

module.exports = { Limits, Lru, windowLimiter }
