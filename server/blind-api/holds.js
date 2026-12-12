'use strict'

/**
 * `hold` and `ack` (plan b2 points 6-10, b3, g), and what follows from them:
 * clearing acknowledged prefixes, aging blocks out at 30 days, purging cores
 * nothing is held for, and the `{core, lastSeq, floor}` stubs that keep a
 * purged core from being replayed or refilled with aged blocks.
 *
 * The checks on a request are the client's own code (wire/hold.js, wire/pow.js,
 * vendored from core/lib/v3), so client and server agree on every byte.
 *
 * A record's floor, the first block the blind peer stores, is
 *   max(start, min ack over held tokens, blocks aged out)
 * and the record is purged once the floor reaches the core's length: every
 * recipient has it, or it all aged out. A record is also purged when no block
 * arrived within idleHoldMs of its hold, and when neither its hold nor any of
 * its blocks is younger than 30 days (blocks that never arrived can't keep it).
 * And a record lapses once the stamp of its last hold is two periods old
 * (wire/hold.js holdPeriod, 30 days each), however recent its blocks: a
 * stamp is bound to its period (wire/pow.js), so keeping a core held, and so
 * keeping the held-core quota full, costs fresh work every period (SR H5).
 * Writers renew in each new period (delivery.js, media-out.js), so an honest
 * hold only lapses after its writer has been gone for a whole period, by
 * which time the cap has dropped its blocks anyway.
 *
 * Kinds (wire/hold.js v2): a core is held as text or as media, fixed at its
 * first hold. Each kind has its own quota (maxHeldCores, maxHeldMediaCores)
 * and its own new-core buckets, so photos filling theirs never refuse or
 * delay a text hold. Each quota raises one aggregate alert at
 * heldAlertPercent, and again after it falls below nine tenths of that.
 */

const { verifyHold, verifyAck, holdPeriod, HOLD_MAX_AGE_MS } = require('./wire/hold')
const { verifyHoldStamp } = require('./wire/pow')
const { agedLength, dropAged, valid } = require('./arrivals')
const { KeyedLimiter } = require('./limits')

const HEX32 = /^[0-9a-f]{64}$/
const KINDS = ['text', 'media']

class ApiError extends Error {
  constructor (status, message, extra = null) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

// Reasons are the wire module's fixed messages; only their class is counted.
function reasonOf (message) {
  const match = /^(?:hold|ack|pow): ([a-z -]+)/.exec(message || '')
  return match ? match[1].trim().replace(/ /g, '-') : 'invalid'
}

class HoldService {
  /**
   * @param {object} o
   * @param {object} o.state BlindApiState
   * @param {object} o.peer attachPeer() handle (setFloor, purge, length)
   * @param {Map} o.held core hex -> { budget, limit, floor, kind }
   * @param {object} o.mutex KeyedMutex shared with retention
   * @param {object} o.growth GrowthBuffer
   * @param {object} o.config resolved config
   * @param {object} o.metrics
   * @param {() => number} o.now
   * @param {(line: string) => void} [o.log] aggregate lines only
   */
  constructor ({ state, peer, held, mutex, growth, config, metrics, now, log = () => {} }) {
    this.state = state
    this.peer = peer
    this.held = held
    this.mutex = mutex
    this.growth = growth
    this.config = config
    this.metrics = metrics
    this.now = now
    this.log = log
    this.counts = { text: 0, media: 0 }
    this.alerted = { text: false, media: false }
    this.limits = {
      holds: new KeyedLimiter({ ratePerMinute: config.holdsPerCorePerMinute, now }),
      acksByToken: new KeyedLimiter({ ratePerMinute: config.acksPerTokenPerMinute, now }),
      acksByCore: new KeyedLimiter({ ratePerMinute: config.acksPerCorePerMinute, now }),
      // One bucket per kind for every core the API doesn't know yet (SR),
      // and one per kind for releases of such cores: a release needs no
      // proof of work, so releases signed with throwaway keys must not
      // spend the first holds'.
      newCores: new KeyedLimiter({ ratePerMinute: config.newCoresPerMinute, maxKeys: KINDS.length, now }),
      newReleases: new KeyedLimiter({ ratePerMinute: config.newCoresPerMinute, maxKeys: KINDS.length, now })
    }
  }

  /** Load the in-memory index of held cores. Records from before kinds are text. */
  async load () {
    for await (const [core, rec] of this.state.scan('h')) {
      this._track(core, { budget: rec.budget, limit: null, floor: rec.floor || 0, kind: rec.kind || 'text' })
    }
  }

  quota (kind) {
    return kind === 'media' ? this.config.maxHeldMediaCores : this.config.maxHeldCores
  }

  /** Add or replace a core in the in-memory index, keeping the per-kind counts. */
  _track (core, entry) {
    const old = this.held.get(core)
    if (old) this.counts[old.kind || 'text']--
    this.held.set(core, entry)
    this.counts[entry.kind]++
    this._checkAlert(entry.kind)
  }

  _untrack (core) {
    const old = this.held.get(core)
    if (!old) return
    this.held.delete(core)
    this.counts[old.kind || 'text']--
    this._checkAlert(old.kind || 'text')
  }

  /**
   * One aggregate line when a quota reaches the alert share. It re-arms only
   * once the count falls below nine tenths of that share, so a count that
   * hovers at the share (every hold and purge crossing it) logs once, not
   * once per hold.
   */
  _checkAlert (kind) {
    const quota = this.quota(kind)
    const share = quota * this.config.heldAlertPercent
    if (this.alerted[kind]) {
      if (quota > 0 && this.counts[kind] * 1000 >= share * 9) return
      this.alerted[kind] = false
      return
    }
    if (!(quota > 0 && this.counts[kind] * 100 >= share)) return
    this.alerted[kind] = true
    this.metrics.inc('alert.' + kind + 'Held')
    this.log('blind api alert: ' + kind + ' holds at ' + this.config.heldAlertPercent + '% of their quota (' + this.counts[kind] + ' of ' + quota + ')')
  }

  async hold (body) {
    if (!body || typeof body !== 'object' || typeof body.core !== 'string' || !HEX32.test(body.core)) {
      throw new ApiError(400, 'hold: bad core')
    }
    const core = body.core
    return this.mutex.run(core, () => this._hold(core, body))
  }

  async _hold (core, body) {
    const now = this.now()
    const record = await this.state.get('h', core)
    const stub = record ? null : await this.state.get('s', core)
    const lastSeq = record ? record.seq : stub ? stub.lastSeq : null
    let parsed
    try {
      parsed = verifyHold(body, { now, lastSeq })
    } catch (err) {
      this.metrics.inc('holdRefused.' + reasonOf(err.message))
      throw new ApiError(403, err.message)
    }
    // Counted only once the writer's signature checks out, so a stranger who
    // knows the core key can't spend the writer's allowance.
    if (!this.limits.holds.take(core)) throw this._limited('hold')
    // A core's kind is fixed at its first hold: its record counts against
    // that kind's quota until it is purged.
    const kind = parsed.kind
    if (record && (record.kind || 'text') !== kind) {
      this.metrics.inc('holdRefused.kind-changed')
      throw new ApiError(403, 'hold: kind changed')
    }
    // A core with neither a record nor a stub is new: the only kind a
    // stranger can make, with a fresh key. Those share one bucket per kind,
    // charged after the proof of work, so nobody can spend it with junk, and
    // renewals of known cores never wait behind a flood of new ones.
    const fresh = !record && !stub
    if (parsed.tokens.length === 0) {
      if (fresh && !this.limits.newReleases.take(kind)) throw this._limited('hold')
      await this._purge(core, { seq: parsed.seq, aged: Math.max(record ? record.aged || 0 : 0, stub ? stub.floor || 0 : 0) }, 'released')
      return { ok: true, purged: true }
    }
    try {
      verifyHoldStamp(body.pow, { core, budget: parsed.budget, bits: this.config.powBits, ts: parsed.ts })
    } catch (err) {
      this.metrics.inc('holdRefused.' + reasonOf(err.message))
      throw new ApiError(403, err.message, { powBits: this.config.powBits })
    }
    // Full first: a refused hold leaves no record, so the same stamped body
    // could be sent again and again, each time spending the bucket for free.
    if (!record && this.counts[kind] >= this.quota(kind)) {
      this.metrics.inc(kind === 'media' ? 'holdRefused.media-full' : 'holdRefused.full')
      throw new ApiError(503, 'hold: blind peer full')
    }
    if (fresh && !this.limits.newCores.take(kind)) throw this._limited('hold')
    const acks = {}
    for (const t of parsed.tokens) if (record && record.acks[t]) acks[t] = record.acks[t]
    const entry = this.held.get(core) || { budget: 0, limit: null, floor: 0, kind }
    // A larger budget lifts the limit a smaller one set; it is found again
    // if blocks still end past the new one.
    const resume = entry.limit !== null && parsed.budget > entry.budget
    if (resume) entry.limit = null
    entry.budget = parsed.budget
    this._track(core, entry)
    const rec = {
      kind,
      seq: parsed.seq,
      ts: parsed.ts,
      start: parsed.start,
      budget: parsed.budget,
      tokens: parsed.tokens,
      acks,
      createdAt: record ? record.createdAt : now,
      heldAt: now,
      period: holdPeriod(parsed.ts), // the period its stamp paid for
      aged: Math.max(record ? record.aged || 0 : 0, stub ? stub.floor || 0 : 0),
      floor: entry.floor
    }
    await this.state.put('h', core, rec)
    if (stub) await this.state.del('s', core)
    this.metrics.inc(record ? 'holdsReplaced' : 'holdsAccepted')
    await this._apply(core, rec, { force: resume })
    return { ok: true }
  }

  async ack (body) {
    let parsed
    try {
      parsed = verifyAck(body)
    } catch (err) {
      this.metrics.inc('ackRefused.' + reasonOf(err.message))
      throw new ApiError(400, err.message)
    }
    if (!this.limits.acksByToken.take(parsed.tokenHash)) throw this._limited('ack')
    return this.mutex.run(parsed.core, async () => {
      const rec = await this.state.get('h', parsed.core)
      if (!rec || !rec.tokens.includes(parsed.tokenHash)) {
        this.metrics.inc('ackRefused.not-held')
        throw new ApiError(403, 'ack: token not held')
      }
      // Per core only for held tokens: unheld ones can't spend recipients' allowance.
      if (!this.limits.acksByCore.take(parsed.core)) throw this._limited('ack')
      rec.acks[parsed.tokenHash] = Math.max(rec.acks[parsed.tokenHash] || 0, parsed.length)
      await this.state.put('h', parsed.core, rec)
      this.metrics.inc('acksAccepted')
      await this._apply(parsed.core, rec, {})
      return { ok: true }
    })
  }

  /**
   * Bring the blind peer in line with a record: raise or lower its floor, or
   * purge it. Runs under the core's mutex.
   */
  async _apply (core, rec, { force = false, sweep = false }) {
    const now = this.now()
    const cutoff = now - this.config.capMs
    const arrivals = await this.state.get('a', core)
    const cps = arrivals && valid(arrivals.cp) ? arrivals.cp : []
    const aged = Math.max(rec.aged || 0, agedLength(cps, cutoff))
    let minAck = Infinity
    for (const t of rec.tokens) minAck = Math.min(minAck, rec.acks[t] || 0)
    const floor = Math.max(rec.start, minAck === Infinity ? 0 : minAck, aged)
    const length = await this.peer.length(core)
    const entry = this.held.get(core)

    if (length > 0 && floor >= length) return this._purge(core, { seq: rec.seq, aged }, minAck >= length ? 'acked' : 'aged')
    // Nothing newer than 30 days, neither a block nor the hold: whatever
    // blocks never arrived, nothing here is younger than the cap.
    const newest = Math.max(rec.heldAt, cps.length ? cps[cps.length - 1][1] : 0)
    if (sweep && now - newest >= this.config.capMs) return this._purge(core, { seq: rec.seq, aged }, 'cap')
    if (sweep && cps.length === 0 && length === 0 && now - rec.heldAt >= this.config.idleHoldMs) {
      return this._purge(core, { seq: rec.seq, aged }, 'idle')
    }
    // A stamp pays for its own period and the next: past that, nothing but a
    // hold with a fresh stamp keeps the core, not even new blocks. A record
    // from before periods counts from its last hold.
    if (sweep && holdPeriod(now) > (rec.period ?? holdPeriod(rec.heldAt)) + 1) {
      return this._purge(core, { seq: rec.seq, aged }, 'lapsed')
    }

    if (entry) entry.floor = floor
    await this.peer.setFloor(core, floor, { force })
    if (arrivals && dropAged(cps, cutoff)) await this.state.put('a', core, { cp: cps })
    if (aged !== rec.aged || floor !== rec.floor) {
      rec.aged = aged
      rec.floor = floor
      await this.state.put('h', core, rec)
    }
  }

  async _purge (core, { seq, aged }, reason) {
    // The stub goes first: from then on a registration of the core is
    // refused, and no crash leaves it with neither its hold nor its stub.
    await this.state.put('s', core, { lastSeq: seq, at: this.now(), floor: aged || 0 })
    this._untrack(core)
    this.growth.forget(core)
    await this.state.del('h', core)
    await this.state.del('a', core)
    await this.peer.purge(core)
    this.metrics.inc('purged.' + reason)
  }

  /** The blind peer evicted a held core under storage pressure. */
  async evicted (core) {
    return this.mutex.run(core, async () => {
      const rec = await this.state.get('h', core)
      if (rec) await this.state.put('s', core, { lastSeq: rec.seq, at: this.now(), floor: rec.aged || 0 })
      this._untrack(core)
      this.growth.forget(core)
      if (!rec) return
      await this.state.del('h', core)
      await this.state.del('a', core)
    })
  }

  /** v3 part of the sweep: aging, idle and 30-day records, old stubs. */
  async sweep () {
    for await (const [core] of this.state.scan('h')) {
      await this.mutex.run(core, async () => {
        const rec = await this.state.get('h', core)
        if (rec) await this._apply(core, rec, { sweep: true })
      })
    }
    const now = this.now()
    let stubs = 0
    for await (const [core, stub] of this.state.scan('s')) {
      if (now - stub.at >= this.config.capMs) {
        await this.state.del('s', core)
        this.metrics.inc('stubsExpired')
      } else {
        stubs++
        // Nothing holds a stubbed core, so a blind-peer record under a stub
        // is a leftover: a registration that raced the purge or an eviction,
        // or a purge cut short. It goes now rather than never.
        if (!this.held.has(core) && await this.peer.has(core)) await this._purgeLeftover(core)
      }
    }
    // Too many: past the hold's ts window a stub only repeats what `ts`
    // already refuses, so those are the ones to drop.
    if (stubs > this.config.maxStubs) {
      for await (const [core, stub] of this.state.scan('s')) {
        if (stubs <= this.config.maxStubs) break
        if (now - stub.at <= 2 * HOLD_MAX_AGE_MS) continue
        await this.state.del('s', core)
        stubs--
        this.metrics.inc('stubsDropped')
      }
    }
    this.metrics.set('stubs', stubs)
  }

  async _purgeLeftover (core) {
    await this.mutex.run(core, async () => {
      if (this.held.has(core) || !(await this.state.get('s', core))) return
      await this.peer.purge(core)
      this.metrics.inc('purged.leftover')
    })
  }

  _limited (route) {
    this.metrics.inc('rateLimited.' + route)
    return new ApiError(429, route + ': rate limited')
  }
}

module.exports = { HoldService, ApiError, reasonOf, KINDS }
