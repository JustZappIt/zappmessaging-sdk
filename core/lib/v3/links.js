'use strict'

/**
 * Group invite links for v3 groups (messenger.links). The codec and proofs
 * are link-wire.js; this runs the protocol over the existing sealed mailbox,
 * with its proof of work and limits, and no other transport.
 *
 * Owner:
 *  - create(conversationId) draws a secret and a rendezvous key pair and
 *    returns the token to share. The link names neither the group nor the
 *    owner. A link lives `ttlMs` (default 7 days, 1 hour to 30 days); at most
 *    MAX_LINKS_PER_GROUP are live per group and MAX_LINKS in all, since each
 *    costs signed mailbox reads of its own.
 *  - Each live link's mailbox is read on its own random schedule
 *    (link-schedule.js), never by messenger.drainMailbox(), so the mailbox
 *    operator can't tie a link to its owner by when it is read. The reads
 *    are signed with the rendezvous key and go through the `linkPost` seam
 *    (default: the mailbox's own post). Requests are kept for the owner to
 *    approve or decline; none is ever approved by itself.
 *  - approve(id) is inviteToGroup with a proof (`link` on the invite) bound
 *    to that link and that request's nonce. decline(id) drops the request and
 *    sends nothing: neither a decline nor a revoke is told to the joiner, so a
 *    link holder can't learn whether a link is live or whether the owner looked.
 *  - revoke(id) forgets the rendezvous key: queued requests are discarded,
 *    and later deposits are never read (the mailbox drops them at 30 days).
 *  - An expired link takes no new requests but stays listed for GRACE_MS, so
 *    requests that came before it expired can still be approved; then it goes.
 *    Its mailbox is read once more after the expiry, then never again.
 *
 * Abuse (identities are free to mint; every deposit costs proof of work and
 * meets the mailbox's per-recipient limits):
 *  - one waiting request per joiner per link: a new one replaces the old;
 *  - at most MAX_REQUESTS waiting per link; when full, new requests are
 *    dropped (never the ones waiting) and 'link-request-dropped' is emitted;
 *  - 'link-busy' once the list is half full, so the app can suggest revoking
 *    a link that leaked (the 50% alert of the server's held-core quota);
 *  - every nonce is remembered (MAX_SEEN per link) and a request seen before
 *    is ignored, so a replayed deposit can't bring back a declined request;
 *  - members, invitees and the owner itself are ignored, and so are requests
 *    dated before the link or ahead of the clock (CLOCK_SKEW_MS).
 *
 * Joiner:
 *  - request(token, { name }) deposits a sealed request (identity, username,
 *    nonce, a MAC proving the link secret) to the rendezvous key, and keeps
 *    { link id, rendezvous key, nonce, expiry }, not the secret.
 *  - The messenger opens a group invite at once, whatever the app's
 *    acceptInvite would hold, only when answered() finds it carries a valid
 *    proof for one of our outstanding requests; then that request is used up.
 *    Any other invite from a stranger is still held. A `false` from the app
 *    (a blocked owner) still drops it.
 *  - cancel(id) deposits a withdrawal and keeps the request as cancelled
 *    until it expires, so an approval that crosses it is dropped.
 *
 * State is in the messenger's KV (sealed at rest in the browser, idb-kv.js).
 */

const b4a = require('b4a')
const wire = require('./link-wire')
const { SealedMailbox } = require('./mailbox')
const { LinkSchedule } = require('./link-schedule')

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const DEFAULT_TTL_MS = 7 * DAY_MS
const MIN_TTL_MS = HOUR_MS
const MAX_TTL_MS = 30 * DAY_MS
const GRACE_MS = 7 * DAY_MS
const CLOCK_SKEW_MS = 5 * 60 * 1000
const MAX_LINKS_PER_GROUP = 3
const MAX_LINKS = 12
const MAX_REQUESTS = 50
const MAX_SEEN = 1024
const MAX_OUTSTANDING = 20

const INDEX_KEY = 'v3/links'
const LINK_PREFIX = 'v3/link/'
const JOINS_KEY = 'v3/join-requests'

const hex = (buf) => b4a.toString(buf, 'hex')

class GroupLinks {
  /**
   * `linkPost` is the transport for link reads (the messenger's
   * mailbox.linkPost); `readMinMs`, `readMaxMs`, `timers` and `random` set
   * the read schedule (link-schedule.js).
   */
  constructor (messenger, { maxRequests = MAX_REQUESTS, linkPost = null, readMinMs, readMaxMs, timers, random } = {}) {
    this.m = messenger
    this.kv = messenger.kv
    this.maxRequests = maxRequests
    this.linkPost = typeof linkPost === 'function' ? linkPost : null
    this._queue = Promise.resolve()
    this.schedule = new LinkSchedule({
      read: (id) => this._read(id),
      ids: async () => (await this._links()).filter(l => !l.closed).map(l => l.id),
      timers: timers || messenger.timers,
      random: random || messenger.random,
      now: () => this.m.now(),
      minMs: readMinMs,
      maxMs: readMaxMs,
      onError: (err) => this.m.emit('warning', err)
    })
  }

  /** Start reading our links (messenger.ready). */
  start () {
    return this.m.mailbox ? this.schedule.start() : Promise.resolve()
  }

  /** Stop reading them, for good (messenger.close). */
  stop () {
    return this.schedule.stop()
  }

  /** One operation at a time: every change reads and writes whole records. */
  _serial (fn) {
    const next = this._queue.catch(() => {}).then(fn)
    this._queue = next.catch(() => {})
    return next
  }

  _mailbox () {
    if (!this.m.mailbox) throw new Error('v3: group links need the mailbox')
    return this.m.mailbox
  }

  async _ids () {
    return (await this.kv.get(INDEX_KEY)) || []
  }

  async _links () {
    const out = []
    for (const id of await this._ids()) {
      const link = await this.kv.get(LINK_PREFIX + id)
      if (link) out.push(link)
    }
    return out
  }

  async _put (link) {
    await this.kv.put(LINK_PREFIX + link.id, link)
  }

  async _drop (link) {
    this.schedule.remove(link.id)
    await this.kv.del(LINK_PREFIX + link.id)
    await this.kv.put(INDEX_KEY, (await this._ids()).filter(x => x !== link.id))
  }

  _view (link) {
    const rendezvous = wire.rendezvousKeyPair(b4a.from(link.seed, 'hex')).publicKey
    const token = wire.encodeLink({ secret: b4a.from(link.secret, 'hex'), rendezvous, expiresAt: link.expiresAt, name: link.name || null })
    const now = this.m.now()
    return {
      id: link.id,
      conversationId: link.conv,
      token,
      name: link.name || null,
      createdAt: link.createdAt,
      expiresAt: link.expiresAt,
      status: link.expiresAt > now ? 'live' : 'expired',
      requests: link.requests.length,
      dropped: link.dropped || 0
    }
  }

  // ── Owner ──────────────────────────────────────────────────────────────────

  /**
   * Make a link for a group we own. `name` (optional, 1-48 bytes) is shown
   * to whoever holds the link before they ask to join: leave it out to keep
   * the group's name from link holders.
   */
  create (conversationId, { ttlMs = DEFAULT_TTL_MS, name = null } = {}) {
    return this._serial(async () => {
      const state = this.m._owned(conversationId)
      if (state.removed || state.deleted) throw new Error('v3: no such group')
      this._mailbox()
      if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) throw new Error('v3: link lifetime must be 1 hour to 30 days')
      await this._prune()
      const links = await this._links()
      if (links.filter(l => l.conv === conversationId).length >= MAX_LINKS_PER_GROUP) throw new Error('v3: too many links for this group')
      if (links.length >= MAX_LINKS) throw new Error('v3: too many group links')
      const { secret, seed } = wire.createLinkMaterial()
      const now = this.m.now()
      const link = {
        id: hex(wire.linkIdOf(secret)),
        conv: conversationId,
        secret: hex(secret),
        seed: hex(seed),
        createdAt: now,
        expiresAt: now + ttlMs,
        name: name || null,
        requests: [],
        seen: [],
        dropped: 0,
        busy: false
      }
      const view = this._view(link) // validates the name before anything is stored
      await this._put(link)
      await this.kv.put(INDEX_KEY, [...(await this._ids()), link.id])
      this.schedule.add(link.id)
      return view
    })
  }

  /** Our links, of one group or all: [{ id, conversationId, token, name, createdAt, expiresAt, status, requests, dropped }]. */
  async list (conversationId = null) {
    return (await this._links()).filter(l => !conversationId || l.conv === conversationId).map(l => this._view(l))
  }

  /** Forget a link: its queued requests go, and later ones are never read. */
  revoke (linkId) {
    return this._serial(async () => {
      const link = await this.kv.get(LINK_PREFIX + String(linkId))
      if (!link) return false
      await this._drop(link)
      this.m.emit('link-revoked', { conversationId: link.conv, link: link.id })
      return true
    })
  }

  /** Every link of a group goes (the group was deleted). */
  forgetGroup (conversationId) {
    return this._serial(async () => {
      for (const link of await this._links()) if (link.conv === conversationId) await this._drop(link)
    })
  }

  /** Requests waiting for the owner: [{ id, link, conversationId, from, name, at }]. */
  async requests (conversationId = null) {
    const out = []
    for (const link of await this._links()) {
      if (conversationId && link.conv !== conversationId) continue
      for (const r of link.requests) out.push({ id: r.id, link: link.id, conversationId: link.conv, from: r.from, name: r.name, at: r.at })
    }
    return out
  }

  async _find (requestId) {
    for (const link of await this._links()) {
      const request = link.requests.find(r => r.id === requestId)
      if (request) return { link, request }
    }
    return null
  }

  /**
   * Approve one request: invite the joiner with a proof for that request.
   * Resolves { conversationId, member }. A group that is full throws, and
   * the request stays.
   */
  approve (requestId) {
    return this._serial(async () => {
      const found = await this._find(String(requestId))
      if (!found) throw new Error('v3: no such join request')
      const { link, request } = found
      const state = this.m._owned(link.conv)
      // Already pending is sent again: an earlier approve may have stopped
      // after addPending, with its deposit failed.
      if (state.isMember(request.from)) {
        await this._remove(link, request.id)
        return { conversationId: link.conv, member: request.from }
      }
      const proof = wire.signAdmit(wire.rendezvousKeyPair(b4a.from(link.seed, 'hex')), {
        linkId: link.id, joiner: request.from, nonce: request.id, owner: this.m.self, conv: link.conv
      })
      await this.m.groups.invite(link.conv, request.from, { link: proof })
      await this._remove(link, request.id)
      return { conversationId: link.conv, member: request.from }
    })
  }

  /** Drop a request. Nothing is sent to the joiner. */
  decline (requestId) {
    return this._serial(async () => {
      const found = await this._find(String(requestId))
      if (!found) return false
      await this._remove(found.link, found.request.id)
      return true
    })
  }

  async _remove (link, requestId) {
    link.requests = link.requests.filter(r => r.id !== requestId)
    if (link.requests.length < this.maxRequests / 2) link.busy = false
    await this._put(link)
  }

  /** Links past their grace go. */
  async _prune () {
    const now = this.m.now()
    for (const link of await this._links()) {
      if (link.expiresAt + GRACE_MS <= now || !this.m.states.get(link.conv)?.isOwner()) {
        await this._drop(link)
        this.m.emit('link-expired', { conversationId: link.conv, link: link.id })
      }
    }
  }

  /**
   * Read one link's mailbox: the schedule's call, at that link's own moment.
   * Resolves true while the link is to be read again.
   */
  async _read (linkId) {
    if (!this.m.mailbox || this.m.closed) return false
    await this._serial(() => this._prune())
    const link = await this.kv.get(LINK_PREFIX + linkId)
    if (!link || link.closed) return false
    await this._readLink(link)
    const after = await this.kv.get(LINK_PREFIX + linkId)
    return !!after && !after.closed
  }

  /** Tests only: read every link now, one after another, which the schedule never does. */
  async _readAllNow () {
    if (!this.m.mailbox) return []
    await this._serial(() => this._prune())
    const handled = []
    for (const link of await this._links()) if (!link.closed) handled.push(...await this._readLink(link))
    return handled
  }

  async _readLink (link) {
    const startedAt = this.m.now()
    const identity = wire.rendezvousKeyPair(b4a.from(link.seed, 'hex'))
    const box = new SealedMailbox({ identity, post: this.linkPost || this.m.mailbox.post, stamp: this.m.mailbox.stamp, now: this.m.now })
    try {
      const handled = await box.drain((entry) => this._serial(() => this._onEntry(link.id, entry)))
      // The mailbox has no deposit time and a request's ts is the joiner's
      // word, so a link holder could backdate one for as long as we kept
      // reading. One full read after the expiry takes in what came in time;
      // after it the link's mailbox is never read again.
      if (startedAt > link.expiresAt + CLOCK_SKEW_MS) await this._serial(() => this._close(link.id))
      return handled
    } catch (err) {
      this.m.emit('warning', err)
      return []
    }
  }

  async _close (linkId) {
    const link = await this.kv.get(LINK_PREFIX + linkId)
    if (link && !link.closed) await this._put({ ...link, closed: true })
  }

  /** One mailbox entry of a link. True: done with it (acknowledged). */
  async _onEntry (linkId, { sender, payload }) {
    const link = await this.kv.get(LINK_PREFIX + linkId)
    if (!link) return true // revoked meanwhile: discarded
    const withdrawal = wire.openWithdrawal(payload)
    if (withdrawal) {
      if (link.requests.some(r => r.id === withdrawal.nonce && r.from === sender)) {
        await this._remove(link, withdrawal.nonce)
        this.m.emit('link-request-withdrawn', { conversationId: link.conv, link: link.id, id: withdrawal.nonce, from: sender })
      }
      return true
    }
    const request = wire.openJoinRequest(payload, {
      secret: b4a.from(link.secret, 'hex'),
      rendezvous: wire.rendezvousKeyPair(b4a.from(link.seed, 'hex')).publicKey,
      joiner: b4a.from(sender, 'hex')
    })
    if (!request) return true // not a request for this link
    const now = this.m.now()
    if (request.ts < link.createdAt - CLOCK_SKEW_MS || request.ts > now + CLOCK_SKEW_MS || request.ts > link.expiresAt + CLOCK_SKEW_MS) return true
    if (link.seen.includes(request.nonce)) return true // a replay, or a retry of one already handled
    link.seen = [...link.seen, request.nonce].slice(-MAX_SEEN)
    const state = this.m.states.get(link.conv)
    if (!state || !state.isOwner() || sender === this.m.self || state.isMember(sender) || state.pending.has(sender)) {
      await this._put(link)
      return true
    }
    const entry = { id: request.nonce, from: sender, name: request.name, at: now, ts: request.ts }
    const i = link.requests.findIndex(r => r.from === sender)
    if (i !== -1) {
      link.requests[i] = entry // the same joiner asking again: the newest counts
    } else if (link.requests.length >= this.maxRequests) {
      link.dropped = (link.dropped || 0) + 1
      await this._put(link)
      this.m.emit('link-request-dropped', { conversationId: link.conv, link: link.id, dropped: link.dropped })
      return true
    } else {
      link.requests.push(entry)
    }
    const busy = !link.busy && link.requests.length >= this.maxRequests / 2
    if (busy) link.busy = true
    await this._put(link)
    this.m.emit('link-request', { conversationId: link.conv, link: link.id, id: entry.id, from: sender, name: entry.name })
    if (busy) this.m.emit('link-busy', { conversationId: link.conv, link: link.id, requests: link.requests.length, max: this.maxRequests })
    return true
  }

  // ── Joiner ─────────────────────────────────────────────────────────────────

  async _joins () {
    const now = this.m.now()
    return ((await this.kv.get(JOINS_KEY)) || []).filter(r => r.expiresAt + GRACE_MS > now)
  }

  _joinView (r) {
    return { id: r.id, link: r.link, name: r.hint, at: r.at, expiresAt: r.expiresAt, status: r.status, sent: r.sent }
  }

  /**
   * Ask to join through a link (the token or the URL). `name` is our
   * username, or ''. Resolves { id, link, name (the link's hint), at,
   * expiresAt, status: 'requested', sent }. Asking again on the same link
   * re-sends the same request.
   */
  request (text, { name = '' } = {}) {
    return this._serial(async () => {
      const mailbox = this._mailbox()
      const parsed = wire.parseLink(text)
      const now = this.m.now()
      if (parsed.expiresAt <= now) throw new wire.LinkError('EXPIRED')
      if (name !== '' && !wire.isUsername(name)) throw new Error('v3: name must be a username')
      const linkId = hex(wire.linkIdOf(parsed.secret))
      const rendezvous = hex(parsed.rendezvous)
      if (await this.kv.get(LINK_PREFIX + linkId)) throw new Error('v3: that is our own link')
      let joins = await this._joins()
      let rec = joins.find(r => r.link === linkId && r.rendezvous === rendezvous && r.status === 'requested')
      if (rec && rec.sent) return this._joinView(rec)
      if (!rec) {
        rec = { id: hex(wire.randomNonce()), link: linkId, rendezvous, hint: parsed.name, at: now, expiresAt: parsed.expiresAt, status: 'requested', sent: false }
        joins = [...joins, rec].slice(-MAX_OUTSTANDING)
      }
      await this.kv.put(JOINS_KEY, joins)
      const payload = wire.createJoinRequest({
        secret: parsed.secret, rendezvous: parsed.rendezvous, joiner: this.m.identity.publicKey, nonce: b4a.from(rec.id, 'hex'), ts: now, name
      })
      await mailbox.deposit(rendezvous, payload)
      rec.sent = true
      await this.kv.put(JOINS_KEY, joins)
      this.m.emit('join-request', this._joinView(rec))
      return this._joinView(rec)
    })
  }

  /** Our requests still waiting (and cancelled ones until they expire). */
  async outstanding () {
    return (await this._joins()).map(r => this._joinView(r))
  }

  /** Take a request back: a withdrawal goes to the owner, best effort. */
  cancel (requestId) {
    return this._serial(async () => {
      const joins = await this._joins()
      const rec = joins.find(r => r.id === requestId)
      if (!rec || rec.status !== 'requested') return false
      rec.status = 'cancelled'
      await this.kv.put(JOINS_KEY, joins)
      if (rec.sent && this.m.mailbox) {
        await this.m.mailbox.deposit(rec.rendezvous, wire.createWithdrawal({ nonce: rec.id, ts: this.m.now() })).catch(err => this.m.emit('warning', err))
      }
      return true
    })
  }

  /**
   * Does this group invite answer one of our requests? Its `link` proof must
   * verify under the rendezvous key of the link we asked on, for us, from the
   * invite's sender, for the conversation it opens. Resolves the request
   * ({ id, status }) or null.
   */
  async answered (sender, invite, conversationId) {
    if (!invite.link || !conversationId) return null
    const rec = (await this._joins()).find(r => r.id === invite.link.nonce && r.link === invite.link.id)
    if (!rec) return null
    const ok = wire.verifyAdmit(invite.link, b4a.from(rec.rendezvous, 'hex'), {
      joiner: this.m.identity.publicKey, owner: sender, conv: conversationId
    })
    return ok ? { id: rec.id, status: rec.status } : null
  }

  /** The invite opened: the request is used up, so its proof never opens anything again. */
  consume (requestId, conversationId) {
    return this._serial(async () => {
      await this.kv.put(JOINS_KEY, (await this._joins()).filter(r => r.id !== requestId))
      this.m.emit('join-request-answered', { id: requestId, conversationId })
    })
  }
}

module.exports = {
  GroupLinks,
  DEFAULT_TTL_MS,
  MIN_TTL_MS,
  MAX_TTL_MS,
  GRACE_MS,
  CLOCK_SKEW_MS,
  MAX_LINKS_PER_GROUP,
  MAX_LINKS,
  MAX_REQUESTS,
  MAX_SEEN,
  MAX_OUTSTANDING
}
