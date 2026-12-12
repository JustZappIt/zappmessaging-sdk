'use strict'

/**
 * The v3 messaging engine: conversations, their cores, their sessions, and
 * first contact through the sealed mailbox. It runs beside v2 and shares no
 * state, topic, key or wire format with it.
 *
 * Delivery (M4b): appends go through delivery.js (blind-peer fallback and
 * sending states); catch-up.js fetches from the blind peer and queues acks
 * (ack-queue.js); group-admin.js holds membership and the re-key.
 *
 * Seams: M8 `blindPeer` (blind-peer-client.js); M5 `store`, `kv`,
 * `createSwarm`, `mailbox.post`, `mailbox.stamp` (with `mailbox.powBits`,
 * the bits it uses by itself), `now`, `timers`; M9/M10b the `historyKeys`
 * frame; P1 `push.issue`, `push.revoke`, `push.ping`, `push.valid`,
 * `push.flush`, `push.onGone`, `push.cancel` (push-client.js `seams()`);
 * `purgeCore`, `compact` for deleting a conversation (deletion.js);
 * `media.allowed` for photos (media-manager.js, `messenger.media`).
 *
 * Group invite links are `messenger.links` (links.js): the owner's links and
 * their join requests, and the joiner's own requests. The owner's link
 * mailboxes are read on their own random schedule (link-schedule.js), from
 * ready() to close(), through `mailbox.linkPost` if given.
 */

const EventEmitter = require('bare-events')
const b4a = require('b4a')
const kdf = require('./kdf')
const { ConversationState } = require('./conversation-state')
const { PresenceView } = require('./presence-view')
const { ConversationSession } = require('./session')
const { CoreSync } = require('./core-sync')
const { SealedMailbox } = require('./mailbox')
const { DEPOSIT_BITS } = require('./pow')
const { PowBits } = require('./pow-bits')
const { PushCaps } = require('./push-caps')
const { validateInvite, TYPES: INVITE, MAX_GROUP_MEMBERS } = require('./invites')
const { TYPES: RECORD, newMessageId, normalizeBinding } = require('./records')
const { MemoryKV } = require('./memory-kv')
const { BlindPeerClient } = require('./blind-peer-client')
const { AckQueue } = require('./ack-queue')
const { Delivery, RESUME_DELAY_MS } = require('./delivery')
const { CatchUp } = require('./catch-up')
const { GroupAdmin } = require('./group-admin')
const { OnlineSet } = require('./online')
const { Deletion } = require('./deletion')
const { KeyWait } = require('./key-wait')
const { GroupLinks } = require('./links')
const { purgeStoredCore } = require('./core-purge')
const { MediaManager } = require('./media-manager')

const { directConversationId } = kdf

const INDEX_KEY = 'v3/conversations'
const STATE_PREFIX = 'v3/conv/'
const ROTATE_AFTER_MS = 30 * 24 * 60 * 60 * 1000
const ROTATION_CHECK_MS = 60 * 60 * 1000
const ADMIN_RETRY_MS = 60 * 1000

class Messenger extends EventEmitter {
  constructor ({
    identity, store, kv = new MemoryKV(), createSwarm = null, mailbox = null,
    blindPeer = null, push = {}, hooks = {}, now = Date.now, timers, random,
    acceptInvite = () => true, purgeCore = null, compact = null, media = {}, options = {}
  }) {
    super()
    kdf.requireIdentity(identity)
    this.identity = identity
    this.self = b4a.toString(identity.publicKey, 'hex')
    this.kv = kv
    this.createSwarm = createSwarm
    this.now = now
    this.timers = timers || { setTimeout, clearTimeout, setInterval, clearInterval }
    this.random = random
    this.hooks = hooks
    this.acceptInvite = acceptInvite
    this.mailbox = mailbox && typeof mailbox.post === 'function'
      ? new SealedMailbox({ identity, post: mailbox.post, stamp: mailbox.stamp, powBits: new PowBits(mailbox.powBits ?? DEPOSIT_BITS), now })
      : null
    this.deletion = new Deletion(this, {
      purgeCore: purgeCore || ((discoveryKey) => purgeStoredCore(store, discoveryKey)),
      compact,
      keys: { index: INDEX_KEY, state: STATE_PREFIX }
    })
    this.push = new PushCaps({ kv, issue: push.issue, revoke: push.revoke, valid: push.valid, now, gone: (id) => this.deletion.gone.has(id) })
    this.pushPing = typeof push.ping === 'function' ? push.ping : null
    this.pushCancel = typeof push.cancel === 'function' ? push.cancel : null
    // Revocations queued by push.revoke go out at the next append or
    // reconnect (plan e); a token the push server calls dead is forgotten.
    this.pushFlush = typeof push.flush === 'function' ? push.flush : null
    if (typeof push.onGone === 'function') {
      push.onGone(({ conversationId, member, token }) => this.push.receiveRevoke(conversationId, member, { token }))
    }
    this.sync = new CoreSync({
      store,
      identity,
      kv,
      now,
      onRecord: (e) => this._onRecord(e),
      budget: options.memberByteBudget,
      onOverBudget: (state, member, bytes) => {
        this.emit('over-budget', { conversationId: state.id, member, bytes, budget: this.sync.budget })
      },
      onProgress: (state, entry) => {
        this._sessionOf(state.id, s => s.gossipSoon())
        if (this.catchUp_) this.catchUp_.onGrowth(state, entry)
      }
    })
    this.blind = blindPeer ? new BlindPeerClient(blindPeer) : null
    this.acks = this.blind ? new AckQueue({ client: this.blind, kv, now, timers: this.timers, delay: options.ackDelay, onSent: (e) => this.emit('ack-sent', e) }) : null
    this.delivery = new Delivery({ messenger: this, client: this.blind, kv, now, timers: this.timers, options: options.delivery })
    this.catchUp_ = this.blind ? new CatchUp({ messenger: this, client: this.blind, acks: this.acks, timers: this.timers, options: options.catchUp }) : null
    this.groups = new GroupAdmin(this, options.rekey)
    this.keyWait = new KeyWait(this, options.keyWait) // key-wait.js: sends pause after a removal (SR M4)
    this.online = new OnlineSet(this, options.sessions) // online.js: active-only sessions (M5)
    this.links = new GroupLinks(this, { ...options.links, linkPost: mailbox && mailbox.linkPost }) // links.js
    this.media = new MediaManager(this, { ...options.media, ...media }) // media-manager.js: photos
    this._resumeDelayMs = options.delivery?.resumeDelayMs ?? RESUME_DELAY_MS
    this._adminRetryMs = options.rekey?.retryMs ?? ADMIN_RETRY_MS
    this._catchUpTimer = null
    this._adminTimer = null
    this.states = new Map()
    this.views = new Map()
    this.sessions = new Map()
    this._rotationTimer = null
    this.closed = false
  }

  async ready () {
    const ids = (await this.kv.get(INDEX_KEY)) || []
    const deleting = await this.deletion.interrupted()
    for (const id of ids) {
      const json = deleting.includes(id) ? null : await this.kv.get(STATE_PREFIX + id)
      if (json) await this._activate(ConversationState.fromJSON(json))
    }
    await this.delivery.ready()
    if (this.acks) await this.acks.ready()
    await this.media.ready()
    await this.deletion.resume()
    // A removal interrupted before its delivery stopped (_onControlRecord).
    for (const state of [...this.states.values()]) if (state.removed) (await this.deletion.retire(state))()
    await this.keyWait.ready()
    this._rotationTimer = this.timers.setInterval(() => this._checkRotations(), ROTATION_CHECK_MS)
    this._adminTimer = this.timers.setInterval(() => this.groups.resume(), this._adminRetryMs)
    // Once direct peers had a chance to connect, fetch what absent members
    // left with the blind peer.
    if (this.catchUp_) this._catchUpTimer = this.timers.setTimeout(() => this.catchUp(), this._resumeDelayMs)
    await this._checkRotations()
    await this.groups.resume({ force: true })
    await this.links.start()
    this._flushPush()
  }

  conversation (id) {
    return this.states.get(id) || null
  }

  view (id) {
    return this.views.get(id) || null
  }

  session (id) {
    return this.sessions.get(id) || null
  }

  // ── Conversations ──────────────────────────────────────────────────────────

  /**
   * Start (or reopen) a DM and send the sealed first-contact invite. A DM the
   * user deleted starts again as new, with the core of any invite held for it.
   */
  async startDirect (peerHex, { name = '' } = {}) {
    const peer = kdf.toKey(peerHex, 'peer') && peerHex.toLowerCase()
    const id = directConversationId(this.self, peer)
    let state = this.states.get(id)
    if (!state) {
      // A deleted DM, or the peer's request still waiting: it opens now.
      const held = await this.deletion.reopen(id)
      state = new ConversationState({ id, kind: 'dm', secret: kdf.dmSecret(this.identity, peer), self: this.self, peer })
      if (held && held.sender === peer) state.setCore(peer, validateInvite(held.payload).core, this.now())
      await this._activate(state, { fresh: true })
    }
    await this._deposit(peer, { v: 3, t: INVITE.DM, ts: this.now(), name, core: normalizeBinding(this._myBinding(state)) })
    return id
  }

  /** Create a group we own and invite `members` through the mailbox. */
  createGroup (opts) {
    return this.groups.create(opts)
  }

  /** Owner only: invite one more member. They are admitted when their core arrives. */
  inviteToGroup (conversationId, memberHex) {
    return this.groups.invite(conversationId, memberHex)
  }

  /**
   * Owner only: cancel an invite not yet accepted. Like a removal: a
   * `group_member_removed` record, then a re-key the invitee doesn't get
   * (its invite carried the current secret).
   */
  cancelInvite (conversationId, memberHex) {
    return this.groups.cancelInvite(conversationId, memberHex)
  }

  /**
   * Owner only: remove a member, then move the group to a new secret that
   * only the remaining members get (group-admin.js).
   */
  removeFromGroup (conversationId, memberHex) {
    return this.groups.remove(conversationId, memberHex)
  }

  /** Owner only: rename a group (a `group_renamed` record). */
  renameGroup (conversationId, name) {
    return this.groups.rename(conversationId, name)
  }

  /** Delete a conversation on this device, durably and locally (deletion.js). */
  deleteConversation (conversationId) {
    return this.deletion.delete(conversationId)
  }

  /**
   * Invites waiting for the user: requests the app held (acceptInvite
   * answered 'hold'; reason 'request') and invites to deleted conversations
   * (reason 'deleted'). [{ conversationId, kind, reason, from, name, at, cancelled }]
   */
  pendingInvites () {
    return this.deletion.pending()
  }

  /** Open a pending invite's conversation as new (replying to the sender only now), or drop the invite. */
  acceptPending (conversationId) {
    return this.deletion.accept(conversationId)
  }

  declinePending (conversationId) {
    return this.deletion.decline(conversationId)
  }

  // ── Messages ───────────────────────────────────────────────────────────────

  /**
   * Append a message to our core. Online neighbours replicate it directly.
   * Resolves { id, coreKey, seq }, or { id, queued: true } while the group
   * waits for its new key after a removal (key-wait.js): it is sent then,
   * with a 'queued-sent' event.
   */
  async send (conversationId, body) {
    const state = this._state(conversationId)
    if (state.removed) throw new Error('v3: removed from ' + conversationId)
    // Owner: a removal in progress still writes under the old secret, which
    // the removed member reads. Finish it first, so this goes to the new one.
    if (state.removal) await this.groups.settle(state)
    const id = newMessageId()
    const record = { v: 3, t: RECORD.MESSAGE, id, ts: this.now(), body }
    // Member: the same, but only the owner can move the group on.
    if (this.keyWait.waiting(state)) {
      await this.keyWait.enqueue(state, record)
      return { id, queued: true }
    }
    const result = await this._appendTracked(state, record)
    return { id, coreKey: result.coreKey, seq: result.seq }
  }

  /**
   * "Waiting for the group key": null, or { since, timedOut, queued: [ids] }
   * after a removal until the re-key arrives. Past the timeout W11 shows the
   * queued messages as "Not sent yet"; they still go when the key arrives.
   */
  keyStatus (conversationId) {
    return this.keyWait.status(conversationId)
  }

  /** Append to our writer core, and hand the append to delivery. */
  async _appendTracked (state, record, { extra = [] } = {}) {
    const index = state.rotation.index
    const result = await this.sync.append(state, record).catch(err => { throw state.deleted ? new Error('v3: conversation deleted') : err })
    if (state.deleted) throw new Error('v3: conversation deleted')
    await this.delivery.onAppend(state, { coreKey: result.coreKey, length: result.length, index, epoch: state.epoch, extra })
    this._flushPush()
    this._sessionOf(state.id, s => s.gossipSoon())
    if (typeof this.hooks.onAppend === 'function') {
      this.hooks.onAppend({ conversationId: state.id, coreKey: result.coreKey, seq: result.seq, length: result.length, view: this.views.get(state.id) })
    }
    return result
  }

  /** 'delivered' | 'sent' | 'sending' for one of our messages, or null. */
  deliveryState (coreKey, seq) {
    return this.delivery.stateOf(coreKey, seq)
  }

  /** Our cores with messages still Sending… (beforeunload, W11). */
  sending () {
    return this.delivery.sending()
  }

  /**
   * Fetch from the blind peer what absent members left there: one
   * conversation at a time, each over a fresh link (catch-up.js). The app
   * calls it on a push ping or when it opens.
   */
  catchUp (conversationIds = null) {
    return this.catchUp_ ? this.catchUp_.run(conversationIds) : Promise.resolve([])
  }

  /** Rotate our writer core (also done automatically every 30 days). */
  async rotateCore (conversationId) {
    const state = this._state(conversationId)
    if (state.removed) throw new Error('v3: removed from ' + conversationId)
    const index = state.rotation.index
    const epoch = state.epoch
    const { appended } = await this.sync.rotate(state)
    await this._save(state)
    // The old core's last record points at the new core: absent members need it.
    if (appended) await this.delivery.onAppend(state, { coreKey: appended.coreKey, length: appended.length, index, epoch })
    this._coresChanged(state)
    this._announceCores(state)
  }

  /** `__history_keys`: hand the DM peer the v2 core keys found for it (H4 swap). */
  sendHistoryKeys (conversationId, keys) {
    const state = this._state(conversationId)
    if (state.kind !== 'dm') throw new Error('v3: history keys are for DMs')
    const peer = this.sessions.get(state.id)?.peers.get(state.peer)
    if (!peer) return false
    return peer.send('historyKeys', keys.map(k => kdf.toKey(k, 'history key')))
  }

  sendApp (conversationId, identityHex, type, payload) {
    const peer = this.sessions.get(conversationId)?.peers.get(identityHex)
    return peer ? peer.send('app', { type, payload }) : false
  }

  // ── Mailbox ────────────────────────────────────────────────────────────────

  /** Fetch and apply invites addressed to us. Our group links are read apart (links.js). */
  async drainMailbox () {
    if (!this.mailbox) return []
    const delivered = await this.mailbox.drain((entry) => this._onInvite(entry))
    await this.groups.resume()
    return delivered
  }

  async _deposit (recipient, payload) {
    if (!this.mailbox) return false
    return this.mailbox.deposit(recipient, payload)
  }

  /**
   * `acceptInvite({ sender, invite })` answers true (open), false (drop) or
   * 'hold'. 'hold' keeps an invite that would open a new conversation as a
   * request (deletion.js) until acceptPending; for anything else (a join, a
   * re-key, a DM or group that is already open) it means true.
   */
  async _onInvite ({ sender, payload }, { ask = true } = {}) {
    let invite
    try {
      invite = validateInvite(payload)
    } catch (_) {
      return true // junk: acknowledge it away
    }
    // Only ever narrows what we hold (invite-cancel.js): the app isn't asked.
    if (invite.t === INVITE.CANCEL) return this.groups.onInvite(sender, invite)
    const target = this.deletion.inviteTarget(sender, invite)
    // A group we know is only ever its owner's (group squatting, deletion.js mayOwn).
    if (invite.t === INVITE.GROUP && target && !(await this.deletion.mayOwn(target, sender))) {
      this.emit('invite-refused', { conversationId: target, kind: 'group', from: sender, reason: 'not-owner' })
      return true
    }
    // The answer to our own join request (links.js) opens even where the app
    // would hold a stranger's invite; a cancelled request's answer is dropped.
    const answer = invite.link ? await this.links.answered(sender, invite, target) : null
    if (answer && answer.status !== 'requested') return true
    let verdict = ask ? await this.acceptInvite({ sender, invite, joinRequest: answer ? answer.id : null }) : true
    if (!verdict) return true
    if (answer && !this.states.has(target)) {
      verdict = true
      await this.deletion.revive(target)
    }
    if (invite.t === INVITE.REKEY && !this.states.has(invite.conv)) return this.deletion.refresh(sender, invite)
    // An invite to a conversation the user deleted, or one the app holds,
    // waits for the user: stored before the mailbox entry is acknowledged.
    if (target && !this.states.has(target)) {
      const deleted = await this.deletion.isDeleted(target)
      if (deleted || verdict === 'hold') {
        await this.deletion.hold(target, { sender, payload, kind: invite.t === INVITE.DM ? 'dm' : 'group', name: invite.name, reason: deleted ? 'deleted' : 'request' })
        return true
      }
    }

    if (invite.t === INVITE.DM) {
      const id = directConversationId(this.self, sender)
      let state = this.states.get(id)
      const fresh = !state
      if (fresh) state = new ConversationState({ id, kind: 'dm', secret: kdf.dmSecret(this.identity, sender), self: this.self, peer: sender })
      if (state.setCore(sender, invite.core, this.now()) === 'invalid') return true
      if (fresh) {
        await this._activate(state, { fresh: true })
        await this._deposit(sender, { v: 3, t: INVITE.DM, ts: this.now(), name: '', core: normalizeBinding(this._myBinding(state)) })
        this.emit('conversation', { conversationId: id, kind: 'dm', from: sender, name: invite.name })
      } else {
        await this._coreLearned(state, sender)
      }
      return true
    }

    const done = await this.groups.onInvite(sender, invite)
    if (answer && this.states.has(target)) await this.links.consume(answer.id, target)
    return done
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  async _activate (state, { fresh = false } = {}) {
    // An invite that passed the deleted check just before a delete began.
    if (this.deletion.gone.has(state.id)) throw new Error('v3: conversation deleted')
    this.states.set(state.id, state)
    // A group we were removed from never opens a core again: the app purges
    // them (W8), and reopening would re-create them empty.
    if (!state.removed) {
      await this.sync.ensureWriter(state)
      await this.sync.openAll(state)
    }
    if (fresh) await this._save(state, { index: true })
    await this._startSession(state)
  }

  /** A fresh presence view and session for the state's current secret. */
  async _startSession (state) {
    const view = new PresenceView({ state, identity: this.identity, now: this.now })
    this.views.set(state.id, view)
    if (!this.createSwarm || this.closed || state.removed || state.deleted || !this.online.allows(state.id)) return
    const session = new ConversationSession({
      state,
      view,
      identity: this.identity,
      createSwarm: this.createSwarm,
      lengths: () => this.sync.lengths(state),
      now: this.now,
      timers: this.timers,
      random: this.random
    })
    session.on('peer', (peer) => this._onPeer(state, peer).catch(err => this.emit('warning', err)))
    session.on('peer-closed', (peer) => this.emit('peer-closed', { conversationId: state.id, identity: peer.identity }))
    session.on('frame', (frame) => this._onFrame(state, frame).catch(err => this.emit('warning', err)))
    session.on('day', (day) => this.emit('session-day', { conversationId: state.id, ...day }))
    session.on('claims', () => this.delivery.onClaims(state))
    session.on('error', (err) => this.emit('warning', err))
    this.sessions.set(state.id, session)
    await session.start()
  }

  async _onPeer (state, peer) {
    this.sync.replicateTo(state, peer.conn)
    this.media.onPeer(state, peer)
    this._flushPush()
    const me = state.members.get(this.self)
    if (me && me.current) peer.send('cores', { current: me.current, previous: me.previous })
    this.emit('peer', { conversationId: state.id, identity: peer.identity })
    try {
      const cap = await this.push.capFor(state.id, peer.identity)
      if (cap) peer.send('pushCap', cap)
    } catch (err) {
      this.emit('warning', err)
    }
  }

  async _onFrame (state, { peer, name, value }) {
    if (state.deleted) return
    const from = peer.identity
    switch (name) {
      case 'cores': {
        if (state.isOwner() && (state.pending.has(from) || state.rekeyWaiting[from])) {
          await this.groups._serial(state.id, () => this.groups.onMemberCore(state, from, value.current))
          if (state.pending.has(from)) break
        }
        if (!state.isMember(from)) break
        const result = state.setCore(from, value.current, this.now())
        let changed = result === 'new' || result === 'history'
        for (const p of value.previous) changed = state.addPreviousCore(from, p) || changed
        if (changed) await this._coreLearned(state, from)
        break
      }
      case 'historyKeys':
        if (state.kind === 'dm') {
          this.emit('history-keys', { conversationId: state.id, from, keys: value.map(k => b4a.toString(k, 'hex')) })
        }
        break
      case 'pushCap':
        await this.push.receive(state.id, from, value)
        break
      case 'pushRevoke':
        await this.push.receiveRevoke(state.id, from, value)
        break
      case 'app':
        this.emit('app', { conversationId: state.id, from, type: value.type, payload: value.payload })
        break
    }
  }

  _onRecord ({ state, writer, coreKey, seq, record }) {
    if (state.deleted) return
    if (record.t === RECORD.MESSAGE) {
      // A removed member's later writes are not shown; what arrived while it
      // was a member already was.
      if (!state.isMember(writer)) return
      this.emit('message', { conversationId: state.id, from: writer, id: record.id, ts: record.ts, body: record.body, coreKey, seq })
      return
    }
    this._onControlRecord(state, writer, coreKey, record).catch(err => this.emit('warning', err))
  }

  async _onControlRecord (state, writer, coreKey, record) {
    if (record.t === RECORD.NEXT_CORE) {
      // Only the current core's successor becomes current. A previous core's
      // successor is history we may still need, never newer than what we have.
      const current = state.members.get(writer)?.current
      const learned = current && current.key === coreKey
        ? ['new', 'history'].includes(state.setCore(writer, record.core, this.now()))
        : state.addPreviousCore(writer, record.core)
      if (learned) await this._coreLearned(state, writer)
      return
    }
    // Membership records count only from the owner's own cores, and only of
    // the current epoch: an earlier epoch's records are history, and replaying
    // them after a re-key could re-add a removed member.
    if (state.kind !== 'group' || writer !== state.owner || state.isOwner()) return
    if (state.coreEpoch(coreKey) !== state.epoch) return
    if (record.t === RECORD.RENAMED) return this.groups.onRenamed(state, record)
    if (record.t === RECORD.MEMBER_ADDED) {
      // An owner on this SDK never goes past MAX_GROUP_MEMBERS (invite()),
      // and its records never take a member's roster past it: one that would
      // is from a broken or hostile owner. Past it, a hold can't list every
      // recipient, and past 128 claims can't name every member.
      if (!state.isMember(record.member) && state.members.size >= MAX_GROUP_MEMBERS) {
        this.emit('warning', new Error('v3: group full, member_added ignored'))
        return
      }
      const added = state.addMember(record.member, { name: record.name })
      // The record names the core the member joined with. If we already know a
      // current core (an invite, the member itself, a next-core), that one is
      // as new or newer: keep it, and keep the joined-with core as history.
      let learned = added
      if (record.core) {
        learned = (state.members.get(record.member).current
          ? state.addPreviousCore(record.member, record.core)
          : ['new', 'history'].includes(state.setCore(record.member, record.core, this.now()))) || learned
      }
      if (learned) await this._coreLearned(state, record.member)
    } else if (record.t === RECORD.MEMBER_REMOVED) {
      if (record.member === this.self) return this._removedSelf(state)
      // Until the re-key, anything we write the removed member could read.
      await this.keyWait.begin(state)
      await this._memberGone(state, record.member)
    }
  }

  /** We are out of a group: removed, or (reason 'invite-cancelled') our invite was cancelled. */
  async _removedSelf (state, { reason } = {}) {
    if (state.removed) return
    state.removed = true
    await this._save(state)
    this.emit('removed', reason ? { conversationId: state.id, reason } : { conversationId: state.id })
    await this.keyWait.forget(state.id)
    await this._closeSession(state.id)
    ;(await this.deletion.retire(state))()
  }

  async _memberGone (state, member) {
    const cores = state.allCores().filter(c => c.identity === member).map(c => c.key)
    if (!state.removeMember(member)) return
    delete state.rekeyWaiting[member]
    this.delivery.memberRemoved(state, member)
    await this.sync.closeCores(cores)
    await this.push.memberRemoved(state.id, member)
    await this._save(state)
    this._coresChanged(state)
  }

  /** A member's core became known: open it, replicate it, re-sign claims. */
  async _coreLearned (state, identity) {
    const member = state.members.get(identity)
    if (member) {
      for (const b of [member.current, ...member.previous].filter(Boolean)) {
        const entry = await this.sync.openRemote(state, identity, b.key)
        if (entry) this._sessionOf(state.id, s => s.forEachPeer(p => entry.core.replicate(p.conn)))
      }
    }
    await this.sync.closeUnlisted(state)
    await this._save(state)
    this._coresChanged(state)
  }

  _coresChanged (state) {
    this._sessionOf(state.id, s => s.rosterChanged())
    this.views.get(state.id)?.refreshRoster()
    this.emit('roster', { conversationId: state.id, members: state.order.slice() })
  }

  _announceCores (state) {
    const me = state.members.get(this.self)
    const writer = this.sync.writer(state)
    this._sessionOf(state.id, s => s.forEachPeer(p => {
      if (writer) writer.core.replicate(p.conn)
      p.send('cores', { current: me.current, previous: me.previous })
    }))
  }

  async _checkRotations () {
    for (const state of this.states.values()) {
      if (!state.removed && !this.keyWait.waiting(state) && this.now() - state.rotation.startedAt >= ROTATE_AFTER_MS) {
        await this.rotateCore(state.id).catch(err => this.emit('warning', err))
      }
    }
  }

  _flushPush () {
    if (this.pushFlush && !this.closed) Promise.resolve().then(() => this.pushFlush()).catch(err => this.emit('warning', err))
  }

  _myBinding (state) {
    return state.members.get(this.self).current
  }

  _state (id) {
    const state = this.states.get(id)
    if (!state) throw new Error('v3: unknown conversation ' + id)
    return state
  }

  _owned (id) {
    const state = this._state(id)
    if (!state.isOwner()) throw new Error('v3: only the group owner can do that')
    return state
  }

  _sessionOf (id, fn) {
    const session = this.sessions.get(id)
    if (session && !session.closed) fn(session)
  }

  async _save (state, { index = false } = {}) {
    if (state.deleted) return
    await this.kv.put(STATE_PREFIX + state.id, state.toJSON())
    if (index) {
      const ids = (await this.kv.get(INDEX_KEY)) || []
      if (!ids.includes(state.id)) await this.kv.put(INDEX_KEY, [...ids, state.id])
    }
  }

  async _closeSession (id) {
    const session = this.sessions.get(id)
    this.sessions.delete(id)
    if (session) await session.close()
  }

  async close () {
    if (this.closed) return
    this.closed = true
    this.timers.clearInterval(this._rotationTimer)
    this.timers.clearInterval(this._adminTimer)
    this.timers.clearTimeout(this._catchUpTimer)
    await this.links.stop()
    this.keyWait.close()
    await this.delivery.close()
    if (this.catchUp_) await this.catchUp_.close()
    if (this.acks) this.acks.close()
    await this.media.close()
    await Promise.all([...this.sessions.keys()].map(id => this._closeSession(id)))
    await this.sync.close()
  }
}

module.exports = { Messenger, directConversationId, ROTATE_AFTER_MS }
