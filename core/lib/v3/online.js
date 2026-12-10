'use strict'

/**
 * Which conversations are online: have a session (a swarm on the day's
 * topic, and in the browser its own relay connection).
 *
 * M4a gives every conversation a session from the start. On Bare and Node
 * that stays the default (`activeOnly` false). A browser can't: each session
 * is one WebSocket to the relay, and the relay caps clients per address (8,
 * plan d), shared by every tab behind that address. So the web runs with
 * `activeOnly`: a conversation goes online only when the app asks
 * (`open(id)`, e.g. while its screen is shown or a call is live), and at most
 * `max` are online at once; opening one more takes the least recently opened
 * offline.
 *
 * Offline is safe: the conversation keeps its state and cores, sends still
 * append, and with no presence claims every recipient counts as absent, so
 * delivery registers new blocks with the blind peer at once (plan b2 point 2)
 * and catch-up fetches what others left there. Only the direct path waits.
 *
 *   messenger.online.open(id)   → ids taken offline to stay within `max`
 *   messenger.online.close(id)
 *   messenger.online.has(id) / .list()
 *
 * The messenger asks `allows(id)` before it starts any session (at ready,
 * for a new conversation, after a re-key), so an offline conversation stays
 * offline through all of those.
 */

const DEFAULT_MAX = 4

class OnlineSet {
  /**
   * @param {Object} m the Messenger
   * @param {{activeOnly?: boolean, max?: number}} [opts]
   */
  constructor (m, { activeOnly = false, max = DEFAULT_MAX } = {}) {
    if (activeOnly && !(Number.isInteger(max) && max >= 1)) throw new Error('v3: online max must be a positive integer')
    this.m = m
    this.activeOnly = !!activeOnly
    this.max = activeOnly ? max : Infinity
    this._order = [] // online ids, least recently opened first
    this._serial = Promise.resolve()
  }

  /** May `id` have a session now? */
  allows (id) {
    return !this.activeOnly || this._order.includes(id)
  }

  has (id) {
    return this.activeOnly ? this._order.includes(id) : !!this.m.session(id)
  }

  /** Online conversation ids, least recently opened first. */
  list () {
    return this.activeOnly ? this._order.slice() : [...this.m.sessions.keys()]
  }

  /**
   * Bring `id` online (or mark it most recent). Resolves with the ids taken
   * offline to stay within `max`, once their sessions are closed and this
   * one's has started.
   */
  open (id) {
    return this._queue(async () => {
      const state = this.m._state(id)
      if (!this.activeOnly) return []
      const at = this._order.indexOf(id)
      if (at !== -1) this._order.splice(at, 1)
      if (state.removed) return [] // removed from it: never online again
      this._order.push(id)
      const evicted = []
      while (this._order.length > this.max) evicted.push(this._order.shift())
      for (const old of evicted) await this.m._closeSession(old)
      if (!this.m.sessions.get(id) && !this.m.closed) await this.m._startSession(state)
      return evicted
    })
  }

  /** Take `id` offline: its session closes; it stays a conversation. */
  close (id) {
    return this._queue(async () => {
      if (!this.activeOnly) return false
      const at = this._order.indexOf(id)
      if (at === -1) return false
      this._order.splice(at, 1)
      await this.m._closeSession(id)
      return true
    })
  }

  _queue (fn) {
    const next = this._serial.then(fn)
    this._serial = next.catch(() => {})
    return next
  }
}

module.exports = { OnlineSet, DEFAULT_MAX_ONLINE: DEFAULT_MAX }
