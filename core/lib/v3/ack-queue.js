'use strict'

/**
 * The recipient's ack queue (plan b2 point 8).
 *
 * - One entry per core: later lengths for the same core replace the queued
 *   one, so each core is acked once per delay, with its newest length.
 * - Each entry is sent after its own random delay, uniform in [0, 10 min),
 *   drawn independently and never batched with other entries, so the blind
 *   peer can't line acks up by time.
 * - A failed send (network, Nym) is retried after a fresh random delay, up to
 *   MAX_ATTEMPTS times. A refusal (4xx: the token isn't held, or the core was
 *   purged) drops the entry.
 * - The queue is persisted, so a closed tab still acks when it reopens, each
 *   overdue ack after a fresh delay.
 *
 * What the jitter does not hide is in plan b2 point 8: the blind peer sees
 * which session key pulled which cores, which catch-up.js limits by using a
 * fresh key per conversation.
 */

const b4a = require('b4a')
const sodium = require('sodium-universal')
const { ackBody } = require('./hold')
const { BlindPeerClient } = require('./blind-peer-client')

const KV_KEY = 'v3/acks'
const MAX_DELAY_MS = 10 * 60 * 1000
const MAX_ATTEMPTS = 8

function uniformDelay () {
  // randombytes_uniform takes a 32-bit bound; 600 000 fits.
  return sodium.randombytes_uniform(MAX_DELAY_MS)
}

class AckQueue {
  /**
   * @param {Object} o
   * @param {BlindPeerClient} o.client
   * @param {Object} o.kv
   * @param {() => number} [o.now]
   * @param {Object} [o.timers]
   * @param {() => number} [o.delay] a random delay in [0, 10 min)
   * @param {(e: Object) => void} [o.onSent] called after each accepted ack
   */
  constructor ({ client, kv, now = Date.now, timers, delay = uniformDelay, onSent = () => {} }) {
    this.client = client
    this.kv = kv
    this.now = now
    this.timers = timers || { setTimeout, clearTimeout }
    this.delay = delay
    this.onSent = onSent
    this.entries = new Map() // core hex -> { core, length, token, dueAt, attempts }
    this._timers = new Map()
    this.closed = false
  }

  async ready () {
    const saved = (await this.kv.get(KV_KEY)) || []
    const now = this.now()
    for (const e of saved) {
      if (this.entries.has(e.core)) continue
      // Acks that fell due while the tab was closed get fresh delays, or they
      // would all go out together the moment it reopens.
      this.entries.set(e.core, { ...e, dueAt: e.dueAt > now ? e.dueAt : now + this.delay() })
      this._arm(e.core)
    }
  }

  /** Queue an ack of `coreKey` up to `length` with our token for it. */
  async enqueue (coreKey, length, token) {
    const core = typeof coreKey === 'string' ? coreKey : b4a.toString(coreKey, 'hex')
    const existing = this.entries.get(core)
    if (existing) {
      if (length <= existing.length) return false
      existing.length = length
      existing.token = b4a.toString(token, 'hex')
      await this._save()
      return true
    }
    this.entries.set(core, { core, length, token: b4a.toString(token, 'hex'), dueAt: this.now() + this.delay(), attempts: 0 })
    await this._save()
    this._arm(core)
    return true
  }

  /** Forget the queued acks of these cores (their conversation was deleted, or left). */
  async drop (cores) {
    let dropped = false
    for (const core of cores) {
      if (!this.entries.delete(core)) continue
      this.timers.clearTimeout(this._timers.get(core))
      this._timers.delete(core)
      dropped = true
    }
    if (dropped) await this._save()
    return dropped
  }

  pending () {
    return [...this.entries.values()].map(e => ({ core: e.core, length: e.length, dueAt: e.dueAt }))
  }

  _arm (core) {
    if (this.closed) return
    const entry = this.entries.get(core)
    if (!entry) return
    this.timers.clearTimeout(this._timers.get(core))
    const wait = Math.max(0, entry.dueAt - this.now())
    this._timers.set(core, this.timers.setTimeout(() => {
      this._timers.delete(core)
      this._send(core).catch(() => {})
    }, wait))
  }

  async _send (core) {
    const entry = this.entries.get(core)
    if (!entry || this.closed) return
    const length = entry.length
    let drop = false
    try {
      await this.client.ack(ackBody(b4a.from(core, 'hex'), length, b4a.from(entry.token, 'hex')))
      this.onSent({ core, length, at: this.now() })
      drop = entry.length === length
    } catch (err) {
      entry.attempts++
      drop = BlindPeerClient.refused(err) || entry.attempts >= MAX_ATTEMPTS
    }
    // Dropped while it was on its way: nothing to keep or retry.
    if (this.closed || this.entries.get(core) !== entry) return
    if (drop) {
      this.entries.delete(core)
    } else {
      // A newer length arrived while sending, or the send failed: go again
      // after a fresh independent delay.
      entry.dueAt = this.now() + this.delay()
      this._arm(core)
    }
    await this._save()
  }

  async _save () {
    await this.kv.put(KV_KEY, [...this.entries.values()])
  }

  close () {
    this.closed = true
    for (const timer of this._timers.values()) this.timers.clearTimeout(timer)
    this._timers.clear()
  }
}

module.exports = { AckQueue, MAX_DELAY_MS, MAX_ATTEMPTS }
