'use strict'

/**
 * v3 media for the app: `messenger.media`. Photos only (JPEG, PNG, WebP),
 * each in a media core of its own (media.js), sent by media-out.js and
 * received by media-in.js.
 *
 *   await media.send(conversationId, bytes, { mime, width, height, thumb?, body? })
 *       → { ref, mediaId }                 ref: the media core key (hex)
 *   await media.status(conversationId, ref) → MediaStatus (below)
 *   await media.fetch(conversationId, ref) → { bytes, mediaId, mime, width, height }
 *   await media.download(conversationId, ref, { force? })  start or retry now; force: past the budget
 *   await media.cancel(conversationId, ref)           before the descriptor went out
 *   media.retry(conversationId, ref)                  a failed send
 *   media.available()                      → { available, reason }
 *   await media.prune({ conversationId?, before })    local retention: delete photos older than `before`
 *
 * `ref` is the string `send` returned (our own photo, before or after its
 * message exists), or a message's { from, ts, media } (`media`: the body's
 * descriptor) for any photo in the conversation, ours included.
 *
 * MediaStatus = { ref, direction: 'out' | 'in', state, reason, done, total,
 *   mediaId, mime, size, width, height, message }
 *   out: 'uploading' | 'sending' | 'sent' (the blind peer holds it all)
 *        | 'delivered' (every recipient has it) | 'failed' (retry() it)
 *   in:  'pending' | 'downloading' | 'ready' | 'unavailable' | 'over-budget'
 *        | 'failed' | 'expired'
 *   both: 'paused' (media unavailable now: reason 'private-route'),
 *        'removed' (deleted from this device by prune), 'invalid' (the
 *        descriptor fails its checks), 'unknown' (no such photo here)
 *   done/total: blocks; message: our descriptor's { id, coreKey, seq } once sent.
 *
 * Events on the messenger: 'media' (a MediaStatus, plus conversationId,
 * whenever one changes, and state 'cancelled' once), 'media-route'
 * ({ available, reason }) when availability changes.
 *
 * Availability: the `allowed()` seam says whether media may travel now. The
 * web passes false while the private route (Nym) is on: the relay link over
 * Nym carries text only (plan d, W0), and media never falls back to a direct
 * route. While unavailable, send() refuses (MEDIA_UNAVAILABLE), nothing is
 * fetched or uploaded, media cores are closed (so they replicate on no
 * connection), and unfinished photos show 'paused'. Ready photos stay
 * readable: they are on this device.
 *
 * Budget: per member per conversation per BUDGET_WINDOW_MS, at most
 * BYTE_BUDGET downloaded (padded bytes, `stored`: what is fetched and kept;
 * apart from core-sync.js's text budget) and
 * MAX_PHOTOS descriptors tracked (each is a record, a download try and
 * retries here, for a few hundred bytes of the sender's text). Past either,
 * photos wait as 'over-budget' (reason 'count': no record is kept) until
 * the person asks for one (download with force) or the window turns.
 *
 * Storage: media cores live in the messenger's Corestore, so the browser
 * seals them at rest with everything else (M6). Deleting a conversation
 * releases their holds and purges them (deletion.js); prune() is the local
 * age cap W8's daily pass can use.
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const media = require('./media')
const { settleCore } = require('./core-purge')
const { MediaUploads } = require('./media-out')
const { MediaDownloads } = require('./media-in')

const RECORD_PREFIX = 'v3/media/'
const INDEX_KEY = 'v3/media-index'
const SPENT_PREFIX = 'v3/media-spent/'
const DAY_MS = 24 * 60 * 60 * 1000
const RETENTION_MS = 30 * DAY_MS
const BYTE_BUDGET = 64 * 1024 * 1024
const MAX_PHOTOS = 256
const BUDGET_WINDOW_MS = DAY_MS
const MAX_LINKS = 2

const DEFAULTS = Object.freeze({
  checkMs: 30 * 1000,
  tickMs: 5 * 1000,
  resumeDelayMs: 20 * 1000,
  directMs: 10 * 1000,
  appearMs: 3000,
  settleMs: 20 * 1000
})

/** Two links at most, uploads and downloads together (SR decision). */
class Slots {
  constructor (max) {
    this.max = max
    this.used = 0
  }

  acquire () {
    if (this.used >= this.max) return null
    this.used++
    let done = false
    return () => {
      if (done) return
      done = true
      this.used--
    }
  }
}

class MediaRecords {
  constructor (kv) {
    this.kv = kv
    this.map = new Map()
    this._saved = new Map()
  }

  async load () {
    for (const core of (await this.kv.get(INDEX_KEY)) || []) {
      const rec = await this.kv.get(RECORD_PREFIX + core)
      if (!rec) continue
      this.map.set(core, rec)
      this._saved.set(core, JSON.stringify(rec))
    }
  }

  get (core) { return this.map.get(core) || null }
  all (dir) { return [...this.map.values()].filter(r => r.dir === dir) }
  of (conv, dir = null) { return [...this.map.values()].filter(r => r.conv === conv && (!dir || r.dir === dir)) }

  async put (rec) {
    if (rec.dropped) return
    const { dropped, ...stored } = rec
    const json = JSON.stringify(stored)
    if (this._saved.get(rec.core) === json) return
    const added = !this.map.has(rec.core)
    this.map.set(rec.core, rec)
    this._saved.set(rec.core, json)
    if (added) await this.kv.put(INDEX_KEY, [...this.map.keys()])
    await this.kv.put(RECORD_PREFIX + rec.core, JSON.parse(json))
  }

  async del (core) {
    if (!this.map.delete(core)) return
    this._saved.delete(core)
    await this.kv.del(RECORD_PREFIX + core)
    await this.kv.put(INDEX_KEY, [...this.map.keys()])
  }
}

class MediaManager {
  /**
   * @param {Object} m the Messenger
   * @param {Object} [o]
   * @param {() => boolean} [o.allowed] whether media may travel now (false on the private route)
   * @param {number} [o.budget] bytes per member per conversation per window
   * @param {number} [o.maxPhotos] photos tracked per member per conversation per window
   */
  constructor (m, { allowed = () => true, budget = BYTE_BUDGET, maxPhotos = MAX_PHOTOS, budgetWindowMs = BUDGET_WINDOW_MS, retentionMs = RETENTION_MS, maxLinks = MAX_LINKS, ...timing } = {}) {
    this.m = m
    this.kv = m.kv
    this._allowed = allowed
    this.budget = budget
    this.maxPhotos = maxPhotos
    this._meters = new Map() // conversation -> the last budget charge, so charges run one at a time
    this.budgetWindowMs = budgetWindowMs
    this.retentionMs = retentionMs
    Object.assign(this, DEFAULTS, timing)
    this.records = new MediaRecords(m.kv)
    this.slots = new Slots(maxLinks)
    this.out = new MediaUploads(this)
    this.in = new MediaDownloads(this)
    this._attached = new WeakMap() // shared core -> WeakSet of streams
    this._tick = null
    this._resume = null
    this._available = true
    this._onMessage = (e) => this._message(e)
    this.closed = false
  }

  async ready () {
    await this.records.load()
    for (const rec of this.records.all('in')) if (rec.state === 'downloading') rec.state = 'pending'
    this._available = this.allowed()
    this.m.on('message', this._onMessage)
    this._tick = this.m.timers.setInterval(() => this.tick(), this.tickMs)
    this._resume = this.m.timers.setTimeout(() => this.tick(), this.resumeDelayMs)
  }

  allowed () {
    try {
      return this._allowed() === true
    } catch (_) {
      return false
    }
  }

  available () {
    const available = this.allowed()
    return { available, reason: available ? null : 'private-route' }
  }

  requireAvailable () {
    if (!this.allowed()) throw media.mediaError('MEDIA_UNAVAILABLE', 'media: not available on the private route')
  }

  // ── The app's API ──────────────────────────────────────────────────────────

  send (conversationId, bytes, opts) {
    return this.out.send(conversationId, bytes, opts)
  }

  async status (conversationId, ref) {
    let rec
    try {
      rec = await this._resolve(conversationId, ref)
    } catch (err) {
      if (err.code === 'MEDIA_INVALID') return { ref: refKey(ref), direction: null, state: 'invalid', reason: 'descriptor', done: 0, total: 0 }
      if (err.code === 'MEDIA_OVER_BUDGET') return overCount(ref)
      if (err.code !== 'NOT_FOUND') throw err
      rec = null // a conversation not on this device (deleted)
    }
    return rec ? this.view(rec) : { ref: refKey(ref), direction: null, state: 'unknown', reason: null, done: 0, total: 0 }
  }

  async fetch (conversationId, ref) {
    const rec = await this._resolve(conversationId, ref).catch(err => {
      throw err.code === 'MEDIA_OVER_BUDGET' ? media.mediaError('MEDIA_NOT_READY', 'media: not downloaded') : err
    })
    if (!rec) throw media.mediaError('MEDIA_GONE', 'media: not on this device')
    if (rec.state === 'removed') throw media.mediaError('MEDIA_GONE', 'media: removed from this device')
    const bytes = rec.dir === 'out' ? await this.out.read(rec) : await this.in.read(rec)
    return { bytes, mediaId: rec.id, mime: rec.mime, width: rec.width, height: rec.height }
  }

  async download (conversationId, ref, { force = false } = {}) {
    const rec = await this._resolve(conversationId, ref, { force }).catch(err => {
      if (err.code === 'MEDIA_OVER_BUDGET') return 'count'
      throw err
    })
    if (rec === 'count') return overCount(ref)
    if (!rec || rec.dir !== 'in') return null
    this.in.download(rec, { force })
    return this.view(rec)
  }

  async cancel (conversationId, ref) {
    const rec = this._own(conversationId, ref)
    await this.out.cancel(rec)
  }

  retry (conversationId, ref) {
    this.out.retry(this._own(conversationId, ref))
  }

  /** Delete photos (sent and received) whose message is older than `before` from this device. */
  async prune ({ conversationId = null, before }) {
    if (!Number.isSafeInteger(before)) throw new TypeError('media.prune: before must be a time in ms')
    let removed = 0
    for (const rec of [...this.records.map.values()]) {
      if (conversationId && rec.conv !== conversationId) continue
      if (rec.state === 'removed' || (rec.dir === 'in' ? rec.ts : rec.createdAt) >= before) continue
      if (rec.dir === 'out') {
        const done = rec.state === 'delivered' || rec.state === 'sent' || rec.ended
        if (!done && this.m.now() - rec.createdAt < this.retentionMs) continue // still sending
        await this.out.closeOne(rec.core)
      } else {
        if (this.in.active.has(rec.core)) continue // its download would write its state back: the next pass
        await this.in._cleanup(rec.core)
      }
      await this.purge(rec)
      rec.state = 'removed'
      rec.reason = null
      rec.ended = true
      await this.records.put(rec)
      this.changed(rec)
      removed++
    }
    return removed
  }

  view (rec) {
    let state = rec.state
    let reason = rec.reason || null
    const unsettled = rec.dir === 'in'
      ? ['pending', 'downloading', 'unavailable', 'over-budget'].includes(state)
      : ['uploading', 'sending'].includes(state)
    if (rec.dir === 'in' && unsettled && this.m.now() - rec.ts >= this.retentionMs) {
      state = 'expired'
      reason = null
    } else if (unsettled && !this.allowed()) {
      state = 'paused'
      reason = 'private-route'
    }
    const done = rec.dir === 'in' ? rec.done : (rec.message ? Math.max(rec.held, minKnown(rec)) : rec.held)
    return {
      ref: rec.core,
      direction: rec.dir,
      state,
      reason,
      done: Math.min(done || 0, rec.blocks),
      total: rec.blocks,
      mediaId: rec.id,
      mime: rec.mime,
      size: rec.size,
      width: rec.width,
      height: rec.height,
      message: rec.message || null
    }
  }

  // ── The messenger's hooks ─────────────────────────────────────────────────

  _message ({ conversationId, from, ts, body }) {
    const descriptor = media.descriptorOf(body)
    if (!descriptor || this.closed) return
    this.in.track(conversationId, from, ts, descriptor).catch(err => {
      if (err.code === 'MEDIA_INVALID') this.m.emit('media', { conversationId, ref: refKey({ media: descriptor }), direction: 'in', state: 'invalid', reason: 'descriptor', done: 0, total: 0 })
      else if (err.code === 'MEDIA_OVER_BUDGET') this.m.emit('media', { conversationId, ...overCount({ media: descriptor }) })
      else this.m.emit('warning', err)
    })
  }

  onPeer (state, peer) {
    if (!this.allowed()) return
    this.out.onPeer(state, peer)
    this.in.onPeer(state, peer)
  }

  tick () {
    if (this.closed) return
    const available = this.allowed()
    if (available !== this._available) {
      this._available = available
      this.m.emit('media-route', this.available())
      if (!available) {
        this.out.pause().catch(err => this.m.emit('warning', err))
        this.in.pause().catch(err => this.m.emit('warning', err))
      }
      for (const rec of this.records.map.values()) this.changed(rec)
    }
    if (!available) return
    this.out.tick()
    this.in.tick()
  }

  /** The conversation is going (deleted, or we were removed): returns releases for the blind peer. */
  async stop (conversationId) {
    await this.in.stop(conversationId)
    return this.out.stop(conversationId)
  }

  /** Every media core key of a conversation, for deleting it: only cores its photos own (see _owns). */
  keysOf (conversationId) {
    return this.records.of(conversationId).filter(r => this._owns(r)).map(r => r.core)
  }

  /** Forget a deleted conversation's records (its cores are purged by then). */
  async erase (conversationId) {
    for (const rec of this.records.of(conversationId)) await this.records.del(rec.core)
    await this.kv.del(SPENT_PREFIX + conversationId)
  }

  async close () {
    this.closed = true
    this.m.off('message', this._onMessage)
    this.m.timers.clearInterval(this._tick)
    this.m.timers.clearTimeout(this._resume)
    await this.in.close()
    await this.out.close()
  }

  // ── Shared by media-out.js and media-in.js ─────────────────────────────────

  changed (rec) {
    this.m.emit('media', { conversationId: rec.conv, ...this.view(rec), ...(rec.state === 'cancelled' ? { state: 'cancelled' } : {}) })
  }

  /** Replicate a media core on a connection, once. */
  attach (core, conn) {
    if (!conn || conn.destroyed || conn.destroying) return
    let streams = this._attached.get(core.core)
    if (!streams) {
      streams = new WeakSet()
      this._attached.set(core.core, streams)
    }
    if (streams.has(conn)) return
    streams.add(conn)
    core.replicate(conn)
  }

  /** Delete a media core's storage (all its sessions must be closed). Only a core the photo owns. */
  async purge (rec) {
    if (!this._owns(rec)) return false
    const dk = hcrypto.discoveryKey(b4a.from(rec.core, 'hex'))
    try {
      return await this.m.deletion.purgeCore(dk)
    } catch (err) {
      this.m.emit('warning', err)
      return false
    }
  }

  settle (shared) {
    return settleCore(shared)
  }

  /** A media core's real bytes: stored length, zero padding stripped, then the mediaId. Throws MEDIA_NOT_READY or MEDIA_INVALID. */
  async readVerified (core, rec) {
    if (core.length < rec.blocks) throw media.mediaError('MEDIA_NOT_READY', 'media: not downloaded')
    const parts = []
    for (let i = 0; i < rec.blocks; i++) {
      const block = await core.get(i, { wait: false })
      if (!block) throw media.mediaError('MEDIA_NOT_READY', 'media: not downloaded')
      parts.push(block)
    }
    const stored = b4a.concat(parts)
    const bytes = stored.byteLength === rec.stored ? media.unpad(stored, rec.size) : null
    if (!bytes || media.mediaIdOf(bytes) !== rec.id) throw media.mediaError('MEDIA_INVALID', 'media: the bytes do not match the mediaId')
    media.checkImage(bytes, { mime: rec.mime, width: rec.width, height: rec.height })
    return bytes
  }

  /**
   * Charge `member` in `conv` for this window: `bytes` downloaded and
   * `photos` tracked. Resolves false, charging nothing, when that would take
   * them past the budget or the count, unless `force` (the person asked).
   * One charge at a time per conversation, so two can't both pass.
   */
  reserve (conv, member, { bytes = 0, photos = 0, force = false } = {}) {
    const run = (this._meters.get(conv) || Promise.resolve()).then(async () => {
      const all = (await this.kv.get(SPENT_PREFIX + conv)) || {}
      const now = this.m.now()
      const prev = all[member]
      const entry = prev && now - prev.since < this.budgetWindowMs
        ? { since: prev.since, bytes: prev.bytes || 0, photos: prev.photos || 0 }
        : { since: now, bytes: 0, photos: 0 }
      const over = (bytes > 0 && entry.bytes + bytes > this.budget) || (photos > 0 && entry.photos + photos > this.maxPhotos)
      if (over && !force) return false
      entry.bytes += bytes
      entry.photos += photos
      all[member] = entry
      await this.kv.put(SPENT_PREFIX + conv, all)
      return true
    })
    const tail = run.catch(() => {})
    this._meters.set(conv, tail)
    tail.then(() => { if (this._meters.get(conv) === tail) this._meters.delete(conv) })
    return run
  }

  sleep (ms) {
    return new Promise(resolve => this.m.timers.setTimeout(resolve, ms))
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  async _resolve (conversationId, ref, { force = false } = {}) {
    if (typeof ref === 'string') {
      const rec = this.records.get(ref.toLowerCase())
      return rec && rec.conv === conversationId ? rec : null
    }
    if (!ref || typeof ref !== 'object' || typeof ref.from !== 'string') throw media.mediaError('MEDIA_INVALID', 'media: bad ref')
    const from = ref.from.toLowerCase()
    if (from === this.m.self) {
      const d = media.verifyDescriptor(ref.media, from, conversationId)
      const rec = this.records.get(d.core.key)
      return rec && rec.dir === 'out' && rec.conv === conversationId ? rec : null
    }
    return this.in.track(conversationId, from, ref.ts, ref.media, { force })
  }

  /**
   * Whether a photo's core is its own to delete: ours, or one this device
   * opened empty for it (media-in.js `opened`). A member can name any core
   * it signs for: not one the store already held ('invalid', never opened),
   * nor one that is now a conversation core.
   */
  _owns (rec) {
    return (rec.dir === 'out' || rec.opened === true) && !this.m.sync.entry(rec.core)
  }

  _own (conversationId, ref) {
    const rec = typeof ref === 'string' ? this.records.get(ref.toLowerCase()) : null
    if (!rec || rec.dir !== 'out' || rec.conv !== conversationId || rec.state === 'removed') throw media.mediaError('NOT_FOUND', 'media: no such photo being sent')
    return rec
  }
}

function minKnown (rec) {
  if (!rec.recipients.length) return rec.blocks
  return Math.min(...rec.recipients.map(r => rec.known[r] || 0))
}

/** A photo past its sender's count for the day: tracked only if the person asks (download with force). */
function overCount (ref) {
  return { ref: refKey(ref), direction: 'in', state: 'over-budget', reason: 'count', done: 0, total: 0 }
}

function refKey (ref) {
  if (typeof ref === 'string') return ref
  const key = ref && ref.media && ref.media.core && ref.media.core.key
  return typeof key === 'string' ? key.toLowerCase() : null
}

module.exports = { MediaManager, RETENTION_MS, BYTE_BUDGET, MAX_PHOTOS, BUDGET_WINDOW_MS, MAX_LINKS }
