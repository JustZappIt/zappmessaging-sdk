'use strict'

/**
 * Arrival checkpoints (plan b3): per core, a list of [length, at] saying that
 * every block below `length` had arrived by `at`. A block is cleared once the
 * first checkpoint that covers it is older than the cap, so each block ages
 * from its own arrival and a busy core does not keep old blocks alive.
 *
 * Checkpoints are coalesced to one per interval: a block that arrives within
 * an interval of the last checkpoint joins it and so ages from that earlier
 * time. Blocks can go up to one interval early, never late. The list is
 * capped; past the cap its two oldest entries merge the same way.
 */

/**
 * Record that blocks below `length` have arrived by `at`. Mutates and
 * returns `cps`; true in `.changed` when anything moved.
 */
function note (cps, length, at, { intervalMs, max }) {
  const last = cps[cps.length - 1]
  if (last && length <= last[0]) return false
  if (last && at - last[1] < intervalMs) {
    last[0] = length
  } else {
    cps.push([length, at])
  }
  while (cps.length > max && cps.length > 1) {
    const merged = [cps[1][0], cps[0][1]]
    cps.splice(0, 2, merged)
  }
  return true
}

/** The length below which every block arrived at or before `cutoff`. */
function agedLength (cps, cutoff) {
  let length = 0
  for (const [len, at] of cps) {
    if (at > cutoff) break
    length = Math.max(length, len)
  }
  return length
}

/** Drop checkpoints at or before `cutoff`: their blocks are cleared. */
function dropAged (cps, cutoff) {
  let i = 0
  while (i < cps.length && cps[i][1] <= cutoff) i++
  if (i > 0) cps.splice(0, i)
  return i > 0
}

/** True when `value` is a checkpoint list this module wrote. */
function valid (cps) {
  return Array.isArray(cps) && cps.every(cp => Array.isArray(cp) && cp.length === 2 &&
    Number.isSafeInteger(cp[0]) && cp[0] >= 0 && Number.isSafeInteger(cp[1]))
}

/**
 * Growth seen on the replication path, buffered in memory and written in
 * batches: a block download must not cost a disk write. The buffer keeps
 * checkpoints per core with note(), so a batch dates blocks as writing each
 * arrival at once would: a block never takes the time of an earlier event,
 * such as a late download event for a block already recorded. It is flushed
 * when it holds too many cores.
 */
class GrowthBuffer {
  constructor ({ state, mutex, now, intervalMs, max, maxPending = 10000 }) {
    this.state = state
    this.mutex = mutex
    this.now = now
    this.opts = { intervalMs, max }
    this.maxPending = maxPending
    this.pending = new Map() // core hex -> checkpoints not yet written
    this.flushing = null
  }

  /** Blocks of `core` below `length` have arrived now. */
  add (core, length) {
    const cps = this.pending.get(core)
    if (cps) {
      note(cps, length, this.now(), this.opts)
      return
    }
    this.pending.set(core, [[length, this.now()]])
    if (this.pending.size >= this.maxPending) this.flush().catch(() => {})
  }

  /** Forget anything pending for `core` (it was purged). */
  forget (core) {
    this.pending.delete(core)
  }

  async flush () {
    while (this.flushing) await this.flushing
    if (this.pending.size === 0) return
    const batch = this.pending
    this.pending = new Map()
    this.flushing = this._write(batch).finally(() => { this.flushing = null })
    await this.flushing
  }

  async _write (batch) {
    for (const [core, cps] of batch) {
      if (this.state.closed) return
      await this.mutex.run(core, async () => {
        const entry = (await this.state.get('a', core)) || { cp: [] }
        if (!valid(entry.cp)) entry.cp = []
        let changed = false
        for (const [length, at] of cps) changed = note(entry.cp, length, at, this.opts) || changed
        if (changed) await this.state.put('a', core, entry)
      })
    }
  }
}

module.exports = { note, agedLength, dropAged, valid, GrowthBuffer }
