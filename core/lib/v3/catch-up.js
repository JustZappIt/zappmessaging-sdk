'use strict'

/**
 * Catching up from the blind peer, and the acks that follow (plan b2 point 8,
 * re-audit N7).
 *
 * - Conversations are caught up one at a time, with a random gap between
 *   them, each over a link opened with a fresh key pair and closed when done.
 *   So the blind peer can't group our conversations by the key that pulls
 *   them; what it still sees is the residue the plan accepts.
 * - In each, the other members' cores (current and previous) replicate over
 *   the link. A core the blind peer doesn't hold simply never opens there.
 * - Every core the blind peer served is acked, through the ack queue, with
 *   the length we now hold contiguously and our derived token.
 * - Above 60 members every writer registers every message (plan F1), so there
 *   members ack each member core as it grows, wherever the blocks came from
 *   (`onGrowth`), and online members' acks clear the blind peer within minutes.
 *
 * Which conversations: by default those where someone is absent from the
 * view, since only absent members' writers register. The app also calls
 * `messenger.catchUp()` on a push ping or when it opens (W11).
 */

const hcrypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const b4a = require('b4a')
const { ackToken } = require('./ack-tokens')

const APPEAR_MS = 3000
const SETTLE_MS = 20000
const POLL_MS = 100
const GAP_MIN_MS = 1000
const GAP_MAX_MS = 10000

class CatchUp {
  constructor ({ messenger, client, acks, timers, options = {} }) {
    this.m = messenger
    this.client = client
    this.acks = acks
    this.timers = timers
    this.appearMs = options.appearMs ?? APPEAR_MS
    this.settleMs = options.settleMs ?? SETTLE_MS
    this.gapMin = options.gapMinMs ?? GAP_MIN_MS
    this.gapMax = options.gapMaxMs ?? GAP_MAX_MS
    this._running = null
    this._links = new Set()
    this.closed = false
  }

  /** Catch up `ids` (default: conversations with someone absent), one at a time. */
  run (ids = null) {
    const prev = this._running || Promise.resolve()
    const next = prev.then(() => this._runAll(ids)).catch(err => this.m.emit('warning', err))
    this._running = next.finally(() => { if (this._running === next) this._running = null })
    return next
  }

  async _runAll (ids) {
    const list = ids || [...this.m.states.values()]
      .filter(s => !s.removed && (this.m.views.get(s.id)?.absent().length ?? 1) > 0)
      .map(s => s.id)
    const done = []
    for (let i = 0; i < list.length && !this.closed; i++) {
      if (i > 0) await this._sleep(this.gapMin + sodium.randombytes_uniform(Math.max(1, this.gapMax - this.gapMin)))
      const state = this.m.states.get(list[i])
      if (state && !state.removed) done.push(await this._one(state))
    }
    return done
  }

  async _one (state) {
    const cores = state.allCores()
      .filter(c => c.identity !== this.m.self)
      .map(c => this.m.sync.entry(c.key))
      .filter(e => e && !e.writable && !e.overBudget)
    const result = { conversationId: state.id, served: [] }
    if (!cores.length || this.closed) return result
    const link = await this.client.connect(hcrypto.keyPair())
    this._links.add(link)
    try {
      for (const e of cores) e.core.replicate(link.stream)
      const served = await Promise.all(cores.map(e => this._settle(e.core)))
      for (let i = 0; i < cores.length; i++) {
        if (!served[i]) continue
        const e = cores[i]
        result.served.push(e.key)
        await this._ack(e)
      }
    } finally {
      this._links.delete(link)
      await link.close().catch(() => {})
    }
    this.m.emit('caught-up', result)
    return result
  }

  /** Wait until we hold what the blind peer has of `core`. True if it served the core at all. */
  async _settle (core) {
    const start = this.m.now()
    let peer = null
    while (!this.closed && !core.closing) {
      peer = this.client.peerOf(core)
      const waited = this.m.now() - start
      if (!peer && waited >= this.appearMs) return false
      if (peer && core.contiguousLength >= peer.remoteLength && peer.remoteLength <= core.length) {
        return peer.remoteLength > 0 || peer.remoteContiguousLength > 0
      }
      if (waited >= this.settleMs) return !!peer
      await this._sleep(POLL_MS)
    }
    return false
  }

  /** Queue an ack of one member core with our token for it. */
  async _ack (entry) {
    if (!this.acks || entry.state.deleted || !entry.core.contiguousLength) return false
    const token = ackToken(this.m.identity, entry.writer, b4a.from(entry.key, 'hex'))
    return this.acks.enqueue(entry.key, entry.core.contiguousLength, token)
  }

  /** A member core grew locally. Above 60 members every writer registers, so ack it. */
  onGrowth (state, entry) {
    if (!entry || entry.writable || entry.writer === this.m.self) return
    if (!this.m.views.get(state.id)?.fallback) return
    this._ack(entry).catch(err => this.m.emit('warning', err))
  }

  _sleep (ms) {
    return new Promise(resolve => this.timers.setTimeout(resolve, ms))
  }

  async close () {
    this.closed = true
    for (const link of this._links) await link.close().catch(() => {})
    this._links.clear()
  }
}

module.exports = { CatchUp }
