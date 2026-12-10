'use strict'

/**
 * The mailbox store's eviction (store.js, whose header describes it): the
 * depositor bookkeeping, held in memory only, and what pressure on the disk
 * or on that bookkeeping evicts. MailboxStore extends this class; the fields
 * are set by its constructor.
 */

const { DAY } = require('./config')

const MAX_EVICTIONS = 512

class Eviction {
  /**
   * Pressure: evict the newest entries of the largest depositors, largest
   * first, but only sources holding more than `source` does (counting this
   * deposit), and of its kind (v1 or v3). A source here is a group (an
   * IPv6 /48). Each day of entries stored before the restart ranks as one
   * source, for the disk only (`disk()`).
   */
  _makeRoom (kind, over, disk, bytes, source, onEvict) {
    const mine = (source !== null ? this.sourceBytes.get(source) || 0 : 0) + bytes
    const ofKind = k => k.startsWith(kind + '|')
    const ranked = []
    for (const [top, held] of this.sourceBytes) {
      if (top === source || held <= mine || !ofKind(top)) continue
      ranked.push({ held, size: () => this.sourceBytes.get(top) || 0, next: () => this._evictNewest(top) })
    }
    for (const [day, held] of this.restartBytes) {
      if (held <= mine || !ofKind(day)) continue
      ranked.push({ held, disk: true, size: () => this.restartBytes.get(day) || 0, next: () => this._evictRestart(day) })
    }
    ranked.sort((a, b) => b.held - a.held)
    let evictions = 0
    for (const r of ranked) {
      // Down to the depositor's size, not below: then the next source.
      while (evictions < MAX_EVICTIONS && r.size() > mine && !(r.disk && !disk())) {
        const key = r.next()
        if (key === null) break
        evictions++
        onEvict(key)
        if (!over()) return
      }
      if (evictions >= MAX_EVICTIONS) return
    }
  }

  /** @returns {string|null} the mailbox of the source's newest entry, evicted */
  _evictNewest (source) {
    const stack = this.bySource.get(source) || []
    while (stack.length) {
      const key = this._evict(stack.pop())
      if (key !== null) return key
    }
    return null
  }

  /**
   * Evict the newest entry stored before the restart from the day's newest
   * file that still has one.
   * @returns {string|null} its mailbox
   */
  _evictRestart (day) {
    const keys = this.restartKeys.get(day) || []
    while (keys.length) {
      const key = keys[keys.length - 1]
      const file = this.restartFiles.get(key)
      if (file && file.day === day) {
        const { entries, gone } = this._read(key)
        let newest = -1
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]
          if (e.createdAt <= this.bootAt && !this.recent.has(e.id) && (newest < 0 || e.createdAt >= entries[newest].createdAt)) newest = i
        }
        if (newest >= 0) {
          entries.splice(newest, 1)
          this._write(key, entries.concat(gone))
          this.evicted++
          return key
        }
        this._unindex(key)
      }
      keys.pop()
    }
    this.restartKeys.delete(day)
    this.restartBytes.delete(day)
    return null
  }

  _unindex (key) {
    const file = this.restartFiles.get(key)
    if (!file) return
    this.restartFiles.delete(key)
    this._restartShrink(file.day, file.bytes)
  }

  _restartShrink (day, by) {
    const left = (this.restartBytes.get(day) || 0) - by
    if (left > 0) this.restartBytes.set(day, left)
    else this.restartBytes.delete(day)
  }

  /** @returns {string|null} the mailbox it came from, if it was recent */
  _evict (id) {
    const r = this._fresh(id)
    if (!r) return null
    this._forget(id)
    const { entries, gone } = this._read(r.key)
    const remaining = entries.filter(e => e.id !== id)
    if (remaining.length !== entries.length) {
      this._write(r.key, remaining.concat(gone))
      this.evicted++
    }
    return r.key
  }

  _remember (id, key, source, bytes) {
    this.recent.set(id, { key, source, bytes, at: this.now() })
    this.recentCount[key.slice(0, 2)]++
    this.sourceBytes.set(source, (this.sourceBytes.get(source) || 0) + bytes)
    let stack = this.bySource.get(source)
    if (!stack) this.bySource.set(source, (stack = []))
    stack.push(id)
    // A safety net: _deposit makes room before the bookkeeping is full.
    while (this.recent.size > 2 * this.maxRecent) this._forget(this.recent.keys().next().value)
  }

  _forget (id) {
    const r = this.recent.get(id)
    if (!r) return
    this.recent.delete(id)
    this.recentCount[r.key.slice(0, 2)]--
    const left = (this.sourceBytes.get(r.source) || 0) - r.bytes
    if (left > 0) this.sourceBytes.set(r.source, left)
    else this.sourceBytes.delete(r.source)
  }

  /** The bookkeeping of an entry still within its 30 days, else null. */
  _fresh (id) {
    const r = this.recent.get(id)
    return r && r.at >= this.now() - this.config.ttlMs ? r : null
  }

  /**
   * Bookkeeping of entries past their 30 days goes (the sweep has removed
   * them, or will); stacks lose stale ids; a daily-cap bucket untouched for
   * 24 h is full again, so it goes too (it pairs a source with a mailbox).
   * Run hourly and by the sweep.
   */
  prune () {
    const cutoff = this.now() - this.config.ttlMs
    for (const [id, r] of this.recent) {
      if (r.at >= cutoff) break
      this._forget(id)
    }
    // Buckets are kept in order of last use, so the stale ones come first.
    const dayAgo = this.now() - DAY
    for (const [k, b] of this.daily.buckets) {
      if (b.at >= dayAgo) break
      this.daily.buckets.delete(k)
    }
    for (const [source, stack] of this.bySource) {
      const live = stack.filter(id => this.recent.has(id))
      if (live.length) this.bySource.set(source, live)
      else this.bySource.delete(source)
    }
  }

  _budget (kind) {
    return kind === 'v1' ? this.config.v1DiskBudgetBytes : this.config.v3DiskBudgetBytes
  }
}

module.exports = { Eviction, MAX_EVICTIONS }
