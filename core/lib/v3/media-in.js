'use strict'

/**
 * Receiving a photo (media.js has the format): the recipient's side of v3
 * media.
 *
 * A descriptor is checked before anything is fetched (media.js
 * verifyDescriptor: shape, limits, and the sender's signed binding), and
 * refused if its core is one we already know as something else: a text
 * core, one of our own, or another photo's. Then, at most MAX_ACTIVE at a
 * time and never while media is unavailable (the private route):
 *
 * 1. The member's media budget is checked and the size reserved (manager).
 * 2. Direct: the media core is offered on the conversation's connections,
 *    where the sender (or anyone holding it) serves it.
 * 3. When no block arrives for DIRECT_MS (or nobody is connected), the blind
 *    peer, over a link with a fresh key: what the sender left there.
 * 4. As soon as the core's signed tree is known, its length and byte size
 *    must be exactly the descriptor's (`stored`, the padded size), or
 *    nothing is downloaded. So a member can't make us fetch more than the
 *    size it declared.
 * 5. Once every block is here, the padding must be zeros; it is stripped,
 *    and the real bytes are checked against the mediaId, the size, the type
 *    and the dimensions. Only then is it 'ready'; a mismatch is 'failed'
 *    and its blocks are deleted.
 * 6. If the blind peer served it, or the descriptor says it was held, it is
 *    acked through the ack queue, so the blind peer can clear it.
 *
 * Nobody serving it is 'unavailable', retried with a growing delay, at once
 * when its sender connects, and on download(); after MAX_ATTEMPTS tries only
 * download() wakes it, so a member's descriptors for cores nobody serves
 * can't keep the two media links busy for 30 days. Not fetched within
 * RETENTION_MS of the message (the blind peer's 30-day cap) it is
 * 'expired'. The message's time is the sender's word: one in the future
 * counts as now.
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { ackToken } = require('./ack-tokens')
const media = require('./media')

const MAX_ACTIVE = 2
const POLL_MS = 100
const HOUR_MS = 60 * 60 * 1000
const RETRY_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000, 2 * HOUR_MS, 6 * HOUR_MS, 24 * HOUR_MS]
const MAX_ATTEMPTS = 12
const SETTLED = new Set(['ready', 'failed', 'invalid', 'expired', 'removed'])

class MediaDownloads {
  /** @param {import('./media-manager').MediaManager} M */
  constructor (M) {
    this.M = M
    this.m = M.m
    this.active = new Set() // core hex
    this.running = new Set() // their promises, for close()
    this._tracking = new Map() // core hex -> track() in progress
    this.queue = []
    this.cores = new Map() // core hex -> open session (while downloading)
    this.links = new Map() // core hex -> { link, release }
  }

  get client () { return this.m.blind }

  /**
   * The record of a photo `from` sent in a conversation, made (and its
   * download started) the first time it is seen. Throws MEDIA_INVALID for
   * a descriptor that fails its checks, and MEDIA_OVER_BUDGET past the
   * sender's photos for the day (unless `force`: the person asked).
   */
  async track (conversationId, from, ts, descriptor, { force = false } = {}) {
    const d = media.verifyDescriptor(descriptor, from, conversationId)
    // One at a time per core: the message event and the app's status() see
    // a new photo together, and must not make two records or charge twice.
    const run = (this._tracking.get(d.core.key) || Promise.resolve()).catch(() => {}).then(() => this._track(conversationId, from, ts, d, force))
    this._tracking.set(d.core.key, run)
    run.catch(() => {}).then(() => { if (this._tracking.get(d.core.key) === run) this._tracking.delete(d.core.key) })
    return run
  }

  async _track (conversationId, from, ts, d, force) {
    const existing = this.M.records.get(d.core.key)
    if (existing) {
      if (existing.dir !== 'in' || existing.conv !== conversationId || existing.from !== from || existing.id !== d.id || existing.key !== d.key) {
        throw media.mediaError('MEDIA_INVALID', 'media: the core is already another photo\'s')
      }
      return existing
    }
    if (this.m.sync.entry(d.core.key)) throw media.mediaError('MEDIA_INVALID', 'media: the core is a conversation core')
    const state = this.m.states.get(conversationId)
    if (!state || state.deleted) throw media.mediaError('NOT_FOUND', 'v3: unknown conversation ' + conversationId)
    if (!await this.M.reserve(conversationId, from, { photos: 1, force })) {
      throw media.mediaError('MEDIA_OVER_BUDGET', 'media: past this member\'s photos for today')
    }
    if (state.deleted || this.M.closed) throw media.mediaError('NOT_FOUND', 'v3: unknown conversation ' + conversationId)
    const now = this.m.now()
    const rec = {
      dir: 'in',
      conv: conversationId,
      from,
      core: d.core.key,
      id: d.id,
      mime: d.mime,
      size: d.size,
      stored: d.stored,
      width: d.width,
      height: d.height,
      blocks: media.blockCount(d.stored),
      key: d.key,
      held: !!d.held,
      ts: Number.isSafeInteger(ts) && ts >= 0 ? Math.min(ts, now) : now,
      state: 'pending',
      reason: null,
      done: 0,
      opened: false,
      reserved: false,
      forced: false,
      viaBlind: false,
      attempts: 0,
      nextAt: 0
    }
    await this.M.records.put(rec)
    this.M.changed(rec)
    this.schedule(rec)
    return rec
  }

  /** Start (or queue) a download now, if it can run. */
  schedule (rec, { force = false } = {}) {
    if (rec.dropped || SETTLED.has(rec.state) || this.active.has(rec.core) || this.queue.includes(rec)) return
    if (this._expired(rec)) {
      this._settle(rec, 'expired').catch(err => this.m.emit('warning', err))
      return
    }
    if (!force && (rec.attempts >= MAX_ATTEMPTS || (rec.nextAt && this.m.now() < rec.nextAt))) return
    if (!this.M.allowed()) return
    this.queue.push(rec)
    this._pump()
  }

  /** The person asked: try again now, past the budget too with `force`. */
  download (rec, { force = false } = {}) {
    if (force && rec.state === 'over-budget') rec.forced = true
    if (rec.state === 'over-budget' && !rec.forced) return
    if (rec.state === 'over-budget' || rec.state === 'unavailable') rec.state = 'pending'
    rec.nextAt = 0
    this.schedule(rec, { force: true })
  }

  /** Someone in the conversation connected: their photos may come now (nobody else serves them). */
  onPeer (state, peer) {
    for (const rec of this.M.records.of(state.id, 'in')) {
      if (rec.from !== peer.identity) continue
      if (rec.state === 'unavailable' || rec.state === 'pending') {
        rec.nextAt = 0
        this.schedule(rec)
      }
    }
  }

  tick () {
    for (const rec of this.M.records.all('in')) {
      if (rec.state === 'pending' || rec.state === 'unavailable') this.schedule(rec)
      else if (rec.state === 'over-budget' && this._expired(rec)) this._settle(rec, 'expired').catch(err => this.m.emit('warning', err))
    }
  }

  /** The verified bytes of a 'ready' photo. */
  async read (rec) {
    if (rec.state !== 'ready') throw media.mediaError('MEDIA_NOT_READY', 'media: not downloaded')
    const core = this.m.sync.store.get({ key: b4a.from(rec.core, 'hex'), encryption: { key: b4a.from(rec.key, 'hex') } })
    await core.ready()
    try {
      return await this.M.readVerified(core, rec)
    } catch (err) {
      if (err.code === 'MEDIA_INVALID') await this._settle(rec, 'failed', 'mismatch')
      throw err
    } finally {
      await this._dispose(core)
    }
  }

  async stop (conversationId) {
    this.queue = this.queue.filter(rec => rec.conv !== conversationId)
    for (const rec of this.M.records.of(conversationId, 'in')) rec.dropped = true
    for (const core of [...this.cores.keys()]) {
      const rec = this.M.records.get(core)
      if (rec && rec.conv === conversationId) await this._cleanup(core)
    }
  }

  /** Media became unavailable: stop every download; they start again when it is back. */
  async pause () {
    this.queue = []
    for (const core of [...this.cores.keys()]) await this._cleanup(core)
  }

  async close () {
    await this.pause()
    await Promise.all([...this.running])
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  _expired (rec) {
    return this.m.now() - rec.ts >= this.M.retentionMs
  }

  _pump () {
    while (this.active.size < MAX_ACTIVE && this.queue.length && !this.m.closed) {
      const rec = this.queue.shift()
      if (rec.dropped || SETTLED.has(rec.state)) continue
      this.active.add(rec.core)
      const run = this._download(rec)
        .catch(err => this.m.emit('warning', err))
        .finally(() => {
          this.active.delete(rec.core)
          this.running.delete(run)
          this._pump()
        })
      this.running.add(run)
    }
  }

  async _download (rec) {
    if (!rec.reserved) {
      // The padded size: what this device downloads and stores (manager's Budget).
      if (!await this.M.reserve(rec.conv, rec.from, { bytes: rec.stored, force: rec.forced })) {
        rec.state = 'over-budget'
        await this.M.records.put(rec)
        this.M.changed(rec)
        return
      }
      rec.reserved = true
    }
    rec.state = 'downloading'
    rec.reason = null
    await this.M.records.put(rec)
    this.M.changed(rec)

    const core = this.m.sync.store.get({ key: b4a.from(rec.core, 'hex'), encryption: { key: b4a.from(rec.key, 'hex') } })
    await core.ready()
    this.cores.set(rec.core, core)
    // Never ours, and never a core this store already held before this
    // photo (another conversation's core, named here to make us fetch or
    // later delete it).
    if (core.writable || (!rec.opened && core.length > 0)) {
      await this._cleanup(rec.core, { purge: false })
      return this._settle(rec, 'invalid', 'core')
    }
    if (!rec.opened) {
      rec.opened = true
      await this.M.records.put(rec)
    }

    let outcome
    try {
      outcome = await this._fetch(rec, core)
    } catch (err) {
      outcome = 'stopped'
      this.m.emit('warning', err)
    }
    if (outcome === 'complete') {
      let ok = true
      try {
        await this.M.readVerified(core, rec)
      } catch (err) {
        ok = false
      }
      if (ok && (rec.viaBlind || rec.held)) await this._ack(rec)
      await this._cleanup(rec.core, { purge: !ok })
      return ok ? this._settle(rec, 'ready') : this._settle(rec, 'failed', 'mismatch')
    }
    if (outcome === 'mismatch') {
      await this._cleanup(rec.core, { purge: true })
      return this._settle(rec, 'failed', 'mismatch')
    }
    await this._cleanup(rec.core)
    if (rec.dropped) return
    if (outcome === 'stopped' || outcome === 'busy') {
      // Paused (the private route), closing, or no free link: back in line.
      rec.state = 'pending'
      if (outcome === 'busy') rec.nextAt = this.m.now() + this.M.tickMs
    } else {
      rec.state = 'unavailable'
      rec.reason = 'not-found'
      rec.nextAt = this.m.now() + RETRY_MS[Math.min(rec.attempts, RETRY_MS.length - 1)]
      rec.attempts++
    }
    await this.M.records.put(rec)
    this.M.changed(rec)
  }

  /** Fetch every block: 'complete', 'mismatch', 'unavailable', 'busy' or 'stopped'. */
  async _fetch (rec, core) {
    const M = this.M
    if (!M.allowed()) return 'stopped' // before the core goes on any connection
    const session = () => this.m.sessions.get(rec.conv)
    session()?.forEachPeer(p => M.attach(core, p.conn))
    let phase = 'direct'
    let range = null
    let done = core.contiguousLength
    let since = this.m.now()
    while (!this.m.closed && !rec.dropped && !core.closing) {
      if (!M.allowed()) return 'stopped'
      if (core.length > 0 && !range) {
        // The signed tree came first: it must be the descriptor's, exactly.
        if (core.length !== rec.blocks || core.byteLength !== rec.stored) return 'mismatch'
        range = core.download({ start: 0, end: rec.blocks })
      }
      if (core.contiguousLength >= rec.blocks) return 'complete'
      if (core.contiguousLength > done) {
        done = core.contiguousLength
        since = this.m.now()
        rec.done = done
        M.changed(rec)
      }
      const idle = this.m.now() - since
      if (phase === 'direct') {
        const peers = session()?.peers.size || 0
        if (idle >= (peers ? M.directMs : 0)) {
          if (!this.client) return 'unavailable'
          const opened = await this._link(rec, core)
          if (opened === 'busy' || opened === 'stopped') return opened
          if (!opened) return 'unavailable'
          phase = 'blind'
          since = this.m.now()
        }
      } else {
        const served = this.client.peerOf(core)
        if (served && core.length > 0) rec.viaBlind = true
        if (idle >= (core.length > 0 && served ? M.settleMs : M.appearMs)) return 'unavailable'
      }
      await M.sleep(POLL_MS)
    }
    return 'stopped'
  }

  async _link (rec, core) {
    const release = this.M.slots.acquire()
    if (!release) return 'busy'
    const slot = { link: null, release }
    this.links.set(rec.core, slot)
    try {
      slot.link = await this.client.connect(hcrypto.keyPair())
    } catch (err) {
      this._dropLink(rec.core)
      this.m.emit('warning', err)
      return false
    }
    if (this.links.get(rec.core) !== slot || rec.dropped) {
      slot.link.close().catch(() => {})
      return false
    }
    if (!this.M.allowed()) { // the route turned private while it opened
      this._dropLink(rec.core)
      slot.link.close().catch(() => {})
      return 'stopped'
    }
    core.replicate(slot.link.stream)
    return true
  }

  async _ack (rec) {
    if (!this.m.acks) return
    const token = ackToken(this.m.identity, rec.from, b4a.from(rec.core, 'hex'))
    await this.m.acks.enqueue(rec.core, rec.blocks, token).catch(err => this.m.emit('warning', err))
  }

  async _settle (rec, state, reason = null) {
    if (rec.dropped) return
    rec.state = state
    rec.reason = reason
    if (state === 'ready') rec.done = rec.blocks
    await this.M.records.put(rec)
    this.M.changed(rec)
  }

  _dropLink (core) {
    const slot = this.links.get(core)
    if (!slot) return null
    this.links.delete(core)
    slot.release()
    return slot.link
  }

  async _cleanup (coreHex, { purge = false } = {}) {
    const link = this._dropLink(coreHex)
    if (link) await link.close().catch(() => {})
    const core = this.cores.get(coreHex)
    if (core) {
      this.cores.delete(coreHex)
      await this._dispose(core)
    }
    const rec = this.M.records.get(coreHex)
    if (purge && rec) await this.M.purge(rec)
  }

  async _dispose (core) {
    const shared = core.core
    await core.close().catch(() => {})
    await this.M.settle(shared)
  }
}

module.exports = { MediaDownloads, MAX_ACTIVE, MAX_ATTEMPTS, RETRY_MS }
