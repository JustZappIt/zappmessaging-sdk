'use strict'

/**
 * Bounded counters for the blind-peer API: token buckets per key, and sliding
 * byte windows per key. Every map here has a ceiling, because the keys are
 * free to mint (core keys, session keys, token hashes) and an attacker must
 * not be able to grow the server's memory by inventing them.
 *
 * When a map is full the oldest-inserted key is dropped. For rate limits that
 * only forgives a key nobody has used for a while (keys are cheap anyway, so
 * the aggregate limits are what bound cost); for byte meters the entries an
 * attacker can push out are its own fresh keys, since live hosts keep their
 * place by being touched (re-inserted) on every hit.
 */

/** Token bucket per key: `ratePerMinute` refill, `burst` capacity. */
class KeyedLimiter {
  constructor ({ ratePerMinute, burst = ratePerMinute, maxKeys = 50000, now = Date.now }) {
    if (!(ratePerMinute > 0) || !(burst > 0)) throw new Error('limiter: rate and burst must be positive')
    this.rate = ratePerMinute / 60000
    this.burst = burst
    this.maxKeys = maxKeys
    this.now = now
    this.buckets = new Map()
  }

  /** Spend one token for `key`; false when the bucket is empty. */
  take (key) {
    const now = this.now()
    let bucket = this.buckets.get(key)
    if (bucket) {
      this.buckets.delete(key)
      bucket.tokens = Math.min(this.burst, bucket.tokens + (now - bucket.at) * this.rate)
      bucket.at = now
    } else {
      bucket = { tokens: this.burst, at: now }
      while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value)
    }
    this.buckets.set(key, bucket)
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  get size () {
    return this.buckets.size
  }
}

/**
 * Bytes per key over a sliding window, estimated from two fixed windows
 * (the current one, plus the previous one weighted by how much of it still
 * overlaps). Three numbers per key, whatever the traffic.
 */
class ByteMeter {
  constructor ({ windowMs = 24 * 60 * 60 * 1000, maxKeys = 50000, now = Date.now } = {}) {
    this.windowMs = windowMs
    this.maxKeys = maxKeys
    this.now = now
    this.entries = new Map()
  }

  _roll (entry, now) {
    const elapsed = now - entry.start
    if (elapsed < this.windowMs) return
    const windows = Math.floor(elapsed / this.windowMs)
    entry.prev = windows === 1 ? entry.cur : 0
    entry.cur = 0
    entry.start += windows * this.windowMs
  }

  add (key, bytes) {
    const now = this.now()
    let entry = this.entries.get(key)
    if (entry) {
      this.entries.delete(key)
      this._roll(entry, now)
    } else {
      entry = { start: now, cur: 0, prev: 0 }
      while (this.entries.size >= this.maxKeys) this.entries.delete(this.entries.keys().next().value)
    }
    entry.cur += bytes
    this.entries.set(key, entry)
    return this._estimate(entry, now)
  }

  _estimate (entry, now) {
    const into = Math.min(1, (now - entry.start) / this.windowMs)
    return entry.cur + entry.prev * (1 - into)
  }

  /** Estimated bytes for `key` over the last window. */
  get (key) {
    const entry = this.entries.get(key)
    if (!entry) return 0
    const now = this.now()
    this._roll(entry, now)
    return this._estimate(entry, now)
  }

  /** Keys with recent bytes, largest first. */
  ranked () {
    const now = this.now()
    const out = []
    for (const [key, entry] of this.entries) {
      this._roll(entry, now)
      const bytes = this._estimate(entry, now)
      if (bytes > 0) out.push({ key, bytes })
    }
    return out.sort((a, b) => b.bytes - a.bytes)
  }

  delete (key) {
    this.entries.delete(key)
  }

  get size () {
    return this.entries.size
  }
}

/** A bounded Map that forgets its oldest-inserted entries. */
class BoundedMap extends Map {
  constructor (max) {
    super()
    this.max = max
  }

  set (key, value) {
    if (this.has(key)) this.delete(key)
    while (this.size >= this.max) this.delete(this.keys().next().value)
    return super.set(key, value)
  }
}

/**
 * Runs `fn` for one key at a time; calls for other keys run in parallel. The
 * chain for a key is dropped once it is idle, so the map holds only keys with
 * work in flight.
 */
class KeyedMutex {
  constructor () {
    this.tails = new Map()
  }

  run (key, fn) {
    const prev = this.tails.get(key) || Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => {})
    this.tails.set(key, tail)
    tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key) })
    return next
  }

  get size () {
    return this.tails.size
  }
}

module.exports = { KeyedLimiter, ByteMeter, BoundedMap, KeyedMutex }
