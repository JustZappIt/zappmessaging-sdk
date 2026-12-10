'use strict'

/**
 * Replay protection for signed list/ack requests: one freshness window,
 * remembered per nonce, with a ceiling of its own (anyone can mint an
 * identity, so freshness alone doesn't bound the table).
 *
 * v1 allows each nonce once, as before M7. v3 lets the *identical* signed
 * request through up to `maxUses` times: W7 sends a request up to three
 * times, and a retry whose first copy arrived must not turn into a refusal.
 * List and ack are idempotent, so a repeat changes nothing.
 */

class NonceTable {
  constructor ({ maxAgeMs, max = 10000, now = Date.now }) {
    this.maxAgeMs = maxAgeMs
    this.max = max
    this.now = now
    this.seen = new Map() // key -> { at, digest, uses }
  }

  /**
   * @param {string} key the identity and nonce
   * @param {string} [digest] what was signed, for v3's identical repeats
   * @param {number} [maxUses]
   * @returns {boolean} false when the request is a replay
   */
  use (key, digest = '', maxUses = 1) {
    const now = this.now()
    const cutoff = now - this.maxAgeMs
    for (const [k, v] of this.seen) {
      if (v.at >= cutoff) break // insertion-ordered: the rest are current
      this.seen.delete(k)
    }
    const prior = this.seen.get(key)
    if (prior) {
      if (prior.digest !== digest || prior.uses >= maxUses) return false
      prior.uses++
      return true
    }
    // Evicting the oldest only discards entries closest to aging out anyway.
    while (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value)
    this.seen.set(key, { at: now, digest, uses: 1 })
    return true
  }

  clear () {
    this.seen.clear()
  }

  get size () {
    return this.seen.size
  }
}

module.exports = { NonceTable }
