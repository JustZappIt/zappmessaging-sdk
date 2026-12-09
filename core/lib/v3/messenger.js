'use strict'

/**
 * The v3 messaging engine: conversations, their cores, their sessions, and
 * first contact through the sealed mailbox. It runs beside v2 and shares no
 * state, topic, key or wire format with it.
 *
 * Seams left for later PRs:
 * - M4b (delivery): `hooks.onAppend` fires after every local append with the
 *   conversation's presence view; the `app` frame carries acks and delivery
 *   states; kdf.pairSecret is the base of the derived ack tokens.
 * - M5 (browser): everything platform-specific is injected: `store`
 *   (Corestore), `kv`, `createSwarm` (a relay connection per session),
 *   `mailbox.post` (mixFetch), `now`, `timers`.
 * - M10b (v2 import session) and M9 (history listing): the `historyKeys`
 *   frame (`__history_keys`) is exchanged here; matching v2 blocks is theirs.
 * - P1 (push): `push.issue` / `push.revoke`.
 */

const EventEmitter = require('bare-events')
const b4a = require('b4a')
const sodium = require('sodium-universal')
const kdf = require('./kdf')
const { ConversationState } = require('./conversation-state')
const { PresenceView } = require('./presence-view')
const { ConversationSession } = require('./session')
const { CoreSync } = require('./core-sync')
const { SealedMailbox } = require('./mailbox')
const { PushCaps } = require('./push-caps')
const { validateInvite, TYPES: INVITE, MAX_GROUP_MEMBERS } = require('./invites')
const { TYPES: RECORD, newMessageId } = require('./records')
const { MemoryKV } = require('./memory-kv')

const { directConversationId } = kdf

const INDEX_KEY = 'v3/conversations'
const STATE_PREFIX = 'v3/conv/'
const ROTATE_AFTER_MS = 30 * 24 * 60 * 60 * 1000
const ROTATION_CHECK_MS = 60 * 60 * 1000

class Messenger extends EventEmitter {
  constructor ({
    identity, store, kv = new MemoryKV(), createSwarm = null, mailbox = null,
    push = {}, hooks = {}, now = Date.now, timers, random,
    acceptInvite = () => true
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
      ? new SealedMailbox({ identity, post: mailbox.post, stamp: mailbox.stamp, now })
      : null
    this.push = new PushCaps({ kv, issue: push.issue, revoke: push.revoke, now })
    this.sync = new CoreSync({
      store,
      identity,
      kv,
      now,
      onRecord: (e) => this._onRecord(e),
      onProgress: (state) => this._sessionOf(state.id, s => s.gossipSoon())
    })
    this.states = new Map()
    this.views = new Map()
    this.sessions = new Map()
    this._rotationTimer = null
    this.closed = false
  }

  async ready () {
    const ids = (await this.kv.get(INDEX_KEY)) || []
    for (const id of ids) {
      const json = await this.kv.get(STATE_PREFIX + id)
      if (json) await this._activate(ConversationState.fromJSON(json))
    }
    this._rotationTimer = this.timers.setInterval(() => this._checkRotations(), ROTATION_CHECK_MS)
    await this._checkRotations()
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

  /** Start (or reopen) a DM and send the sealed first-contact invite. */
  async startDirect (peerHex, { name = '' } = {}) {
    const peer = kdf.toKey(peerHex, 'peer') && peerHex.toLowerCase()
    const id = directConversationId(this.self, peer)
    let state = this.states.get(id)
    if (!state) {
      state = new ConversationState({ id, kind: 'dm', secret: kdf.dmSecret(this.identity, peer), self: this.self, peer })
      await this._activate(state, { fresh: true })
    }
    await this._deposit(peer, { v: 3, t: INVITE.DM, ts: this.now(), name, core: this._myBinding(state) })
    return id
  }

  /** Create a group we own and invite `members` through the mailbox. */
  async createGroup ({ name = '', members = [] } = {}) {
    if (members.length + 1 > MAX_GROUP_MEMBERS) throw new Error('v3: group too large')
    const groupId = b4a.alloc(32)
    sodium.randombytes_buf(groupId)
    const state = new ConversationState({
      id: kdf.groupConversationId(groupId),
      kind: 'group',
      secret: kdf.groupSecret(groupId),
      self: this.self,
      owner: this.self,
      groupId: b4a.toString(groupId, 'hex'),
      name
    })
    state.addMember(this.self)
    await this._activate(state, { fresh: true })
    await this.sync.append(state, {
      v: 3, t: RECORD.MEMBER_ADDED, ts: this.now(), member: this.self, name: '', core: this._myBinding(state)
    })
    for (const member of members) await this.inviteToGroup(state.id, member)
    return state.id
  }

  /** Owner only: invite one more member. They are admitted when their core arrives. */
  async inviteToGroup (conversationId, memberHex) {
    const state = this._owned(conversationId)
    const member = memberHex.toLowerCase()
    if (state.members.size + state.pending.size + 1 > MAX_GROUP_MEMBERS) throw new Error('v3: group full')
    state.addPending(member)
    await this._save(state)
    await this._deposit(member, {
      v: 3,
      t: INVITE.GROUP,
      ts: this.now(),
      groupId: state.groupId,
      name: state.name,
      owner: state.owner,
      members: state.order.map(id => ({ identity: id, name: state.members.get(id).name, core: state.members.get(id).current }))
    })
  }

  /**
   * Owner only: remove a member. Re-keying the group after a removal (a new
   * groupId, and core rotation onto it) is not part of this PR.
   */
  async removeFromGroup (conversationId, memberHex) {
    const state = this._owned(conversationId)
    const member = memberHex.toLowerCase()
    if (member === this.self) throw new Error('v3: the owner cannot remove itself')
    await this.sync.append(state, { v: 3, t: RECORD.MEMBER_REMOVED, ts: this.now(), member })
    await this._memberGone(state, member)
  }

  // ── Messages ───────────────────────────────────────────────────────────────

  /** Append a message to our core. Online neighbours replicate it directly. */
  async send (conversationId, body) {
    const state = this._state(conversationId)
    const id = newMessageId()
    const result = await this.sync.append(state, { v: 3, t: RECORD.MESSAGE, id, ts: this.now(), body })
    this._sessionOf(state.id, s => s.gossipSoon())
    if (typeof this.hooks.onAppend === 'function') {
      this.hooks.onAppend({ conversationId, coreKey: result.coreKey, seq: result.seq, length: result.length, view: this.views.get(state.id) })
    }
    return { id, coreKey: result.coreKey, seq: result.seq }
  }

  /** Rotate our writer core (also done automatically every 30 days). */
  async rotateCore (conversationId) {
    const state = this._state(conversationId)
    await this.sync.rotate(state)
    await this._save(state)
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

  /** Fetch and apply invites addressed to us. */
  async drainMailbox () {
    if (!this.mailbox) return []
    return this.mailbox.drain((entry) => this._onInvite(entry))
  }

  async _deposit (recipient, payload) {
    if (!this.mailbox) return false
    return this.mailbox.deposit(recipient, payload)
  }

  async _onInvite ({ sender, payload }) {
    let invite
    try {
      invite = validateInvite(payload)
    } catch (_) {
      return true // junk: acknowledge it away
    }
    if (!(await this.acceptInvite({ sender, invite }))) return true

    if (invite.t === INVITE.DM) {
      const id = directConversationId(this.self, sender)
      let state = this.states.get(id)
      const fresh = !state
      if (fresh) state = new ConversationState({ id, kind: 'dm', secret: kdf.dmSecret(this.identity, sender), self: this.self, peer: sender })
      if (state.setCore(sender, invite.core) === 'invalid') return true
      if (fresh) {
        await this._activate(state, { fresh: true })
        await this._deposit(sender, { v: 3, t: INVITE.DM, ts: this.now(), name: '', core: this._myBinding(state) })
        this.emit('conversation', { conversationId: id, kind: 'dm', from: sender, name: invite.name })
      } else {
        await this._coreLearned(state, sender)
      }
      return true
    }

    if (invite.t === INVITE.GROUP) {
      if (sender !== invite.owner) return true
      const groupId = b4a.from(invite.groupId, 'hex')
      const id = kdf.groupConversationId(groupId)
      if (this.states.has(id)) return true
      const state = new ConversationState({
        id, kind: 'group', secret: kdf.groupSecret(groupId), self: this.self, owner: invite.owner, groupId: invite.groupId, name: invite.name
      })
      for (const m of invite.members) {
        state.addMember(m.identity, { name: m.name })
        if (m.core) state.setCore(m.identity, m.core)
      }
      state.addMember(this.self)
      await this._activate(state, { fresh: true })
      await this._deposit(invite.owner, { v: 3, t: INVITE.JOIN, ts: this.now(), conv: id, core: this._myBinding(state) })
      this.emit('conversation', { conversationId: id, kind: 'group', from: sender, name: invite.name })
      return true
    }

    if (invite.t === INVITE.JOIN) {
      const state = this.states.get(invite.conv)
      if (state && state.isOwner()) await this._admit(state, sender, invite.core)
      return true
    }
    return true
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  async _activate (state, { fresh = false } = {}) {
    this.states.set(state.id, state)
    await this.sync.ensureWriter(state)
    await this.sync.openAll(state)
    if (fresh) await this._save(state, { index: true })
    const view = new PresenceView({ state, identity: this.identity, now: this.now })
    this.views.set(state.id, view)
    if (!this.createSwarm || this.closed) return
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
    session.on('peer', (peer) => this._onPeer(state, peer))
    session.on('peer-closed', (peer) => this.emit('peer-closed', { conversationId: state.id, identity: peer.identity }))
    session.on('frame', (frame) => this._onFrame(state, frame).catch(err => this.emit('warning', err)))
    session.on('day', (day) => this.emit('session-day', { conversationId: state.id, ...day }))
    session.on('error', (err) => this.emit('warning', err))
    this.sessions.set(state.id, session)
    await session.start()
  }

  async _onPeer (state, peer) {
    this.sync.replicateTo(state, peer.conn)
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
    const from = peer.identity
    switch (name) {
      case 'cores': {
        if (state.isOwner() && state.pending.has(from)) {
          await this._admit(state, from, value.current)
          break
        }
        if (!state.isMember(from)) break
        let changed = state.setCore(from, value.current) === 'new'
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
        ? state.setCore(writer, record.core) === 'new'
        : state.addPreviousCore(writer, record.core)
      if (learned) await this._coreLearned(state, writer)
      return
    }
    // Membership records count only from the owner's own cores.
    if (state.kind !== 'group' || writer !== state.owner || state.isOwner()) return
    if (record.t === RECORD.MEMBER_ADDED) {
      const added = state.addMember(record.member, { name: record.name })
      // The record names the core the member joined with. If we already know a
      // current core (an invite, the member itself, a next-core), that one is
      // as new or newer: keep it, and keep the joined-with core as history.
      let learned = added
      if (record.core) {
        learned = (state.members.get(record.member).current
          ? state.addPreviousCore(record.member, record.core)
          : state.setCore(record.member, record.core) === 'new') || learned
      }
      if (learned) await this._coreLearned(state, record.member)
    } else if (record.t === RECORD.MEMBER_REMOVED) {
      if (record.member === this.self) {
        this.emit('removed', { conversationId: state.id })
        await this._closeSession(state.id)
        return
      }
      await this._memberGone(state, record.member)
    }
  }

  /** Owner: an invitee's core arrived; write `group_member_added` with it. */
  async _admit (state, member, binding) {
    if (!state.pending.has(member) && !state.isMember(member)) return
    const wasMember = state.isMember(member)
    state.addMember(member)
    const result = state.setCore(member, binding)
    if (result === 'invalid' || (wasMember && result !== 'new')) {
      // A bad core, or the same join arriving twice (mailbox and channel):
      // nothing to record.
      if (!wasMember) {
        state.removeMember(member)
        state.addPending(member)
      }
      return
    }
    await this.sync.append(state, { v: 3, t: RECORD.MEMBER_ADDED, ts: this.now(), member, name: '', core: state.members.get(member).current })
    await this._coreLearned(state, member)
  }

  async _memberGone (state, member) {
    const cores = state.allCores().filter(c => c.identity === member).map(c => c.key)
    if (!state.removeMember(member)) return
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
      if (this.now() - state.rotation.startedAt >= ROTATE_AFTER_MS) {
        await this.rotateCore(state.id).catch(err => this.emit('warning', err))
      }
    }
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
    await Promise.all([...this.sessions.keys()].map(id => this._closeSession(id)))
    await this.sync.close()
  }
}

module.exports = { Messenger, directConversationId, ROTATE_AFTER_MS }
