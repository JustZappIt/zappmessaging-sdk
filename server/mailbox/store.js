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
 *   gone      { id, createdAt, gone: 1 }   left by an ack in earlier builds
 * An ack now leaves its dedupe record in the kind's DedupeLog (dedupe.js,
 * `<dir>/acked-v1` and `<dir>/acked-v3`), outside the disk budget; records
 * still in files are honoured until they age out. Earlier builds drop
 * records without an envelope when they read a file and don't read the
 * logs, so rolling back loses the dedupe records only, never an invite.
 *
 * Limits:
 * - per mailbox: entries, bytes, and deposits per day per source;
 * - the whole store: disk budgets, charged per file in 4 KiB blocks (what
 *   the filesystem takes anyway). They replace the old 10,000-entry ceiling.
 *   v1 and v3 each have their own share and evict only within it: every web
 *   deposit arrives from a few Nym exits, the largest sources, so on one
 *   shared budget a free v1 flood would push out web invites first.
 *   Under pressure each evicts the newest entries of the largest depositors
 *   (bytes of their entries still held, all deposited in the last 30 days),
 *   and only of sources larger than the one depositing: a flood stays
 *   evictable by every smaller depositor for its whole life, and never
 *   pushes out a smaller depositor's mail. When nothing qualifies the
 *   deposit is refused.
 * - a full mailbox refuses. It never pushes out what it holds: addresses are
 *   cheap to multiply, and every web deposit arrives from a few shared Nym
 *   exits, so ranking within one mailbox would let a handful of addresses
 *   delete a person's pending invites.
 *
 * A source is the depositor's address as the TLS terminator reported it,
 * hashed with a per-process salt by the caller (http.js hashSource). An
 * IPv6 depositor is ranked by its /48, its group, and capped per day by its
 * /64: a flood spread thin over many /64s is still one large source. It is
 * kept in memory only, beside each entry, for the entry's life (30 days, or
 * until it is acked or evicted); nothing about a depositor is written to
 * disk. The bookkeeping is bounded (`maxRecent` entries of each kind): when
 * it is full, a deposit makes room the same way as for the disk, from larger
 * sources of its kind, or is refused. A restart
 * forgets it all, and the salt with it. Entries stored before the restart
 * are then ranked by the day their file was last written (its mtime, which
 * the filesystem keeps anyway): each day counts as one source of its files'
 * disk charge, newest file first. A flood present at a restart is one or a
 * few large days, so it goes first, and an earlier day's mail is reached
 * only once every larger day is down to its size. They are evicted for the
 * disk only, never to free bookkeeping, which holds none of them.
 *
 * Every operation on one file is synchronous, so the async sweep, which
 * yields between files, never interleaves with a write to the same file.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { resolve, DAY } = require('./config')
const { KeyedLimiter } = require('../blind-api/limits')
const v1 = require('./v1')
const { Eviction } = require('./eviction')
const { DedupeLog } = require('./dedupe')

const HEX64 = /^[0-9a-f]{64}$/
const BLOCK = 4096
// Entries whose depositor is tracked, at most, for v1 and for v3 each: 40 to
// 65 MB of bookkeeping in all (measured: 390 bytes an entry from 50 sources,
// 640 from all distinct).
const MAX_RECENT = 50000
// Dedupe records of acked entries kept, at most, for v1 and for v3 each:
// about 15 MB of memory and 5 to 10 MB of disk each (dedupe.js).
const MAX_DEDUPE = 100000
// The phones' client refuses a listing over 256 KB; v1 pages stay at half.
const MAX_LIST_BYTES = 128 * 1024
const SWEEP_YIELD_EVERY = 64

class MailboxError extends Error {
  /** code: 'invalid' | 'quota' | 'recipient-full' | 'daily' | 'full' | 'depositLimited' */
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

/** A hashed address, or { id, group } (http.js hashSource); null for a trusted local caller. */
function depositor (source) {
  if (source === null || source === undefined) return null
  return typeof source === 'string' ? { id: source, group: source } : source
}

function validRecord (record) {
  if (!record || typeof record.id !== 'string' || !Number.isFinite(record.createdAt)) return false
  if (record.gone === 1) return true
  if (typeof record.envelope === 'string') return true
  return typeof record.box === 'string' && Number.isSafeInteger(record.n) && record.n > 0
}

class MailboxStore extends Eviction {
  constructor (opts = {}) {
    super()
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
    // id -> { key, source, bytes, at } for every entry held that was
    // deposited since start, oldest first; per source, its ids in deposit
    // order, and the bytes of those entries (what eviction ranks by).
    this.recent = new Map()
    this.bySource = new Map()
    this.sourceBytes = new Map()
    this.charges = new Map()
    this.total = 0
    // Per kind: disk charged, and entries in the bookkeeping.
    this.used = { v1: 0, v3: 0 }
    this.recentCount = { v1: 0, v3: 0 }
    this.evicted = 0
    // Entries stored before this process started: per file, its day (kind
    // and day, 'v3|20433') and the charge it still counts; per day, that
    // charge and its files, oldest first. Only ever shrinks.
    this.bootAt = this.now()
    this.restartFiles = new Map()
    this.restartBytes = new Map()
    this.restartKeys = new Map()
    fs.mkdirSync(path.join(directory, 'v3'), { recursive: true, mode: 0o700 })
    const dedupe = kind => new DedupeLog({
      file: path.join(directory, 'acked-' + kind),
      max: opts.maxDedupe || MAX_DEDUPE,
      ttlMs: this.config.ttlMs,
      now: this.now
    })
    this.dedupe = { v1: dedupe('v1'), v3: dedupe('v3') }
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
   * @param {string|{ id: string, group: string }|null} [source] hashed address; null for a trusted local caller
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
   * @param {string|{ id: string, group: string }|null} source
   * @param {() => boolean} [admit] a shared limit, charged for new boxes only
   * @returns {{ id: string, duplicate: boolean }}
   */
  putV3 (tag, box, source = null, admit = null) {
    const key = this._key('v3', tag)
    const record = { id: this._id('v3', tag, box), box: box.toString('base64'), n: box.byteLength, createdAt: this.now() }
    const duplicate = this._deposit(key, record, box.byteLength, source, this.config.maxBytesPerRecipientV3, null, admit)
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
  _deposit (key, record, bytes, source, maxBytes, sender, admit = null) {
    const from = depositor(source)
    const kind = key.slice(0, 2)
    // Ranked by group within its kind, capped per source.
    const rank = from && kind + '|' + from.group
    let { entries, gone } = this._read(key)
    if (this.dedupe[kind].has(record.id) || entries.some(e => e.id === record.id) || gone.some(g => g.id === record.id)) return true
    // After the retry check: a box sent again, by its sender or by anyone
    // who saw it, costs no new work, so it must not spend a shared limit.
    if (admit && !admit()) throw new MailboxError('depositLimited', 'invite mailbox rate limited')

    if (sender && entries.filter(e => e.sender === sender).length >= this.config.maxPerSender) {
      throw new MailboxError('quota', 'invite mailbox sender quota exceeded')
    }
    // Counted before the mailbox's caps, so hammering a full mailbox spends
    // the depositor's own allowance.
    if (from !== null && !this.daily.take(key + '|' + from.id)) {
      throw new MailboxError('daily', 'invite mailbox daily deposits exceeded')
    }
    if (entries.length >= this.config.maxPerRecipient) {
      throw new MailboxError('recipient-full', 'invite mailbox recipient is full')
    }
    if (entries.reduce((sum, e) => sum + entryBytes(e), 0) + bytes > maxBytes) {
      throw new MailboxError('recipient-full', 'invite mailbox recipient byte quota exceeded')
    }

    const disk = () => {
      const size = Buffer.byteLength(JSON.stringify(entries.concat(gone, record)))
      return this.used[kind] + charge(size) - (this.charges.get(key) || 0) > this._budget(kind)
    }
    // A full bookkeeping is pressure too: dropping the oldest of it would
    // make those entries unevictable, which is what a flood wants.
    const over = () => (rank !== null && this.recentCount[kind] >= this.maxRecent) || disk()
    if (over()) {
      this._makeRoom(kind, over, disk, bytes, rank, evictedFrom => {
        if (evictedFrom === key) ({ entries, gone } = this._read(key))
      })
      if (over()) throw new MailboxError('full', 'invite mailbox is full')
    }

    entries.push(record)
    this._write(key, entries.concat(gone))
    if (rank !== null) this._remember(record.id, key, rank, bytes)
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

  /**
   * Delete on ack (b3), leaving a dedupe record that ages out with the entry,
   * in the kind's log: a mailbox emptied by acks leaves no file to charge.
   */
  _ack (key, ids) {
    const accepted = new Set(Array.isArray(ids) ? ids : [])
    if (accepted.size === 0) return 0
    const { entries, gone } = this._read(key)
    const acked = entries.filter(e => accepted.has(e.id))
    if (acked.length === 0) return 0
    // The record first: if the file write is cut short, the entry is still
    // listed, rather than gone with nothing to stop a retry.
    this.dedupe[key.slice(0, 2)].add(acked.map(e => ({ id: e.id, createdAt: e.createdAt })))
    for (const e of acked) this._forget(e.id)
    this._write(key, entries.filter(e => !accepted.has(e.id)).concat(gone))
    return acked.length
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

  /** The bookkeeping's prune (eviction.js), and dedupe records past their 30 days. */
  prune () {
    super.prune()
    this.dedupe.v1.prune()
    this.dedupe.v3.prune()
  }

  /** Entries and bytes, for the aggregate metrics line. */
  stats () {
    return {
      files: this.charges.size,
      diskBytes: this.total,
      diskBytesV1: this.used.v1,
      diskBytesV3: this.used.v3,
      recent: this.recent.size,
      evicted: this.evicted,
      dedupe: this.dedupe.v1.size + this.dedupe.v3.size,
      dedupeDropped: this.dedupe.v1.dropped + this.dedupe.v3.dropped
    }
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
    const was = this.charges.get(key) || 0
    // A file from before the restart counts less as it shrinks, never more.
    const file = this.restartFiles.get(key)
    if (file && value < was) {
      const by = Math.min(file.bytes, was - value)
      file.bytes -= by
      this._restartShrink(file.day, by)
      if (value === 0) this._unindex(key)
    }
    this.total += value - was
    this.used[key.slice(0, 2)] += value - was
    if (value > 0) this.charges.set(key, value)
    else this.charges.delete(key)
  }

  /**
   * Disk charges from file sizes alone; contents are read by the sweep.
   * Leftover temporary files go. Every file found is indexed by its day.
   */
  _scan () {
    const found = []
    for (const [kind, dir] of [['v1', this.directory], ['v3', path.join(this.directory, 'v3')]]) {
      let names = []
      try { names = fs.readdirSync(dir) } catch (_) {}
      for (const name of names) {
        // A write cut short leaves its temporary file; nothing reads it, so
        // no sweep would ever age it out (b3).
        if (/^[0-9a-f]{64}\.json\.tmp$/.test(name)) {
          try { fs.unlinkSync(path.join(dir, name)) } catch (_) {}
          continue
        }
        if (!/^[0-9a-f]{64}\.json$/.test(name)) continue
        try {
          const stat = fs.statSync(path.join(dir, name))
          const key = kind + '/' + name.slice(0, 64)
          this._setCharge(key, charge(stat.size))
          found.push({ key, at: stat.mtimeMs })
        } catch (_) {}
      }
    }
    found.sort((a, b) => a.at - b.at)
    for (const { key, at } of found) {
      const bytes = this.charges.get(key)
      if (!bytes) continue
      const day = key.slice(0, 2) + '|' + Math.floor(at / DAY)
      this.restartFiles.set(key, { day, bytes })
      this.restartBytes.set(day, (this.restartBytes.get(day) || 0) + bytes)
      if (!this.restartKeys.has(day)) this.restartKeys.set(day, [])
      this.restartKeys.get(day).push(key)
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

module.exports = { MailboxStore, MailboxError, BLOCK, MAX_RECENT, MAX_DEDUPE, MAX_LIST_BYTES }
