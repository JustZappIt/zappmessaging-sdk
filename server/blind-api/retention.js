'use strict'

/**
 * The retention sweep (plan b3, D11, D12): one timer, hourly by default, plus
 * a pass at start.
 *
 * - v3: holds.sweep() ages blocks out at 30 days after arrival, purges idle
 *   holds and 30-day-old records, and expires stubs.
 * - v2, only from `v2SweepFrom` (W17 + 30 days, configured, D12): each block
 *   goes 30 days after it arrived, and blocks already on the blind peer when
 *   this module was first deployed count as arriving at that moment. So every
 *   v2 block goes at the later of v2SweepFrom and its arrival + 30 days.
 *   A core whose every block is gone becomes a tombstone: storage purged, the
 *   referrer dropped, the record kept with blocksCleared at its length so a
 *   returning phone uploads only new blocks. A tombstone goes 30 days after
 *   the phone last registered the core.
 * - Arrival checkpoints of cores the blind peer no longer has are dropped.
 * - Then, if anything was deleted, RocksDB is compacted, at most once a day
 *   by default, so the deleted bytes leave the disk too (compaction.js).
 *
 * Announced cores (trusted peers only) are never touched, as in blind-peer's
 * own GC.
 */

const b4a = require('b4a')
const { note, agedLength, dropAged, valid } = require('./arrivals')

class Retention {
  constructor ({ blindPeer, state, peer, holds, growth, mutex, compaction, config, metrics, now, log }) {
    this.blindPeer = blindPeer
    this.state = state
    this.peer = peer
    this.holds = holds
    this.growth = growth
    this.mutex = mutex
    this.compaction = compaction || null
    this.config = config
    this.metrics = metrics
    this.now = now
    this.log = log
    this.timer = null
    this.running = null
    this.closed = false
  }

  /** First deploy: every block already held arrives now. */
  async markDeploy () {
    if (await this.state.getMeta('deployedAt')) return
    const at = this.now()
    let cores = 0
    for await (const record of this.blindPeer.db.find('@blind-peer/cores')) {
      if (this.closed) return
      if (!record.length) continue
      const hex = b4a.toString(record.key, 'hex')
      if (await this.state.get('a', hex)) continue
      await this.state.put('a', hex, { cp: [[record.length, at]] })
      cores++
    }
    await this.state.putMeta('deployedAt', at)
    this.log('blind api: existing blocks dated to deploy for ' + cores + ' core(s)')
  }

  start () {
    const tick = () => {
      this.sweep().catch(() => this.metrics.inc('sweepErrors'))
    }
    this.timer = setInterval(tick, this.config.sweepIntervalMs)
    if (this.timer.unref) this.timer.unref()
    tick()
  }

  /** One pass; concurrent callers share it. */
  sweep () {
    if (this.closed) return Promise.resolve()
    if (!this.running) this.running = this._sweep().finally(() => { this.running = null })
    return this.running
  }

  async _sweep () {
    await this.growth.flush()
    await this.holds.sweep()
    if (this.closed) return
    if (this.config.v2SweepFrom !== null && this.now() >= this.config.v2SweepFrom) await this._sweepV2()
    await this._dropOrphans()
    this.metrics.inc('sweeps')
    if (this.compaction && !this.closed) await this.compaction.afterSweep()
  }

  async _sweepV2 () {
    const records = []
    for await (const record of this.blindPeer.db.find('@blind-peer/cores')) {
      if (this.closed) return
      if (record.announce) continue
      const hex = b4a.toString(record.key, 'hex')
      if (this.holds.held.has(hex)) continue
      records.push(hex)
      if (records.length >= 1000) await this._v2Batch(records.splice(0))
    }
    await this._v2Batch(records)
  }

  async _v2Batch (list) {
    for (const hex of list) {
      if (this.closed) return
      await this.mutex.run(hex, () => this._v2One(hex))
    }
  }

  async _v2One (hex) {
    const now = this.now()
    const record = await this.blindPeer.db.getCoreRecord(b4a.from(hex, 'hex'))
    if (!record || record.announce || this.holds.held.has(hex)) return
    const tomb = await this.state.get('t', hex)
    if (tomb) {
      if (record.length > record.blocksCleared) {
        // The phone came back with new blocks: no longer a tombstone.
        await this.state.del('t', hex)
      } else {
        if (now - tomb.lastSeen >= this.config.capMs) {
          await this.peer.deleteRecord(hex)
          await this.state.del('t', hex)
          await this.state.del('a', hex)
          this.metrics.inc('v2TombstonesExpired')
        }
        return
      }
    }
    // A record that never got a block holds no history, but nothing else
    // would ever delete it: 30 days after it was made it becomes a tombstone,
    // which goes 30 days after the last registration.
    if (!record.length && now - record.updated < this.config.capMs) return
    const arrivals = await this.state.get('a', hex)
    const cps = arrivals && valid(arrivals.cp) ? arrivals.cp : []
    // Blocks no checkpoint covers (they arrived while nothing was counting)
    // count as arriving now.
    let changed = note(cps, record.length, now, { intervalMs: this.config.checkpointIntervalMs, max: this.config.maxCheckpoints })
    const cutoff = now - this.config.capMs
    const aged = agedLength(cps, cutoff)
    // record.length can lag blocks that just arrived (the blind peer writes
    // records in batches): tombstone() checks the core itself, and the
    // blocks below `aged` are cleared below instead.
    if (aged >= record.length && await this.peer.tombstone(hex, { aged })) {
      await this.state.put('t', hex, { lastSeen: this.peer.lastRegistered(hex) || now })
      await this.state.del('a', hex)
      this.metrics.inc('v2Tombstoned')
      return
    }
    if (aged > record.blocksCleared) {
      await this.peer.setFloor(hex, aged)
      this.metrics.inc('v2Cleared')
    }
    changed = dropAged(cps, cutoff) || changed
    if (changed) await this.state.put('a', hex, { cp: cps })
  }

  async _dropOrphans () {
    const cutoff = this.now() - this.config.capMs
    for await (const [hex, entry] of this.state.scan('a')) {
      if (this.closed) return
      if (this.holds.held.has(hex)) continue
      if (await this.blindPeer.db.getCoreRecord(b4a.from(hex, 'hex'))) {
        if (oldCheckpoints(entry, cutoff) > 1) await this.mutex.run(hex, () => this._coarsen(hex, cutoff))
        continue
      }
      await this.mutex.run(hex, async () => {
        if (!this.holds.held.has(hex)) await this.state.del('a', hex)
      })
    }
  }

  /**
   * Merge a v2 core's checkpoints older than the cap into one. Before the v2
   * sweep starts they would otherwise stay, an hourly record of when each
   * core (and so each referrer's DM) grew, kept past 30 days (b3). Aging
   * can't tell the difference: every cutoff it will use is newer than these.
   */
  async _coarsen (hex, cutoff) {
    if (this.holds.held.has(hex)) return
    const entry = await this.state.get('a', hex)
    if (!entry || !valid(entry.cp) || oldCheckpoints(entry, cutoff) < 2) return
    const n = oldCheckpoints(entry, cutoff)
    const merged = [Math.max(...entry.cp.slice(0, n).map(cp => cp[0])), entry.cp[n - 1][1]]
    entry.cp.splice(0, n, merged)
    await this.state.put('a', hex, entry)
    this.metrics.inc('v2Coarsened')
  }

  async close () {
    this.closed = true
    if (this.compaction) this.compaction.close()
    if (this.timer) clearInterval(this.timer)
    if (this.running) await this.running.catch(() => {})
  }
}

/** How many leading checkpoints are at or before `cutoff`. */
function oldCheckpoints (entry, cutoff) {
  if (!entry || !valid(entry.cp)) return 0
  let n = 0
  while (n < entry.cp.length && entry.cp[n][1] <= cutoff) n++
  return n
}

module.exports = { Retention }
