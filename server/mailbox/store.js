'use strict'

/**
 * The invite mailbox's store (v4 plan g, b3; PR M7). One JSON file per
 * mailbox: phones' v1 boxes at `<dir>/<identity>.json` (unchanged from before
 * M7), the web's sealed v3 boxes at `<dir>/v3/<tag>.json`, where the tag is a
 * hash of the recipient key (core/lib/v3/kdf.js mailboxRecipientTag).
 *
 * A file is an array of records:
 *   v1 entry  { id, sender, envelope, createdAt }
 *   v3 entry  { id, box (base64), n (bytes), createdAt }
 *   gone      { id, createdAt, gone: 1 }   left by an ack, for dedupe
 * Earlier builds drop records without an envelope when they read a file, so
 * rolling back loses the dedupe records only, never an invite.
 *
 * Limits:
 * - per mailbox: entries, bytes, and deposits per day per source;
 * - the whole store: a disk budget, charged per file in 4 KiB blocks (what
 *   the filesystem takes anyway). It replaces the old 10,000-entry ceiling.
 *   Under pressure it evicts the newest entries of the largest recent
 *   depositors (bytes deposited in the last 24 h, per source), and only of
 *   sources larger than the one depositing: a flood can push out its own
 *   kind, never older mail or a smaller depositor's. When nothing qualifies
 *   the deposit is refused.
 * - a full mailbox makes room the same way, ranked within that mailbox.
 *
 * A source is the depositor's address as the TLS terminator reported it,
 * hashed with a per-process salt by the caller. It lives in memory only, for
 * 24 hours; nothing about a depositor is written to disk. After a restart
 * every stored entry counts as old, so it can't be evicted.
 *
 * Every operation on one file is synchronous, so the async sweep, which
 * yields between files, never interleaves with a write to the same file.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { resolve, DAY } = require('./config')
const { KeyedLimiter, ByteMeter } = require('../blind-api/limits')
const v1 = require('./v1')

const HEX64 = /^[0-9a-f]{64}$/
const BLOCK = 4096
const RECENT_MS = DAY
const MAX_RECENT = 200000
const MAX_EVICTIONS = 512
// The phones' client refuses a listing over 256 KB; v1 pages stay at half.
const MAX_LIST_BYTES = 128 * 1024
const SWEEP_YIELD_EVERY = 64

class MailboxError extends Error {
  /** code: 'invalid' | 'quota' | 'recipient-full' | 'daily' | 'full' */
  constructor (code, message) {
    super(message)
    this.code = code
  }
}

function charge (size) {
  return size > 0 ? Math.ceil(size / BLOCK) * BLOCK : 0
}

function entryBytes (record) {
  return record.box !== undefined ? record.n : record.envelope.length
}

function validRecord (record) {
  if (!record || typeof record.id !== 'string' || !Number.isFinite(record.createdAt)) return false
  if (record.gone === 1) return true
  if (typeof record.envelope === 'string') return true
  return typeof record.box === 'string' && Number.isSafeInteger(record.n) && record.n > 0
}

class MailboxStore {
  constructor (opts = {}) {
    const directory = opts.directory
    if (!directory || !path.isAbsolute(directory)) throw new Error('invite mailbox directory must be absolute')
    this.directory = directory
    this.config = resolve(opts)
    this.now = opts.now || (() => Date.now())
    this.maxRecent = opts.maxRecent || MAX_RECENT
    // Kept as fields: older callers and tests read them.
    this.maxPerRecipient = this.config.maxPerRecipient
    this.maxPerSender = this.config.maxPerSender
    this.maxBytesPerRecipient = this.config.maxBytesPerRecipient
    this.ttlMs = this.config.ttlMs
    this.daily = new KeyedLimiter({
      ratePerMinute: this.config.dailyDepositsPerRecipient / 1440,
      burst: this.config.dailyDepositsPerRecipient,
      maxKeys: 100000,
      now: this.now
    })
    this.meter = new ByteMeter({ windowMs: RECENT_MS, maxKeys: 50000, now: this.now })
    // id -> { key, source, bytes, at } for entries deposited in the last 24 h
    // (since start), oldest first; and per source, its ids in deposit order.
    this.recent = new Map()
    this.bySource = new Map()
    this.charges = new Map()
    this.total = 0
    this.evicted = 0
    fs.mkdirSync(path.join(directory, 'v3'), { recursive: true, mode: 0o700 })
    this._importLegacyFile()
    this._scan()
  }

  // ── v1 (phones) ──────────────────────────────────────────────────────────

  /**
   * File a v1 envelope after checking its signature (mailbox/v1.js). The
   * recipient key is checked first, so a bad one never reaches a path.
   * @param {string} recipient identity, hex
   * @param {string} envelope
   * @param {string|null} expectedSender the Noise connection's key, if any
   * @param {string|null} [source] hashed address; null for a trusted local caller
   * @returns {string} the verified sender
   */
  put (recipient, envelope, expectedSender, source = null) {
    const key = this._key('v1', recipient)
    const sender = v1.verifyEnvelope(envelope, recipient, expectedSender)
    const record = { id: this._id('v1', recipient, envelope), sender, envelope, createdAt: this.now() }
    this._deposit(key, record, envelope.length, source, this.config.maxBytesPerRecipient, sender)
    return sender
  }

  list (recipient) {
    const key = this._keyOrNull('v1', recipient)
    return this._page(key, MAX_LIST_BYTES, e => ({ id: e.id, envelope: e.envelope }), e => e.envelope.length)
  }

  ack (recipient, ids) {
    const key = this._keyOrNull('v1', recipient)
    return key ? this._ack(key, ids) : 0
  }

  // ── v3 (sealed) ──────────────────────────────────────────────────────────

  /**
   * File a sealed box under its recipient tag. Idempotent: the same box
   * under the same tag is stored once, even after it was read and acked.
   * @param {string} tag hex
   * @param {Buffer} box
   * @param {string|null} source
   * @returns {{ id: string, duplicate: boolean }}
   */
  putV3 (tag, box, source = null) {
    const key = this._key('v3', tag)
    const record = { id: this._id('v3', tag, box), box: box.toString('base64'), n: box.byteLength, createdAt: this.now() }
    const duplicate = this._deposit(key, record, box.byteLength, source, this.config.maxBytesPerRecipientV3, null)
    return { id: record.id, duplicate }
  }

  listV3 (tag, maxBytes) {
    const key = this._keyOrNull('v3', tag)
    return this._page(key, maxBytes, e => ({ id: e.id, box: e.box }), e => e.box.length)
  }

  ackV3 (tag, ids) {
    const key = this._keyOrNull('v3', tag)
    return key ? this._ack(key, ids) : 0
  }

  // ── shared ───────────────────────────────────────────────────────────────

  /** @returns {boolean} true when the record was already there (a retry) */
  _deposit (key, record, bytes, source, maxBytes, sender) {
    let { entries, gone } = this._read(key)
    if (entries.some(e => e.id === record.id) || gone.some(g => g.id === record.id)) return true

    if (sender && entries.filter(e => e.sender === sender).length >= this.config.maxPerSender) {
      throw new MailboxError('quota', 'invite mailbox sender quota exceeded')
    }
    // Counted before the mailbox makes room, so hammering a full mailbox
    // spends the depositor's own allowance.
    if (source !== null && !this.daily.take(key + '|' + source)) {
      throw new MailboxError('daily', 'invite mailbox daily deposits exceeded')
    }
    const fits = list => list.length < this.config.maxPerRecipient &&
      list.reduce((sum, e) => sum + entryBytes(e), 0) + bytes <= maxBytes
    if (!fits(entries)) {
      this._makeRoomInBox(key, entries, bytes, source, fits)
      ;({ entries, gone } = this._read(key))
      if (!fits(entries)) {
        throw entries.length >= this.config.maxPerRecipient
          ? new MailboxError('recipient-full', 'invite mailbox recipient is full')
          : new MailboxError('recipient-full', 'invite mailbox recipient byte quota exceeded')
      }
    }

    const over = () => {
      const size = Buffer.byteLength(JSON.stringify(entries.concat(gone, record)))
      return this.total + charge(size) - (this.charges.get(key) || 0) > this.config.diskBudgetBytes
    }
    if (over()) {
      this._makeRoom(over, bytes, source, evictedFrom => {
        if (evictedFrom === key) ({ entries, gone } = this._read(key))
      })
      if (over()) throw new MailboxError('full', 'invite mailbox is full')
    }

    entries.push(record)
    this._write(key, entries.concat(gone))
    if (source !== null) this._remember(record.id, key, source, bytes)
    return false
  }

  _page (key, maxBytes, shape, size) {
    if (!key) return { entries: [], more: false }
    const { entries } = this._read(key)
    const page = []
    let bytes = 0
    for (const entry of entries) {
      bytes += size(entry) + entry.id.length + 32
      // Always yield at least one entry, so one large entry pages instead of
      // stalling the drain.
      if (bytes > maxBytes && page.length > 0) break
      page.push(shape(entry))
    }
    return { entries: page, more: page.length < entries.length }
  }

  /** Delete on ack (b3), leaving a dedupe record that ages out with the entry. */
  _ack (key, ids) {
    const accepted = new Set(Array.isArray(ids) ? ids : [])
    if (accepted.size === 0) return 0
    const { entries, gone } = this._read(key)
    const remaining = entries.filter(e => !accepted.has(e.id))
    const removed = entries.length - remaining.length
    if (removed === 0) return 0
    for (const e of entries) {
      if (accepted.has(e.id)) {
        gone.push({ id: e.id, createdAt: e.createdAt, gone: 1 })
        this._forget(e.id)
      }
    }
    gone.sort((a, b) => a.createdAt - b.createdAt)
    this._write(key, remaining.concat(gone.slice(-this.config.maxGonePerRecipient)))
    return removed
  }

  /**
   * Evict the newest recent entries of the sources this mailbox holds most
   * of, while they hold more of it than `source` would after its deposit.
   */
  _makeRoomInBox (key, entries, bytes, source, fits) {
    const held = new Map()
    for (const e of entries) {
      const r = this._fresh(e.id)
      if (r) held.set(r.source, (held.get(r.source) || 0) + r.bytes)
    }
    const mine = (held.get(source) || 0) + bytes
    let list = entries
    for (let i = 0; i < MAX_EVICTIONS && !fits(list); i++) {
      let top = null
      for (const [s, b] of held) if (s !== source && b > mine && (!top || b > held.get(top))) top = s
      if (!top) return
      const victim = list.filter(e => this._fresh(e.id)?.source === top).pop()
      if (!victim) { held.delete(top); continue }
      held.set(top, held.get(top) - this.recent.get(victim.id).bytes)
      this._evict(victim.id)
      list = this._read(key).entries
    }
  }

  /**
   * Disk pressure: evict the newest recent entries of the largest recent
   * depositors, largest first, but only sources that deposited more in the
   * last 24 h than `source` has (counting this deposit).
   */
  _makeRoom (over, bytes, source, onEvict) {
    const mine = (source !== null ? this.meter.get(source) : 0) + bytes
    const ranked = this.meter.ranked().filter(r => r.key !== source && r.bytes > mine)
    let evictions = 0
    for (const { key: top } of ranked) {
      const stack = this.bySource.get(top) || []
      while (stack.length && evictions < MAX_EVICTIONS) {
        const id = stack.pop()
        const key = this._evict(id)
        if (key === null) continue
        evictions++
        onEvict(key)
        if (!over()) return
      }
      if (evictions >= MAX_EVICTIONS) return
    }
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
    this.meter.add(source, bytes)
    this.recent.set(id, { key, source, bytes, at: this.now() })
    let stack = this.bySource.get(source)
    if (!stack) this.bySource.set(source, (stack = []))
    stack.push(id)
    while (this.recent.size > this.maxRecent) this._forget(this.recent.keys().next().value)
  }

  _forget (id) {
    this.recent.delete(id)
  }

  /** The bookkeeping of an entry deposited in the last 24 h, else null. */
  _fresh (id) {
    const r = this.recent.get(id)
    return r && r.at >= this.now() - RECENT_MS ? r : null
  }

  /**
   * Recent-deposit bookkeeping older than 24 h goes; stacks lose stale ids;
   * a daily-cap bucket untouched for 24 h is full again, so it goes too (it
   * pairs a source with a mailbox). Run hourly and by the sweep.
   */
  prune () {
    const cutoff = this.now() - RECENT_MS
    for (const [id, r] of this.recent) {
      if (r.at >= cutoff) break
      this.recent.delete(id)
    }
    // Buckets are kept in order of last use, so the stale ones come first.
    for (const [k, b] of this.daily.buckets) {
      if (b.at >= cutoff) break
      this.daily.buckets.delete(k)
    }
    for (const [source, stack] of this.bySource) {
      const live = stack.filter(id => this.recent.has(id))
      if (live.length) this.bySource.set(source, live)
      else this.bySource.delete(source)
    }
    for (const key of [...this.meter.entries.keys()]) if (this.meter.get(key) === 0) this.meter.delete(key)
  }

  /**
   * The daily sweep (b3): every file is read, and entries and dedupe records
   * older than the cap are removed from disk. Yields between files.
   * @returns {Promise<{ files: number, removed: number }>}
   */
  async sweep () {
    let files = 0
    let removed = 0
    for (const key of [...this.charges.keys()]) {
      if (this.closed) break
      removed += this._read(key).pruned
      if (++files % SWEEP_YIELD_EVERY === 0) await new Promise(resolve => setImmediate(resolve))
    }
    this.prune()
    return { files, removed }
  }

  /** Entries and bytes, for the aggregate metrics line. */
  stats () {
    return { files: this.charges.size, diskBytes: this.total, recent: this.recent.size, evicted: this.evicted }
  }

  // ── files ────────────────────────────────────────────────────────────────

  _key (kind, hex) {
    if (typeof hex !== 'string' || !HEX64.test(hex)) {
      throw new MailboxError('invalid', 'invite mailbox recipient must be a 32-byte hex key')
    }
    return kind + '/' + hex
  }

  _keyOrNull (kind, hex) {
    return typeof hex === 'string' && HEX64.test(hex) ? kind + '/' + hex : null
  }

  /** The only place a key becomes a path; a key is a kind and 64 hex digits. */
  _pathFor (key) {
    if (!key.includes('/')) key = this._key('v1', key)
    const [kind, hex] = key.split('/')
    if ((kind !== 'v1' && kind !== 'v3') || !HEX64.test(hex)) {
      throw new MailboxError('invalid', 'invite mailbox recipient must be a 32-byte hex key')
    }
    return kind === 'v1' ? path.join(this.directory, hex + '.json') : path.join(this.directory, 'v3', hex + '.json')
  }

  _id (kind, hex, content) {
    return crypto.createHash('sha256').update('zapp-mailbox-id:v1\0' + kind + '\0' + hex + '\0').update(content).digest('hex').slice(0, 32)
  }

  /** Current entries and dedupe records; what aged out is removed on disk. */
  _read (key) {
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(this._pathFor(key), 'utf8'))
    } catch (_) {
      return { entries: [], gone: [], pruned: 0 }
    }
    if (!Array.isArray(parsed)) return { entries: [], gone: [], pruned: 0 }
    const cutoff = this.now() - this.config.ttlMs
    const current = parsed.filter(r => validRecord(r) && r.createdAt >= cutoff)
    if (current.length !== parsed.length) {
      const kept = new Set(current)
      for (const r of parsed) if (r && typeof r.id === 'string' && !kept.has(r)) this._forget(r.id)
      this._write(key, current)
    }
    return {
      entries: current.filter(r => r.gone !== 1),
      gone: current.filter(r => r.gone === 1),
      pruned: parsed.length - current.length
    }
  }

  _write (key, records) {
    const target = this._pathFor(key)
    let size = 0
    if (records.length === 0) {
      try { fs.unlinkSync(target) } catch (_) {}
    } else {
      const raw = JSON.stringify(records)
      const temp = target + '.tmp'
      fs.writeFileSync(temp, raw, { mode: 0o600 })
      fs.renameSync(temp, target)
      size = Buffer.byteLength(raw)
    }
    this._setCharge(key, charge(size))
  }

  _setCharge (key, value) {
    this.total += value - (this.charges.get(key) || 0)
    if (value > 0) this.charges.set(key, value)
    else this.charges.delete(key)
  }

  /** Disk charges from file sizes alone; contents are read by the sweep. */
  _scan () {
    for (const [kind, dir] of [['v1', this.directory], ['v3', path.join(this.directory, 'v3')]]) {
      let names = []
      try { names = fs.readdirSync(dir) } catch (_) {}
      for (const name of names) {
        if (!/^[0-9a-f]{64}\.json$/.test(name)) continue
        try {
          this._setCharge(kind + '/' + name.slice(0, 64), charge(fs.statSync(path.join(dir, name)).size))
        } catch (_) {}
      }
    }
  }

  /**
   * Earlier builds kept every mailbox in one `invite-mailbox.json` beside this
   * directory. Fold it in once so an upgrade doesn't drop accepted invites.
   */
  _importLegacyFile () {
    const legacyPath = this.directory + '.json'
    let legacy
    try {
      legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'))
    } catch (_) {
      return
    }
    if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
      for (const [recipient, entries] of Object.entries(legacy)) {
        if (!HEX64.test(recipient) || !Array.isArray(entries)) continue
        this._write('v1/' + recipient, entries.slice(0, this.config.maxPerRecipient))
      }
    }
    try { fs.unlinkSync(legacyPath) } catch (_) {}
  }

  close () {
    this.closed = true
  }
}

module.exports = { MailboxStore, MailboxError, BLOCK, RECENT_MS, MAX_RECENT, MAX_LIST_BYTES }
