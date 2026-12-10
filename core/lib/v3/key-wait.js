'use strict'

/**
 * "Waiting for the group key" (SR M4, plan W13): a member that reads the
 * owner's removal record for its current epoch stops writing under that
 * epoch's secret, which the removed member still holds.
 *
 * - The mailbox is drained at once (the re-key is usually already there),
 *   then again after 5 s, doubling to every 5 min, until the epoch advances.
 * - Messages sent meanwhile are queued, sealed in the KV (`v3/keywait/<id>`),
 *   and appended under the new secret once the re-key switches the epoch
 *   (group-admin.js `_onRekey`). Each emits 'queued-sent' with its core and
 *   seq then. Nothing is ever appended under the old epoch.
 * - The timeout (TIMEOUT_MS, 2 min) only changes the status: the owner
 *   writes the removal, waits 5 s, then deposits a re-key per member, each
 *   with its own proof of work (about 1 s in a browser), so a full group's
 *   re-key takes up to ~100 s to reach everyone. Past 2 min the owner went
 *   offline or its deposit failed (its resends back off from 1 to 30 min),
 *   so W11 should show "Not sent yet: waiting for the group key" rather than
 *   "Sending…". The queue is kept: it goes out when the key arrives, or is
 *   dropped (and reported) if we are removed or delete the chat.
 * - The queue is bounded (MAX_QUEUED messages, MAX_QUEUED_BYTES of bodies);
 *   a send past that throws.
 *
 * Events: 'key-wait' { conversationId, status: 'waiting' | 'timed-out' |
 * 'ready' | 'dropped', queued: [ids] }; 'queued-sent' { conversationId, id,
 * coreKey, seq }.
 */

const { TYPES: RECORD, encodeRecord } = require('./records')

const PREFIX = 'v3/keywait/'
const TIMEOUT_MS = 2 * 60 * 1000
const DRAIN_MIN_MS = 5 * 1000
const DRAIN_MAX_MS = 5 * 60 * 1000
const MAX_QUEUED = 100
const MAX_QUEUED_BYTES = 1024 * 1024

class KeyWait {
  constructor (m, { timeoutMs = TIMEOUT_MS, drainMinMs = DRAIN_MIN_MS, drainMaxMs = DRAIN_MAX_MS } = {}) {
    this.m = m
    this.timeoutMs = timeoutMs
    this.drainMinMs = drainMinMs
    this.drainMaxMs = drainMaxMs
    this.waits = new Map() // conversation id -> { epoch, since, queue, delay, drainTimer, timeoutTimer }
    this._draining = null
  }

  /** At start: resume each saved wait, or send its queue if the re-key landed before a restart. */
  async ready () {
    for (const state of [...this.m.states.values()]) {
      if (state.kind !== 'group') continue
      const saved = await this.m.kv.get(PREFIX + state.id)
      if (!saved) continue
      if (state.removed) {
        await this.forget(state.id, saved)
        continue
      }
      this._track(state.id, saved)
      if (state.epoch > saved.epoch) this.advanced(state).catch(err => this.m.emit('warning', err))
    }
  }

  /** True while sends to this conversation must wait (or queue behind older ones). */
  waiting (state) {
    const w = this.waits.get(state.id)
    return !!w && (state.epoch <= w.epoch || w.queue.length > 0)
  }

  /** null, or { since, timedOut, queued: [ids] } for W11. */
  status (conversationId) {
    const w = this.waits.get(conversationId)
    if (!w) return null
    return { since: w.since, timedOut: this.m.now() - w.since >= this.timeoutMs, queued: w.queue.map(q => q.id) }
  }

  /** A removal record for the state's current epoch was read. */
  async begin (state) {
    if (this.m.closed || state.isOwner()) return
    let w = this.waits.get(state.id)
    if (w && w.epoch >= state.epoch) return
    // In memory first, in the tick the record was read: a send from here on
    // queues, even one made while the wait is being saved.
    if (w) { // another removal while the last queue is still going out
      w.epoch = state.epoch
      w.since = this.m.now()
      this._arm(state.id, w)
    } else {
      w = this._track(state.id, { epoch: state.epoch, since: this.m.now(), queue: [] })
    }
    await this._save(state.id, w)
    if (this.waits.get(state.id) === w) this._emit(state.id, 'waiting')
  }

  /** Queue a message while waiting. */
  async enqueue (state, record) {
    encodeRecord(record) // refused now, not when the key arrives
    const w = this.waits.get(state.id)
    const bytes = w.queue.reduce((n, q) => n + JSON.stringify(q.body).length, 0) + JSON.stringify(record.body).length
    if (w.queue.length >= MAX_QUEUED || bytes > MAX_QUEUED_BYTES) throw new Error('v3: too many messages waiting for the group key')
    w.queue.push({ id: record.id, ts: record.ts, body: record.body })
    await this._save(state.id, w)
    // Behind a flush, or one that stopped on an error: it goes out in order.
    if (state.epoch > w.epoch) this.advanced(state).catch(err => this.m.emit('warning', err))
  }

  /** The epoch advanced (a re-key): send the queue under the new secret. */
  async advanced (state) {
    const w = this.waits.get(state.id)
    if (!w || state.epoch <= w.epoch || w.flushing) return
    w.flushing = true
    this._stop(w)
    // One by one, each leaving the saved queue once appended: a crash loses
    // nothing, and at worst repeats one message under the same id.
    try {
      while (w.queue.length && state.epoch > w.epoch && !state.deleted && !state.removed && !this.m.closed) {
        const q = w.queue[0]
        const result = await this.m._appendTracked(state, { v: 3, t: RECORD.MESSAGE, id: q.id, ts: q.ts, body: q.body })
        w.queue.shift()
        await this._save(state.id, w)
        this.m.emit('queued-sent', { conversationId: state.id, id: q.id, coreKey: result.coreKey, seq: result.seq })
      }
    } finally {
      w.flushing = false
    }
    // Closed, gone, or waiting again after another removal: ready(), forget() or the next re-key finishes it.
    if (w.queue.length || state.epoch <= w.epoch || this.waits.get(state.id) !== w) return
    this.waits.delete(state.id)
    await this.m.kv.del(PREFIX + state.id)
    this._emit(state.id, 'ready', [])
  }

  /** Removed from the group, or the chat deleted: the queue is dropped. */
  async forget (conversationId, saved = null) {
    const w = this.waits.get(conversationId) || saved || (await this.m.kv.get(PREFIX + conversationId))
    if (!w) return
    this._stop(w)
    this.waits.delete(conversationId)
    await this.m.kv.del(PREFIX + conversationId)
    this._emit(conversationId, 'dropped', w.queue.map(q => q.id))
  }

  close () {
    for (const w of this.waits.values()) this._stop(w)
  }

  _track (id, saved) {
    const w = { ...saved, queue: saved.queue.slice(), delay: 0, gen: 0, drainTimer: null, timeoutTimer: null }
    this.waits.set(id, w)
    this._arm(id, w)
    return w
  }

  /** The timeout, and mailbox drains now, then backing off. */
  _arm (id, w) {
    this._stop(w)
    const gen = ++w.gen
    w.delay = 0
    const left = Math.max(0, w.since + this.timeoutMs - this.m.now())
    w.timeoutTimer = this.m.timers.setTimeout(() => {
      w.timeoutTimer = null
      if (this.waits.get(id) === w && w.gen === gen) this._emit(id, 'timed-out')
    }, left)
    this._schedule(id, w, gen, 0)
  }

  _schedule (id, w, gen, delay) {
    w.drainTimer = this.m.timers.setTimeout(async () => {
      w.drainTimer = null
      if (this.waits.get(id) !== w || w.gen !== gen || this.m.closed) return
      await this._drain()
      if (this.waits.get(id) !== w || w.gen !== gen) return
      // The key is here but the queue wasn't sent: the re-key switched the
      // epoch, then its join deposit failed before _onRekey reached advanced().
      const state = this.m.states.get(id)
      if (state && state.epoch > w.epoch && !w.flushing) return this.advanced(state).catch(err => this.m.emit('warning', err))
      w.delay = Math.min(Math.max(w.delay * 2, this.drainMinMs), this.drainMaxMs)
      this._schedule(id, w, gen, w.delay)
    }, delay)
  }

  /** One drain at a time, shared by every waiting conversation. */
  _drain () {
    if (!this._draining) {
      this._draining = this.m.drainMailbox()
        .catch(err => this.m.emit('warning', err))
        .finally(() => { this._draining = null })
    }
    return this._draining
  }

  _stop (w) {
    w.gen = (w.gen || 0) + 1
    if (w.drainTimer) this.m.timers.clearTimeout(w.drainTimer)
    if (w.timeoutTimer) this.m.timers.clearTimeout(w.timeoutTimer)
    w.drainTimer = w.timeoutTimer = null
  }

  async _save (id, w) {
    await this.m.kv.put(PREFIX + id, { epoch: w.epoch, since: w.since, queue: w.queue })
  }

  _emit (conversationId, status, queued = null) {
    const w = this.waits.get(conversationId)
    this.m.emit('key-wait', { conversationId, status, queued: queued || (w ? w.queue.map(q => q.id) : []) })
  }
}

module.exports = { KeyWait, KEY_WAIT_PREFIX: PREFIX, KEY_WAIT_TIMEOUT_MS: TIMEOUT_MS, MAX_QUEUED, MAX_QUEUED_BYTES }
