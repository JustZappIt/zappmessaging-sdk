'use strict'

/**
 * Sending a photo (media.js has the format): the sender's side of v3 media.
 *
 * send() writes the bytes to a new media core, then:
 * - if every recipient is online (in the conversation's presence view), the
 *   descriptor goes out at once in an ordinary message, and they fetch the
 *   media core directly from us over the conversation's connections;
 * - if anyone is absent, the media core goes to the blind peer first: a
 *   signed `hold` (a v2 hold of kind 'media', so the blind peer counts it
 *   against its photo quota, not text's) with the absent recipients' ack
 *   tokens and its own budget (one 1 MiB proof-of-work unit), then an
 *   upload over a link with a fresh
 *   key. Only once the blind peer holds every block does the descriptor go
 *   out (marked `held`), so nobody is ever shown a photo that is nowhere to
 *   be fetched. Until then the send can be cancelled, and nobody saw it.
 *   The hold lists every recipient, not only the absent ones: at 'sent' we
 *   stop serving the photo, so one online now but slow to fetch (a sleeping
 *   tab) fetches it there too, and the blind peer keeps it until they ack.
 * - 30 s after the descriptor (CHECK_MS, as for text), any recipient we
 *   haven't seen fetch every block over a direct connection is added to the
 *   hold, and the core uploaded if it wasn't.
 *
 * States: 'uploading' (to the blind peer, before the descriptor), 'sending'
 * (descriptor out; recipients or the blind peer still fetching, or a hold
 * update still to make), 'sent' (the blind peer holds every block, under a
 * hold listing every recipient it must), 'delivered' (every recipient was seen
 * holding it, over a direct connection), 'failed' (the blind peer refused
 * the hold or stayed unreachable, the descriptor out or not, or the
 * descriptor couldn't be written; retry() tries again).
 *
 * The record is persisted, so a closed tab resumes the upload and sends the
 * descriptor when it reopens. It ends at 'delivered' (any hold released),
 * at 'sent' (the others fetch it from the blind peer and ack it there, and
 * its 30-day cap drops it), or after RETENTION_MS.
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const { signHold, budgetFor, holdPeriod, MAX_TOKENS } = require('./hold')
const { ackToken, tokenHash } = require('./ack-tokens')
const { BlindPeerClient } = require('./blind-peer-client')
const media = require('./media')

const NAME_PREFIX = 'zapp-v3-media/'
const MAX_HOLD_FAILURES = 6
const MAX_HOLD_RETRY_MS = 5 * 60 * 1000

class MediaUploads {
  /** @param {import('./media-manager').MediaManager} M */
  constructor (M) {
    this.M = M
    this.m = M.m
    this.cores = new Map() // core hex -> open media core session
    this.links = new Map() // core hex -> { link, release }
    this._busy = new Map()
  }

  get client () { return this.m.blind }

  /**
   * Write `bytes` to a new media core and start sending it. Resolves
   * { ref, mediaId } once the bytes are stored, before anything is sent.
   */
  async send (conversationId, bytes, { mime, width, height, thumb, body = {} } = {}) {
    const M = this.M
    const state = this.m._state(conversationId)
    if (state.removed) throw media.mediaError('NOT_MEMBER', 'v3: removed from ' + conversationId)
    M.requireAvailable()
    if (!body || typeof body !== 'object' || Array.isArray(body) || 'media' in body) throw media.mediaError('MEDIA_INVALID', 'media: bad body')
    const data = b4a.isBuffer(bytes) ? bytes : (bytes instanceof Uint8Array ? b4a.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null)
    if (!data || data.byteLength === 0) throw media.mediaError('MEDIA_INVALID', 'media: no bytes')
    if (data.byteLength > media.MAX_BYTES) throw media.mediaError('MEDIA_TOO_LARGE', 'media: larger than ' + media.MAX_BYTES + ' bytes')
    media.checkImage(data, { mime, width, height })
    if (thumb !== undefined) media.thumbBytes(thumb)

    const id = media.mediaIdOf(data)
    const key = b4a.alloc(32)
    sodium.randombytes_buf(key)
    const name = NAME_PREFIX + conversationId + '/' + b4a.toString(hcrypto.randomBytes(16), 'hex')
    const core = this.m.sync.store.get({ name, encryption: { key } })
    await core.ready()
    // Zeros up to the size class, inside the core's encryption (media.js).
    const stored = media.paddedSize(data.byteLength)
    await core.append(media.toBlocks(media.pad(data)))
    const binding = media.signMediaBinding(this.m.identity, conversationId, { id, size: data.byteLength, stored }, core.keyPair)
    const coreHex = b4a.toString(core.key, 'hex')
    if (binding.key !== coreHex) throw new Error('media: core is not a quorum-1 ed25519 core')
    const descriptor = { v: media.VERSION, id, mime, size: data.byteLength, stored, width, height, key: b4a.toString(key, 'hex'), core: binding }
    if (thumb !== undefined) descriptor.thumb = thumb
    media.validateDescriptor(descriptor)

    const recipients = state.order.filter(r => r !== this.m.self)
    const view = this.m.views.get(conversationId)
    const absent = recipients.filter(r => !view || view.fallback || !view.isOnline(r))
    const held = this.client && absent.length ? [...absent, ...recipients.filter(r => !absent.includes(r))] : []
    const rec = {
      dir: 'out',
      conv: conversationId,
      core: coreHex,
      name,
      id,
      mime,
      size: data.byteLength,
      stored,
      width,
      height,
      blocks: core.length,
      descriptor,
      body,
      state: 'uploading',
      reason: null,
      message: null,
      recipients,
      known: {},
      pending: held,
      registered: false,
      dirty: !!this.client && absent.length > 0,
      adding: false,
      lastSeq: 0,
      held: 0,
      checkAt: 0,
      failures: 0,
      retryAt: 0,
      createdAt: this.m.now()
    }
    if (state.deleted) {
      await this._dispose(core)
      throw new Error('v3: conversation deleted')
    }
    this.cores.set(coreHex, core)
    await M.records.put(rec)
    this._attachAll(rec, core)
    M.changed(rec)
    this.run(rec)
    return { ref: coreHex, mediaId: id }
  }

  /** Cancel a send whose descriptor hasn't gone out: nobody saw it. Its core is deleted. */
  async cancel (rec) {
    if (rec.message) throw media.mediaError('MEDIA_ALREADY_SENT', 'media: already sent')
    rec.dropped = true // before the wait: an evaluation now never sends the descriptor
    await this._serial(rec, async () => {
      if (rec.message) {
        // Its descriptor was already on its way when the cancel came. The
        // evaluation that sent it saw `dropped` and saved nothing: save it
        // now, or a reopened tab would send the descriptor again.
        rec.dropped = false
        await this.M.records.put(rec)
        this.M.changed(rec)
        throw media.mediaError('MEDIA_ALREADY_SENT', 'media: already sent')
      }
      const release = await this._releaseBody(rec)
      await this._closeLink(rec.core)
      await this._closeCore(rec.core)
      if (release) this._sendRelease(rec, release)
      await this.M.purge(rec)
      await this.M.records.del(rec.core)
    })
    this.M.changed({ ...rec, state: 'cancelled' })
  }

  /** Retry a failed send: the hold, the upload, or the descriptor. */
  retry (rec) {
    // 'gone' (its core left this device) has ended: nothing would run it again.
    if (rec.state !== 'failed' || rec.ended) return
    rec.state = rec.message ? 'sending' : 'uploading'
    rec.reason = null
    rec.failures = 0
    rec.retryAt = 0
    if (rec.pending.length) rec.dirty = true
    this.M.changed(rec)
    this.run(rec)
  }

  /** A new connection in a conversation: offer it the cores still being sent. */
  onPeer (state, peer) {
    for (const rec of this.M.records.of(state.id, 'out')) {
      if (!this._active(rec)) continue
      const core = this.cores.get(rec.core)
      if (core && this.M.allowed()) this.M.attach(core, peer.conn)
      this.run(rec)
    }
  }

  tick () {
    for (const rec of this.M.records.all('out')) if (this._active(rec)) this.run(rec)
  }

  /**
   * The conversation is going (deleted, or we were removed): stop, close,
   * and return signed releases for every hold the blind peer may have.
   */
  async stop (conversationId) {
    const releases = []
    for (const rec of this.M.records.of(conversationId, 'out')) {
      rec.dropped = true
      await this._busy.get(rec.core)?.catch(() => {})
      const body = await this._releaseBody(rec)
      if (body) releases.push(body)
      await this._closeLink(rec.core)
      await this._closeCore(rec.core)
    }
    return releases
  }

  /** Close one photo's link and core (prune). */
  async closeOne (coreHex) {
    await this._closeLink(coreHex)
    await this._closeCore(coreHex)
  }

  /** The private route came on: stop sending media on any link. */
  async pause () {
    for (const core of [...this.links.keys()]) await this._closeLink(core)
    for (const core of [...this.cores.keys()]) await this._closeCore(core)
  }

  async close () {
    await Promise.all([...this._busy.values()].map(p => p.catch(() => {})))
    await this.pause()
  }

  /**
   * The bytes of one of our own photos, read back and checked, over a
   * session of its own: the one sending uses is closed once the photo is
   * delivered or sent (and on pause), which would fail a read in flight, and
   * a read must not leave a finished photo's core open.
   */
  async read (rec) {
    const core = await this._session(rec)
    if (!core) throw media.mediaError('MEDIA_GONE', 'media: no longer on this device')
    try {
      return await this.M.readVerified(core, rec)
    } finally {
      await this._dispose(core)
    }
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  _active (rec) {
    if (rec.dropped || rec.ended) return false
    if (this.m.now() - rec.createdAt >= this.M.retentionMs) {
      rec.ended = true
      return false
    }
    // Once the blind peer holds it all ('sent'), the rest fetch it there and
    // ack it; we stop serving it, so finished photos keep no core open.
    return rec.state !== 'delivered' && rec.state !== 'sent'
  }

  run (rec) {
    return this._serial(rec, () => this._evaluate(rec)).catch(err => this.m.emit('warning', err))
  }

  _serial (rec, fn) {
    const next = (this._busy.get(rec.core) || Promise.resolve()).catch(() => {}).then(fn)
    this._busy.set(rec.core, next)
    next.finally(() => { if (this._busy.get(rec.core) === next) this._busy.delete(rec.core) }).catch(() => {})
    return next
  }

  async _open (rec) {
    const open = this.cores.get(rec.core)
    if (open) return open
    const core = await this._session(rec)
    if (core) this.cores.set(rec.core, core)
    return core
  }

  /** A new session on the photo's core, or null if it is no longer here whole. */
  async _session (rec) {
    const state = this.m.states.get(rec.conv)
    if (!state || state.deleted || rec.dropped) return null
    const core = this.m.sync.store.get({ name: rec.name, encryption: { key: b4a.from(rec.descriptor.key, 'hex') } })
    await core.ready()
    if (rec.dropped || state.deleted || b4a.toString(core.key, 'hex') !== rec.core || core.length < rec.blocks) {
      await this._dispose(core)
      return null
    }
    return core
  }

  _attachAll (rec, core) {
    if (!this.M.allowed()) return
    this.m._sessionOf(rec.conv, s => s.forEachPeer(p => this.M.attach(core, p.conn)))
  }

  async _evaluate (rec) {
    if (!this._active(rec) || this.m.closed) return
    const before = JSON.stringify([rec.state, rec.held, rec.known, rec.pending, rec.message])
    if (!this.M.allowed()) return // shows as paused (manager.tick told the app)
    const core = await this._open(rec)
    if (!core) {
      rec.state = 'failed'
      rec.reason = 'gone'
      rec.ended = true
      await this.M.records.put(rec)
      return this.M.changed(rec)
    }
    this._attachAll(rec, core)

    // Who we saw fetch it, over our direct connections.
    const peers = this.m.sessions.get(rec.conv)?.peers
    for (const r of rec.recipients) {
      const conn = peers?.get(r)?.conn
      const link = conn ? (core.peers || []).find(p => p.stream === conn) : null
      if (link && link.remoteContiguousLength > (rec.known[r] || 0)) rec.known[r] = link.remoteContiguousLength
    }
    const has = (r) => (rec.known[r] || 0) >= rec.blocks
    const pending = rec.pending.filter(r => !has(r))
    if (pending.length !== rec.pending.length) {
      rec.pending = pending
      rec.dirty = true
    }
    // The 30 s check after the descriptor: who hasn't fetched it goes to the blind peer.
    if (this.client && rec.message && rec.checkAt && this.m.now() >= rec.checkAt) {
      rec.checkAt = 0
      const late = rec.recipients.filter(r => !has(r) && !rec.pending.includes(r) && this._stillMember(rec, r))
      if (late.length) {
        rec.pending.push(...late)
        rec.dirty = true
        rec.adding = true // not 'sent' until a hold lists them (_syncHold)
      }
    }

    // A hold's stamp is bound to its period (pow.js): one still uploading or
    // waiting on recipients in a new period is renewed before it can lapse.
    if (rec.registered && rec.period !== holdPeriod(this.m.now())) rec.dirty = true
    if (this.client && rec.dirty && rec.state !== 'failed') await this._syncHold(rec, core)
    if (rec.dropped) return
    rec.held = this.client && rec.registered ? Math.min(this.client.heldLength(core), rec.blocks) : 0
    if (rec.registered && rec.held < rec.blocks && rec.state !== 'failed') await this._upload(rec, core)
    else if (this.links.has(rec.core) && (!rec.registered || rec.held >= rec.blocks)) await this._closeLink(rec.core)

    // The descriptor: once the blind peer holds the core, or at once if nobody needs it to.
    // A cancel sets `dropped` at once, so it can't race past this check.
    if (rec.dropped) return
    if (!rec.message && rec.state !== 'failed' && (rec.pending.length === 0 || (rec.registered && rec.held >= rec.blocks))) {
      await this._sendDescriptor(rec)
    }
    if (rec.message) {
      const everyone = rec.recipients.filter(r => this._stillMember(rec, r)).every(has)
      // 'sent' ends the evaluations, so only once the hold is all it must be:
      // every block, and every recipient added to it. A failed update keeps
      // it 'sending' and is retried until it gives up. A stale stamp is no
      // reason to wait: one covers its period and the next, so blocks it
      // holds outlast this record's retention, and renewals are only for
      // blocks still to upload (server/blind-api/holds.js).
      const holdReady = rec.registered && rec.held >= rec.blocks && !rec.adding
      if (everyone) rec.state = 'delivered'
      else if (rec.state !== 'failed') rec.state = holdReady ? 'sent' : 'sending'
      if (rec.state === 'delivered' && rec.registered) {
        rec.pending = []
        rec.dirty = true
        await this._syncHold(rec, core) // the release: the blind peer purges it
      }
    }
    if (rec.dropped) return
    await this.M.records.put(rec) // written only when something changed
    if (JSON.stringify([rec.state, rec.held, rec.known, rec.pending, rec.message]) !== before) this.M.changed(rec)
    if (rec.state === 'delivered' || rec.state === 'sent') {
      await this._closeLink(rec.core)
      await this._closeCore(rec.core)
    }
  }

  _stillMember (rec, r) {
    const state = this.m.states.get(rec.conv)
    return !!state && state.isMember(r)
  }

  async _sendDescriptor (rec) {
    const body = { ...rec.body, media: { ...rec.descriptor, ...(rec.registered ? { held: true } : {}) } }
    try {
      rec.message = await this.m.send(rec.conv, body)
    } catch (err) {
      rec.state = 'failed'
      rec.reason = 'send'
      this.m.emit('warning', err)
      return
    }
    rec.state = 'sending'
    rec.checkAt = this.m.now() + this.M.checkMs
  }

  async _syncHold (rec, core) {
    if (rec.retryAt && this.m.now() < rec.retryAt) return
    if (!rec.pending.length && !rec.registered) {
      rec.dirty = false
      return
    }
    const seq = Math.max(this.m.now(), rec.lastSeq + 1)
    const coreKey = b4a.from(rec.core, 'hex')
    // A hold lists at most MAX_TOKENS: the absent come first (send()).
    const tokens = rec.pending.slice(0, MAX_TOKENS).map(r => tokenHash(ackToken(this.m.identity, r, coreKey)))
    const budget = rec.pending.length ? budgetFor(core.byteLength) : 0
    const ts = this.m.now()
    const body = signHold(core.keyPair, { seq, ts, start: 0, budget, tokens, kind: 'media' })
    rec.holding = seq
    try {
      await this.client.hold(body)
    } catch (err) {
      rec.holding = 0
      if (rec.dropped) return
      rec.failures++
      rec.retryAt = this.m.now() + Math.min(this.M.tickMs * 2 ** Math.min(rec.failures, 16), MAX_HOLD_RETRY_MS)
      if (BlindPeerClient.refused(err) || rec.failures >= MAX_HOLD_FAILURES) {
        rec.state = 'failed'
        rec.reason = BlindPeerClient.refused(err) ? 'refused' : 'unreachable'
      }
      this.m.emit('warning', err)
      return
    }
    rec.holding = 0
    rec.lastSeq = seq
    rec.period = holdPeriod(ts)
    rec.failures = 0
    rec.retryAt = 0
    rec.dirty = false
    rec.adding = false
    rec.registered = rec.pending.length > 0
  }

  async _upload (rec, core) {
    // The route can turn private while the hold (and its proof of work) runs.
    if (rec.dropped || !this.M.allowed()) return
    // A link whose stream has gone (the relay link dropped) never comes back
    // by itself, and would keep its slot: close it, and open a fresh one.
    const open = this.links.get(rec.core)
    if (open && open.link && (open.link.stream.destroying || open.link.stream.destroyed)) await this._closeLink(rec.core)
    if (this.links.has(rec.core)) return
    const release = this.M.slots.acquire()
    if (!release) return // two links are busy: the next tick tries again
    const slot = { link: null, release }
    this.links.set(rec.core, slot)
    try {
      slot.link = await this.client.connect(hcrypto.keyPair())
    } catch (err) {
      this.links.delete(rec.core)
      release()
      this.m.emit('warning', err)
      return
    }
    if (rec.dropped || !this.M.allowed() || this.links.get(rec.core) !== slot) {
      if (this.links.get(rec.core) === slot) await this._closeLink(rec.core)
      else slot.link.close().catch(() => {})
      return
    }
    this.client.watch(core)
    core.replicate(slot.link.stream)
    try {
      await slot.link.addCore(core.key)
    } catch (err) {
      rec.dirty = true // re-hold, then add again
      await this._closeLink(rec.core)
      this.m.emit('warning', err)
    }
  }

  async _releaseBody (rec) {
    if (!rec.registered && !rec.holding) return null
    const core = this.cores.get(rec.core) || await this._openQuiet(rec)
    if (!core) return null
    const seq = Math.max(this.m.now(), rec.lastSeq + 1, (rec.holding || 0) + 1)
    return signHold(core.keyPair, { seq, ts: this.m.now(), start: 0, budget: 0, tokens: [], kind: 'media' })
  }

  async _openQuiet (rec) {
    try {
      const core = this.m.sync.store.get({ name: rec.name, encryption: { key: b4a.from(rec.descriptor.key, 'hex') } })
      await core.ready()
      this.cores.set(rec.core, core)
      return core
    } catch (_) {
      return null
    }
  }

  _sendRelease (rec, body) {
    if (!this.client) return
    this.client.hold(body).catch(err => this.m.emit('warning', err))
  }

  async _closeLink (coreHex) {
    const slot = this.links.get(coreHex)
    if (!slot) return
    this.links.delete(coreHex)
    slot.release()
    if (slot.link) await slot.link.close().catch(() => {})
  }

  async _closeCore (coreHex) {
    const core = this.cores.get(coreHex)
    if (!core) return
    this.cores.delete(coreHex)
    await this._dispose(core)
  }

  async _dispose (core) {
    const shared = core.core
    await core.close().catch(() => {})
    await this.M.settle(shared)
  }
}

module.exports = { MediaUploads, NAME_PREFIX }
