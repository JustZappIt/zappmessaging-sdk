'use strict'

/**
 * The import session's one window (plan c2 option b, PR M10b): up to 7 days
 * from the first start, persisted, and never again once it has ended.
 *
 * Everything the session keeps lives in one record under KEY in the sealed
 * key-value store (W8's IdbKV): the window's clock state and the session's
 * own data (contacts, link requests, admitted groups, queued cores). The
 * record is written before anything touches the network, so a crash right
 * after the first start still counts as started.
 *
 * The limit holds across restarts and clock changes:
 * - `endsAt` is fixed at the first start: startedAt + 7 days.
 * - Time only moves forward: the window reads max(now, highWater), and
 *   highWater is persisted. Setting the clock back can't buy time.
 * - A clock more than an hour behind highWater ends the window ('clock'):
 *   a clock set forward at the first start and corrected later would
 *   otherwise stall the window for as long as it had been set forward.
 *   Honest corrections (NTP drift, seconds) stay far inside the hour.
 * - Running time is counted on a monotonic clock as well (runMs, persisted
 *   at each check), so a wall clock that stops can't stretch a run past 7
 *   days either.
 * A clock set forward only ends the window early, the safe direction.
 *
 * Ended is final: start() refuses, and a record this code can't read is
 * treated as ended ('corrupt'), never as "not started". The one way past it
 * is deleting the browser's storage for the app, which the person controls
 * anyway (and which deletes their chats too).
 */

const DAY_MS = 24 * 60 * 60 * 1000
const KEY = 'v2-import/session'
const VERSION = 1
const LIMIT_MS = 7 * DAY_MS
const CLOCK_TOLERANCE_MS = 60 * 60 * 1000
const END_REASONS = Object.freeze(['user', 'limit', 'clock', 'corrupt'])

class ImportSessionError extends Error {
  constructor (code, message) {
    super(message)
    this.name = 'ImportSessionError'
    this.code = code
  }
}

function defaultMonotonic () {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now()
  return Date.now()
}

const finite = v => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** A stored record as this version wrote it, or null. */
function valid (state, limitMs) {
  if (!state || typeof state !== 'object' || state.v !== VERSION) return null
  if (!finite(state.startedAt) || !finite(state.endsAt) || !finite(state.highWater) || !finite(state.runMs)) return null
  if (state.endsAt !== state.startedAt + limitMs) return null
  if (state.endedAt !== null && !finite(state.endedAt)) return null
  if (state.endedAt !== null && !END_REASONS.includes(state.endReason)) return null
  if (!state.data || typeof state.data !== 'object') return null
  return state
}

class ImportWindow {
  /**
   * @param {object} o
   * @param {{ get: Function, put: Function }} o.kv the sealed key-value store
   * @param {() => number} [o.now] wall clock (ms)
   * @param {() => number} [o.monotonic] a clock that never jumps (ms)
   * @param {number} [o.limitMs] tests only
   */
  constructor ({ kv, now = Date.now, monotonic = defaultMonotonic, limitMs = LIMIT_MS }) {
    if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') throw new TypeError('import window: kv is required')
    this.kv = kv
    this.now = now
    this.monotonic = monotonic
    this.limitMs = limitMs
    this.state = null
    this._mark = null
  }

  /**
   * The stored record, or null before the first start. A record that isn't
   * one this code wrote reads as ended.
   */
  async load () {
    const raw = await this.kv.get(KEY)
    if (raw === null || raw === undefined) {
      this.state = null
      return null
    }
    const state = valid(raw, this.limitMs)
    this.state = state || corrupt(this.now(), this.limitMs)
    return this.state
  }

  get started () {
    return this.state !== null
  }

  get ended () {
    return !!this.state && this.state.endedAt !== null
  }

  /**
   * Start, or resume within the window. Throws ImportSessionError 'ENDED'
   * once it has ended. Persists before returning.
   * @param {object} [data] the session's data for a first start
   */
  async begin (data = {}) {
    if (this.state === null) await this.load()
    if (this.ended) throw new ImportSessionError('ENDED', 'The import session has ended and cannot run again')
    if (this.state === null) {
      const now = this.now()
      if (!finite(now)) throw new ImportSessionError('CLOCK', 'No usable clock')
      this.state = { v: VERSION, startedAt: now, endsAt: now + this.limitMs, highWater: now, runMs: 0, endedAt: null, endReason: null, data }
      this._mark = this.monotonic()
      await this.save()
      return this.state
    }
    if (this._mark === null) this._mark = this.monotonic()
    await this.check()
    if (this.ended) throw new ImportSessionError('ENDED', 'The import session has ended and cannot run again')
    return this.state
  }

  /**
   * Advance the clocks and end the window if its time is up. Returns the
   * end reason, or null while it runs. Persists.
   */
  async check () {
    const s = this.state
    if (!s || s.endedAt !== null) return s ? s.endReason : null
    const wall = this.now()
    const mono = this.monotonic()
    if (this._mark !== null && finite(mono - this._mark)) s.runMs += Math.max(0, mono - this._mark)
    this._mark = mono
    let reason = null
    if (!finite(wall) || wall < s.highWater - CLOCK_TOLERANCE_MS) reason = 'clock'
    else {
      s.highWater = Math.max(s.highWater, wall)
      if (s.highWater >= s.endsAt || s.runMs >= this.limitMs) reason = 'limit'
    }
    if (reason) return this.end(reason)
    await this.save()
    return null
  }

  /** End for good. Persists before anything else happens. */
  async end (reason) {
    if (!END_REASONS.includes(reason)) throw new TypeError('import window: unknown end reason ' + reason)
    const s = this.state
    if (!s) {
      // Ended before it ever started: still final.
      this.state = { ...corrupt(this.now(), this.limitMs), endReason: reason }
    } else if (s.endedAt === null) {
      s.endedAt = Math.max(s.highWater, finite(this.now()) ? this.now() : 0)
      s.endReason = reason
      s.data = { ...s.data, ...endedData() }
    }
    await this.save()
    return this.state.endReason
  }

  /** Milliseconds left by the wall clock (0 once ended). */
  remaining () {
    const s = this.state
    if (!s || s.endedAt !== null) return s ? 0 : this.limitMs
    return Math.max(0, Math.min(s.endsAt - Math.max(this.now(), s.highWater), this.limitMs - s.runMs))
  }

  save () {
    return this.kv.put(KEY, this.state)
  }
}

// What an ended session drops from its record: secrets it no longer needs
// (group ids, signed requests), the contacts it looked up, the cores it
// would have fetched, and the name it asked to join with. Only the dates and
// the reason stay. A new object each time: a shared one's arrays would be
// written to by whatever still held them.
const endedData = () => ({ contacts: [], links: [], groups: [], cores: [], seen: {}, invites: [], name: null })

function corrupt (now, limitMs) {
  const t = finite(now) ? now : 0
  return { v: VERSION, startedAt: t, endsAt: t + limitMs, highWater: t, runMs: 0, endedAt: t, endReason: 'corrupt', data: endedData() }
}

module.exports = { ImportWindow, ImportSessionError, KEY, LIMIT_MS, CLOCK_TOLERANCE_MS, END_REASONS, DAY_MS }
