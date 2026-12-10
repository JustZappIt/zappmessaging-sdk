'use strict'

/**
 * Push pings from one tab (plan e): each ping waits its own random delay in
 * [0, 15 s], and at most 5 are in flight at once. The delay spreads one
 * message's pings so the push server and the push services can't line them
 * up into a member list by timing; the cap keeps a large group from
 * flooding the tab's transport.
 *
 * - A token already waiting or in flight is not queued again.
 * - At most `maxQueued` wait; the rest are dropped (push loss is benign: the
 *   recipient catches up when it opens Zapp).
 * - No retries. `onResult(entry, err)` sees each outcome.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')

const MAX_DELAY_MS = 15000
const MAX_IN_FLIGHT = 5
const MAX_QUEUED = 500

function randomDelay () {
  return sodium.randombytes_uniform(MAX_DELAY_MS + 1)
}

class PingScheduler {
  /**
   * @param {Object} o
   * @param {(entry: {conversationId, member, token}) => Promise<any>} o.send
   * @param {(entry: Object, err: Error|null) => void} [o.onResult]
   * @param {Object} [o.timers]
   * @param {() => number} [o.delay] a delay in [0, 15 s]
   */
  constructor ({ send, onResult = () => {}, timers, delay = randomDelay, maxInFlight = MAX_IN_FLIGHT, maxQueued = MAX_QUEUED }) {
    if (typeof send !== 'function') throw new Error('ping scheduler: send required')
    this.send = send
    this.onResult = onResult
    this.timers = timers || { setTimeout, clearTimeout }
    this.delay = delay
    this.maxInFlight = maxInFlight
    this.maxQueued = maxQueued
    this.entries = new Map() // token hex -> entry (waiting, ready or in flight)
    this.ready = []
    this.inFlight = 0
    this.maxSeenInFlight = 0
    this.dropped = 0
    this.closed = false
    this._idle = []
  }

  add ({ conversationId, member, token }) {
    if (this.closed || !b4a.isBuffer(token)) return false
    const key = b4a.toString(token, 'hex')
    if (this.entries.has(key)) return true
    if (this.entries.size >= this.maxQueued) {
      this.dropped++
      return false
    }
    const entry = { conversationId, member, token, key, timer: null }
    const wait = Math.max(0, Math.min(MAX_DELAY_MS, this.delay()))
    entry.timer = this.timers.setTimeout(() => {
      entry.timer = null
      this.ready.push(entry)
      this._pump()
    }, wait)
    this.entries.set(key, entry)
    return true
  }

  _pump () {
    while (!this.closed && this.inFlight < this.maxInFlight && this.ready.length) {
      const entry = this.ready.shift()
      this.inFlight++
      this.maxSeenInFlight = Math.max(this.maxSeenInFlight, this.inFlight)
      Promise.resolve()
        .then(() => this.send(entry))
        .then(() => this._done(entry, null), (err) => this._done(entry, err))
    }
  }

  _done (entry, err) {
    this.inFlight--
    this.entries.delete(entry.key)
    try {
      this.onResult(entry, err)
    } catch (_) {}
    this._pump()
    if (!this.entries.size) for (const fn of this._idle.splice(0)) fn()
  }

  /** Drop the pings of one conversation still waiting to go (it was deleted). */
  cancel (conversationId) {
    let n = 0
    for (const [key, entry] of [...this.entries]) {
      if (entry.conversationId !== conversationId) continue
      const at = this.ready.indexOf(entry)
      if (!entry.timer && at === -1) continue // in flight
      if (entry.timer) this.timers.clearTimeout(entry.timer)
      if (at !== -1) this.ready.splice(at, 1)
      this.entries.delete(key)
      n++
    }
    if (!this.entries.size) for (const fn of this._idle.splice(0)) fn()
    return n
  }

  /** Resolves once nothing waits or is in flight. */
  idle () {
    if (!this.entries.size) return Promise.resolve()
    return new Promise(resolve => this._idle.push(resolve))
  }

  close () {
    this.closed = true
    for (const entry of this.entries.values()) if (entry.timer) this.timers.clearTimeout(entry.timer)
    this.entries.clear()
    this.ready = []
    for (const fn of this._idle.splice(0)) fn()
  }
}

module.exports = { PingScheduler, MAX_DELAY_MS, MAX_IN_FLIGHT, MAX_QUEUED }
