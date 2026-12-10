'use strict'

/**
 * Dedupe records of acked mailbox entries (store.js): an entry's id and the
 * time it was deposited, so a retry or a replay of an acked deposit is
 * answered as a duplicate instead of being stored and delivered again, until
 * the entry itself would have aged out (30 days after deposit, b3).
 *
 * They used to stay in each mailbox's file, where a mailbox holding only
 * them still cost a whole 4 KiB block of the disk budget that nothing could
 * evict: depositing to keys one owns and acking filled the phones' share in
 * under two hours, for 30 days. Here they are outside the disk budget, with
 * a hard cap of their own per kind (v1, v3). Past the cap the earliest acked
 * go first, so a flood of acks can shorten how long older records last, but
 * can't fill the disk or refuse a deposit.
 *
 * In memory, a Map in ack order; on disk, one append-only file of
 * "<id> <createdAt>" lines, rewritten when it holds twice the cap and when
 * records age out, and read back on start. An id is a hash of the mailbox
 * and the content (store.js _id); nothing about a depositor is in it.
 */

const fs = require('fs')

const LINE = /^([0-9a-f]{32}) (\d{1,15})$/

class DedupeLog {
  /**
   * @param {object} o
   * @param {string} o.file
   * @param {number} o.max records kept
   * @param {number} o.ttlMs a record lasts this long after its entry's deposit
   * @param {() => number} o.now
   */
  constructor ({ file, max, ttlMs, now }) {
    this.file = file
    this.max = max
    this.ttlMs = ttlMs
    this.now = now
    this.ids = new Map()
    this.lines = 0
    this.dropped = 0
    let raw = ''
    try { raw = fs.readFileSync(file, 'utf8') } catch (_) {}
    const cutoff = now() - ttlMs
    for (const line of raw.split('\n')) {
      // A line cut short by a crash doesn't match, and is dropped.
      const m = LINE.exec(line)
      if (m && Number(m[2]) >= cutoff) this.ids.set(m[1], Number(m[2]))
    }
    this._cap()
    this._rewrite()
  }

  get size () {
    return this.ids.size
  }

  has (id) {
    const at = this.ids.get(id)
    return at !== undefined && at >= this.now() - this.ttlMs
  }

  /** @param {{ id: string, createdAt: number }[]} records */
  add (records) {
    let out = ''
    for (const { id, createdAt } of records) {
      if (this.ids.has(id) || !LINE.test(id + ' ' + createdAt)) continue
      this.ids.set(id, createdAt)
      out += id + ' ' + createdAt + '\n'
      this.lines++
    }
    if (!out) return
    this._cap()
    if (this.lines > 2 * this.max) this._rewrite()
    else fs.appendFileSync(this.file, out, { mode: 0o600 })
  }

  /** Records past their entry's 30 days go, from memory and from the disk. */
  prune () {
    const cutoff = this.now() - this.ttlMs
    for (const [id, at] of this.ids) if (at < cutoff) this.ids.delete(id)
    if (this.lines !== this.ids.size) this._rewrite()
  }

  _cap () {
    while (this.ids.size > this.max) {
      this.ids.delete(this.ids.keys().next().value)
      this.dropped++
    }
  }

  _rewrite () {
    let out = ''
    for (const [id, at] of this.ids) out += id + ' ' + at + '\n'
    if (!out) {
      try { fs.unlinkSync(this.file) } catch (_) {}
    } else {
      const temp = this.file + '.tmp'
      fs.writeFileSync(temp, out, { mode: 0o600 })
      fs.renameSync(temp, this.file)
    }
    this.lines = this.ids.size
  }
}

module.exports = { DedupeLog }
