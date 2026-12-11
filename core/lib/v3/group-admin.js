'use strict'

/**
 * Group membership for protocol v3: creating, inviting, admitting, and the
 * re-key after a removal.
 *
 * The re-key mirrors v2's proven semantics (ipc-handler `_removeMember`,
 * `_rekeyGroup`, `_applyRekey`), done the v3 way:
 *
 * Owner, removing M:
 *  1. The removal is saved first, with the new groupId already drawn, so an
 *     interrupted removal resumes on the same secret and never rotates twice.
 *  2. `group_member_removed` goes into the owner's current core, under the
 *     old secret M can still read, and delivery tracks it for M as well, so M
 *     learns it was removed even through the blind peer.
 *  3. M is dropped: its cores close, its push token is revoked, its token
 *     leaves every hold. After a short grace (the removal record replicating
 *     to M, if connected) the old session closes.
 *  4. The group moves to epoch + 1: new groupId, so a new secret, ctx, topics
 *     and encryption key, and a new writer core under them. The old core gets
 *     no `next-core`: M can read it, and must never learn a new core key.
 *     Nothing of the new epoch is ever sent where M can read it, so M can't
 *     fetch new messages by core key, from the blind peer or anyone.
 *  5. Each remaining member, and each invitee that hasn't joined yet, gets a
 *     sealed `group-rekey` through the mailbox,
 *     and stays "waiting" until its core of the new epoch reaches the owner
 *     (its `group-join` reply, or its `cores` frame on the new topic). The
 *     owner then writes `group_member_added` with that core, so members who
 *     were offline learn it from the owner's core. A deposit that fails is
 *     tried again at 1 min, doubling to 30 min, up to MAX_RESENDS times, and
 *     once more at each start. One the mailbox took is deposited again only
 *     after 25 days, before the mailbox's 30-day sweep drops it.
 *
 * Cancelling an invite (cancelInvite) is a removal of someone pending, who
 * gets no re-key but a `group-cancel` (invite-cancel.js).
 *
 * Member, on `group-rekey` from the owner:
 *  - an older or equal epoch is ignored, except that a repeat of the current
 *    one re-sends our join (the owner may have missed it);
 *  - otherwise: drop members the owner no longer lists, switch epochs (old
 *    session closed, new writer core, new session on the new topic), take the
 *    cores the invite carries, and send our new core in a `group-join`. Until
 *    that join is posted, `joinPending` stays set and every start and mailbox
 *    drain retries it. The mailbox entry itself is only acknowledged once the
 *    switch is saved, so an interrupted switch is redelivered.
 *
 * Messages around the switch all arrive: cores of earlier epochs stay open as
 * previous cores, readable with that epoch's key; a member that hadn't
 * switched yet announces its old core as previous once it has, and others
 * read it to its end. Membership records count only from the owner's cores of
 * the current epoch.
 */

const b4a = require('b4a')
const sodium = require('sodium-universal')
const kdf = require('./kdf')
const { ConversationState } = require('./conversation-state')
const { TYPES: INVITE, MAX_GROUP_MEMBERS } = require('./invites')
const { TYPES: RECORD, normalizeBinding, validateRecord } = require('./records')
const { notifyCancelled, onCancelled } = require('./invite-cancel')

const REMOVAL_GRACE_MS = 5000
const RESEND_MIN_MS = 60 * 1000
const RESEND_MAX_MS = 30 * 60 * 1000
const MAX_RESENDS = 12
const REDEPOSIT_MS = 25 * 24 * 60 * 60 * 1000

function randomGroupId () {
  const id = b4a.alloc(32)
  sodium.randombytes_buf(id)
  return b4a.toString(id, 'hex')
}

class GroupAdmin {
  constructor (messenger, { graceMs = REMOVAL_GRACE_MS, resendMinMs = RESEND_MIN_MS, resendMaxMs = RESEND_MAX_MS, maxResends = MAX_RESENDS } = {}) {
    this.m = messenger
    this.graceMs = graceMs
    this.resendMinMs = resendMinMs
    this.resendMaxMs = resendMaxMs
    this.maxResends = maxResends
    this._serials = new Map()
  }

  /** Run admin operations on one conversation one after another. */
  _serial (id, fn) {
    const prev = this._serials.get(id) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this._serials.set(id, next)
    return next.finally(() => { if (this._serials.get(id) === next) this._serials.delete(id) })
  }

  async create ({ name = '', members = [] } = {}) {
    const m = this.m
    if (members.length + 1 > MAX_GROUP_MEMBERS) throw new Error('v3: group too large')
    const groupId = randomGroupId()
    const state = new ConversationState({
      id: kdf.groupConversationId(b4a.from(groupId, 'hex')),
      kind: 'group',
      secret: kdf.groupSecret(groupId),
      self: m.self,
      owner: m.self,
      groupId,
      name
    })
    state.addMember(m.self)
    await m._activate(state, { fresh: true })
    await m._appendTracked(state, { v: 3, t: RECORD.MEMBER_ADDED, ts: m.now(), member: m.self, name: '', core: m._myBinding(state) })
    for (const member of members) await this.invite(state.id, member)
    return state.id
  }

  /**
   * Owner only: invite one more member. They are admitted when their core
   * arrives. `link` is the proof approving a join request (links.js).
   */
  invite (conversationId, memberHex, { link = null } = {}) {
    return this._serial(conversationId, async () => {
      const m = this.m
      const state = m._owned(conversationId)
      const member = memberHex.toLowerCase()
      // Re-sending to someone already invited (Resend) adds nobody, so it works at the cap.
      const adding = state.pending.has(member) ? 0 : 1
      if (state.members.size + state.pending.size + adding > MAX_GROUP_MEMBERS) throw new Error('v3: group full')
      state.addPending(member)
      delete state.cancelNotices[member] // invited again
      await m._save(state)
      const payload = {
        v: 3,
        t: INVITE.GROUP,
        ts: m.now(),
        groupId: state.groupId,
        name: state.name,
        owner: state.owner,
        members: this._memberList(state)
      }
      if (state.epoch > 0) Object.assign(payload, { conv: state.id, epoch: state.epoch })
      if (link) payload.link = link
      await m._deposit(member, payload)
    })
  }

  /**
   * Owner only: rename the group. A `group_renamed` record in our core tells
   * the members; invites and re-keys carry the name to those who join later.
   */
  rename (conversationId, name) {
    return this._serial(conversationId, async () => {
      const m = this.m
      const state = m._owned(conversationId)
      // Checked before anything changes: length, and no control, bidi or invisible characters.
      const record = validateRecord({ v: 3, t: RECORD.RENAMED, ts: m.now(), name })
      if (state.removal) await this._finishRemoval(state, { grace: false })
      await m._appendTracked(state, record)
      state.name = record.name
      state.renamedAt = record.ts
      await m._save(state)
      m.emit('renamed', { conversationId: state.id, name: record.name })
    })
  }

  /** Member: the owner's `group_renamed` record (current epoch only, checked by the caller). */
  async onRenamed (state, record) {
    if (record.ts <= state.renamedAt) return // an older rename read late (rotated cores)
    state.name = record.name
    state.renamedAt = record.ts
    await this.m._save(state)
    this.m.emit('renamed', { conversationId: state.id, name: record.name })
  }

  _memberList (state) {
    return state.order.map(id => {
      const member = state.members.get(id)
      return { identity: id, name: member.name, core: member.current ? normalizeBinding(member.current) : null }
    })
  }

  /** Owner only: remove a member and move the group to a new secret. */
  remove (conversationId, memberHex) {
    return this._remove(conversationId, memberHex, (state, member) => state.isMember(member), 'v3: not a member')
  }

  /**
   * Owner only: cancel an invite not yet accepted (SR M5). The same path as a
   * removal: the invitee's invite carried the current secret, and every
   * re-key so far went to pending invitees too.
   */
  cancelInvite (conversationId, memberHex) {
    return this._remove(conversationId, memberHex, (state, member) => state.pending.has(member), 'v3: no pending invite for that member')
  }

  _remove (conversationId, memberHex, allowed, refusal) {
    return this._serial(conversationId, async () => {
      const m = this.m
      const state = m._owned(conversationId)
      const member = memberHex.toLowerCase()
      if (member === m.self) throw new Error('v3: the owner cannot remove itself')
      if (state.removal && state.removal.member !== member) await this._finishRemoval(state, { grace: false })
      if (!state.removal) {
        if (!allowed(state, member)) throw new Error(refusal)
        state.removal = { member, groupId: randomGroupId(), epoch: state.epoch + 1, recorded: false }
        await m._save(state)
      }
      await this._finishRemoval(state, { grace: true })
    })
  }

  /** Owner: finish a removal in progress, waiting for one already running. */
  settle (state) {
    return this._serial(state.id, async () => {
      if (state.removal && state.isOwner()) await this._finishRemoval(state, { grace: false })
    })
  }

  async _finishRemoval (state, { grace }) {
    const m = this.m
    const r = state.removal
    if (!r.recorded) {
      await m._appendTracked(state, { v: 3, t: RECORD.MEMBER_REMOVED, ts: m.now(), member: r.member }, { extra: [r.member] })
      r.recorded = true
      await m._save(state)
    }
    if (state.isMember(r.member)) await m._memberGone(state, r.member)
    else if (state.pending.has(r.member)) { // a cancelled invite
      state.pending.delete(r.member)
      delete state.rekeyWaiting[r.member]
      state.cancelNotices[r.member] = { epoch: r.epoch - 1, due: 0, delay: 0, sent: 0 }
      await m.push.memberRemoved(state.id, r.member)
      await m._save(state)
      m._coresChanged(state)
    }
    if (grace && this.graceMs > 0 && state.epoch < r.epoch) {
      await new Promise(resolve => m.timers.setTimeout(resolve, this.graceMs))
    }
    await this._switch(state, r.groupId, r.epoch, {
      prepare: () => {
        // Members, and invitees who haven't joined yet: their invite carried
        // the old secret, which the removed member knows too.
        state.rekeyWaiting = {}
        for (const id of [...state.order, ...state.pending]) if (id !== m.self) state.rekeyWaiting[id] = { due: 0, delay: 0, sent: 0 }
        state.removal = null
      }
    })
    if (state.removal) { // already switched before an interruption
      state.removal = null
      await m._save(state)
    }
    m.emit('rekeyed', { conversationId: state.id, epoch: state.epoch })
    await this.distribute(state)
  }

  /**
   * Move `state` to a new epoch: close the old session, switch the secret,
   * start a new writer core under it, save, and open the new session.
   * Idempotent: an epoch we already reached is left alone.
   */
  async _switch (state, groupId, epoch, { skipped = [], prepare = null } = {}) {
    const m = this.m
    if (state.epoch >= epoch) return false
    await m._closeSession(state.id)
    state.switchEpoch(groupId, epoch, skipped)
    await m.sync.closeUnlisted(state)
    state.rotation = { index: state.rotation.index + 1, startedAt: m.now() }
    await m.sync.ensureWriter(state)
    if (prepare) prepare()
    await m._save(state)
    await m._startSession(state)
    m._coresChanged(state)
    return true
  }

  /** Owner: (re)send the new secret to members that haven't confirmed it. */
  async distribute (state, { force = false } = {}) {
    const m = this.m
    if (!state.isOwner()) return
    const now = m.now()
    let changed = false
    for (const [member, w] of Object.entries(state.rekeyWaiting)) {
      if (!state.isMember(member) && !state.pending.has(member)) {
        delete state.rekeyWaiting[member]
        changed = true
        continue
      }
      const due = w.due <= now && w.sent < this.maxResends
      if (!due && !(force && !w.deposited)) continue
      let deposited = false
      try {
        deposited = (await m._deposit(member, this._rekeyPayload(state, member))) !== false
      } catch (err) {
        m.emit('warning', err)
      }
      if (deposited) {
        // The mailbox keeps it (30 days) until the member drains it. Copies
        // would only pile up there: a 100-member group's re-key is ~70 KB
        // sealed, against a 256 KB per-recipient limit that every other
        // sender to this member shares. Deposit again only before it expires.
        w.deposited = true
        w.sent = 0
        w.delay = 0
        w.due = now + REDEPOSIT_MS
      } else {
        w.sent++
        w.delay = Math.min(Math.max(w.delay * 2, this.resendMinMs), this.resendMaxMs)
        w.due = now + w.delay
      }
      changed = true
    }
    if (await notifyCancelled(this, state, now)) changed = true
    if (changed) await m._save(state)
  }

  _rekeyPayload (state, member) {
    // Earlier epochs a member was there for, so it can still read them. An
    // invitee that hasn't joined was there for none: it already holds the
    // secret its invite carried, and must not learn older ones, which would
    // open history from before a removal it was never part of.
    const since = state.isMember(member) ? state.members.get(member).since || 0 : Infinity
    const members = this._memberList(state)
    // An invitee that hasn't joined is listed too, so it knows it is meant.
    if (!state.isMember(member)) members.push({ identity: member, name: '', core: null })
    return {
      v: 3,
      t: INVITE.REKEY,
      ts: this.m.now(),
      conv: state.id,
      epoch: state.epoch,
      groupId: state.groupId,
      name: state.name,
      owner: state.owner,
      members,
      past: state.past.filter(p => p.epoch >= since).map(p => ({ epoch: p.epoch, groupId: p.groupId }))
    }
  }

  /**
   * Owner: a core arrived from a pending invitee (admission) or from a member
   * that hasn't confirmed the current epoch. Returns true if handled here.
   */
  async onMemberCore (state, member, binding) {
    if (!state.isOwner()) return false
    if (state.pending.has(member)) {
      await this._admit(state, member, binding)
      if (state.isMember(member) && state.rekeyWaiting[member]) {
        delete state.rekeyWaiting[member]
        await this.m._save(state)
      }
      return true
    }
    if (!state.rekeyWaiting[member]) return false
    const result = state.setCore(member, binding, this.m.now())
    if (result === 'new') {
      await this.m._appendTracked(state, { v: 3, t: RECORD.MEMBER_ADDED, ts: this.m.now(), member, name: '', core: normalizeBinding(state.members.get(member).current) })
      await this.m._coreLearned(state, member)
    }
    if (result === 'new' || result === 'same') {
      delete state.rekeyWaiting[member]
      await this.m._save(state)
    }
    return result !== 'invalid'
  }

  /** Owner: an invitee's core arrived; write `group_member_added` with it. */
  async _admit (state, member, binding) {
    const m = this.m
    if (!state.pending.has(member) && !state.isMember(member)) return
    const wasMember = state.isMember(member)
    state.addMember(member)
    const result = state.setCore(member, binding, m.now())
    if (result !== 'new') {
      // A bad core, or the same join arriving twice (mailbox and channel).
      if (!wasMember) {
        state.removeMember(member)
        state.addPending(member)
      }
      return
    }
    await m._appendTracked(state, { v: 3, t: RECORD.MEMBER_ADDED, ts: m.now(), member, name: '', core: normalizeBinding(state.members.get(member).current) })
    await m._coreLearned(state, member)
  }

  /** Group invites, joins and re-keys from the mailbox. Returns true when done with the entry. */
  async onInvite (sender, invite) {
    if (invite.t === INVITE.GROUP) return this._onGroupInvite(sender, invite)
    if (invite.t === INVITE.JOIN) {
      const state = this.m.states.get(invite.conv)
      if (state && state.isOwner() && invite.epoch === state.epoch) {
        await this._serial(state.id, () => this.onMemberCore(state, sender, invite.core))
      }
      return true
    }
    if (invite.t === INVITE.REKEY) {
      const state = this.m.states.get(invite.conv)
      if (state) await this._serial(state.id, () => this._onRekey(state, sender, invite))
      return true
    }
    if (invite.t === INVITE.CANCEL) return onCancelled(this, sender, invite)
    return true
  }

  async _onGroupInvite (sender, invite) {
    const m = this.m
    if (sender !== invite.owner) return true
    const own = kdf.groupConversationId(b4a.from(invite.groupId, 'hex'))
    if (invite.epoch === 0 && invite.conv && invite.conv !== own) return true
    const id = invite.conv || own
    if (m.states.has(id)) return true
    // We are pending until we join, so an owner on this SDK lists at most
    // MAX_GROUP_MEMBERS - 1 (invite()): with us, the group would be past it.
    if (invite.members.length >= MAX_GROUP_MEMBERS && !invite.members.some(mem => mem.identity === m.self)) return true
    const state = new ConversationState({
      id, kind: 'group', secret: kdf.groupSecret(invite.groupId), self: m.self, owner: invite.owner, groupId: invite.groupId, name: invite.name
    })
    state.epoch = invite.epoch
    state.renamedAt = invite.ts // the invite has the name as of then
    for (const mem of invite.members) {
      state.addMember(mem.identity, { name: mem.name })
      if (mem.core) state.setCore(mem.identity, mem.core, m.now())
    }
    state.addMember(m.self)
    await m._activate(state, { fresh: true })
    await m._deposit(invite.owner, { v: 3, t: INVITE.JOIN, ts: m.now(), conv: id, epoch: state.epoch, core: normalizeBinding(m._myBinding(state)) })
    m.emit('conversation', { conversationId: id, kind: 'group', from: sender, name: invite.name })
    return true
  }

  async _onRekey (state, sender, invite) {
    const m = this.m
    if (state.kind !== 'group' || state.removed || state.isOwner()) return
    if (sender !== state.owner || invite.owner !== state.owner) return
    if (invite.epoch <= state.epoch) {
      if (invite.epoch === state.epoch && invite.groupId === state.groupId) await this._sendJoin(state)
      return
    }
    if (!invite.members.some(mem => mem.identity === m.self)) return
    const listed = new Set(invite.members.map(mem => mem.identity))
    for (const id of [...state.order]) {
      if (id !== m.self && !listed.has(id)) await m._memberGone(state, id)
    }
    for (const mem of invite.members) state.addMember(mem.identity, { name: mem.name })
    await this._switch(state, invite.groupId, invite.epoch, {
      skipped: invite.past,
      prepare: () => {
        if (invite.name && invite.ts > state.renamedAt) {
          state.name = invite.name
          state.renamedAt = invite.ts
        }
        state.joinPending = true
      }
    })
    const learned = invite.members.filter(mem => mem.core && mem.identity !== m.self && state.setCore(mem.identity, mem.core, m.now()) === 'new')
    for (const mem of learned) await m._coreLearned(state, mem.identity)
    await this._sendJoin(state)
    m.emit('rekeyed', { conversationId: state.id, epoch: state.epoch })
    // Messages held since a removal go out now, under the new secret.
    m.keyWait.advanced(state).catch(err => m.emit('warning', err))
  }

  async _sendJoin (state) {
    const m = this.m
    await m._deposit(state.owner, { v: 3, t: INVITE.JOIN, ts: m.now(), conv: state.id, epoch: state.epoch, core: normalizeBinding(m._myBinding(state)) })
    if (state.joinPending) {
      state.joinPending = false
      await m._save(state)
    }
  }

  /**
   * Finish what an interruption left: a removal, a join not yet posted, and
   * re-key invites due again. Runs at start (`force` re-sends once to every
   * waiting member) and after each mailbox drain.
   */
  async resume ({ force = false } = {}) {
    for (const state of [...this.m.states.values()]) {
      if (state.kind !== 'group' || state.removed) continue
      await this._serial(state.id, async () => {
        if (state.removal && state.isOwner()) await this._finishRemoval(state, { grace: false })
        else if (state.isOwner()) await this.distribute(state, { force })
        if (state.joinPending && !state.isOwner()) await this._sendJoin(state)
      }).catch(err => this.m.emit('warning', err))
    }
  }
}

module.exports = { GroupAdmin, REMOVAL_GRACE_MS, RESEND_MIN_MS, RESEND_MAX_MS, MAX_RESENDS }
