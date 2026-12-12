'use strict'

/**
 * Physical deletion (plan b3; the M8 review's "deletion is logical only").
 *
 * Purges, aging, v2 tombstones, record deletes, media retention and
 * blind-peer's own GC only write RocksDB tombstones: the bytes they delete
 * stay in SST files, blob files and the write-ahead log until a compaction
 * drops them. After a retention sweep, if anything was deleted since the
 * last run and at least `compactIntervalMs` (a day) has passed since it,
 * this compacts every RocksDB that holds user data. A purged byte is off
 * the disk at most one interval plus one sweep period after its purge.
 *
 * The databases:
 * - the blind peer's own RocksDB (BlindPeer.rocks): the default column
 *   family holds blind-peer's core records, referrers included; the
 *   `corestore` column family holds blocks, Merkle trees and bitfields, with
 *   blocks of 4 KiB or more in blob files (hypercore-storage);
 * - the API's own RocksDB (state.js): holds, stubs, checkpoints, tombstones.
 * The mailbox keeps plain files and unlinks them: nothing to compact.
 *
 * Each column family is compacted whole, with the bottommost level forced
 * and blob garbage collection forced at an age cutoff of 1. A purged blob
 * shares its blob file with live ones, and the file goes only once every
 * SST that points into it has been rewritten. So a run rewrites the live
 * data: disk IO, and for a while free space up to the mirror's size.
 *
 * rocksdb-native runs a compaction off the event loop, so requests keep
 * being served; `exclusive: false` lets RocksDB's own compactions run
 * alongside. One aggregate log line per run, nothing else.
 */

const { constants } = require('rocksdb-native')

const FULL = Object.freeze({
  exclusive: false,
  bottommostLevelCompaction: constants.bottommostLevelCompaction.FORCE,
  blobGarbageCollectionPolicy: constants.garbageCollectionPolicy.FORCE,
  blobGarbageCollectionAgeCutoff: 1
})

const META = 'compactedAt'

class Compaction {
  /**
   * @param {object} o
   * @param {Array<{ name: string, db: object }>} o.targets rocksdb-native
   *   sessions, one per column family
   * @param {object} o.state BlindApiState: keeps the last run's time
   * @param {number} o.intervalMs least time between two runs; 0 = never
   * @param {object} o.metrics
   * @param {() => number} o.now
   * @param {(line: string) => void} o.log
   */
  constructor ({ targets, state, intervalMs, metrics, now, log }) {
    this.targets = targets
    this.state = state
    this.intervalMs = intervalMs
    this.metrics = metrics
    this.now = now
    this.log = log
    // Deletes counted at the last run. null: not run in this process, and a
    // purge before a restart may not be compacted yet.
    this.seen = null
    this.closed = false
  }

  /** Deletes written so far, summed over the distinct databases. */
  deletes () {
    const seen = new Set()
    let n = 0
    for (const { db } of this.targets) {
      const stats = db.stats
      if (!stats || seen.has(stats)) continue
      seen.add(stats)
      n += (stats.deletes || 0) + (stats.rangeDeletes || 0)
    }
    return n
  }

  /**
   * Called after each sweep: compacts if something was deleted since the
   * last run and the interval has passed.
   * @returns {Promise<boolean>} whether it ran
   */
  async afterSweep () {
    if (!this.intervalMs || this.closed || this.targets.length === 0) return false
    const deletes = this.deletes()
    if (this.seen !== null && deletes === this.seen) return false
    const last = await this.state.getMeta(META)
    const now = this.now()
    // A stamp in the future (the clock was wrong when it was written) must
    // not hold every later run off until the clock catches up with it.
    if (typeof last === 'number' && last <= now && now - last < this.intervalMs) return false
    return this.run(deletes)
  }

  /**
   * Compact every target now. A failure is counted and retried after the
   * next sweep; it never throws.
   * @param {number} [deletes] the delete count this run covers
   */
  async run (deletes = this.deletes()) {
    const started = process.hrtime.bigint()
    try {
      for (const { db } of this.targets) {
        if (this.closed) return false
        await db.compact(FULL)
      }
      if (this.closed) return false
      await this.state.putMeta(META, this.now())
    } catch {
      this.metrics.inc('compactionErrors')
      if (!this.closed) this.log('compaction: failed')
      return false
    }
    this.seen = deletes
    this.metrics.inc('compactions')
    const seconds = Number(process.hrtime.bigint() - started) / 1e9
    this.log('compaction: done in ' + seconds.toFixed(1) + 's')
    return true
  }

  close () {
    this.closed = true
  }
}

/**
 * The column families holding user data: the API's own, and the blind
 * peer's records and blocks. Any without compact() (an older rocksdb-native)
 * is left out.
 * @param {import('blind-peer')} blindPeer
 * @param {object} state BlindApiState
 */
function compactionTargets (blindPeer, state) {
  const storage = blindPeer.store && blindPeer.store.storage
  return [
    { name: 'api', db: state.db },
    { name: 'records', db: blindPeer.rocks },
    { name: 'blocks', db: storage && storage.db }
  ].filter(t => t.db && typeof t.db.compact === 'function')
}

module.exports = { Compaction, compactionTargets, FULL }
