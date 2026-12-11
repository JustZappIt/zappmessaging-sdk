'use strict'

/**
 * One v3 conversation's membership and core chains. Pure state, no I/O.
 *
 * - DM: two members; no owner.
 * - Group: the members the owner's `group_member_added` records added, less
 *   those its `group_member_removed` records removed. The owner also tracks
 *   pending invitees, who may connect before their `group_member_added`
 *   exists.
 *
 * "Group-state order" (the order of lengths in a have-claim, claims.js) is
 * ascending identity key, for DMs and groups alike. Every member arrives at
 * the same order however the membership records reached it, which an
 * order-of-arrival rule would not give: two invitees joining at once can be
 * seen in either order.
 *
 * Each member has a `current` core and a short list of `previous` cores
 * (core rotation, plan b2 point 5). Every core is a signed binding
 * (records.js), verified here before it's accepted.
 *
 * Epochs (groups only). A re-key after a removal (rekey.js) gives the group a
 * new secret: new groupId, ctx, topics and encryption key, epoch + 1. The
 * local conversation id stays the same. The last few groupIds are kept in
 * `past`, so cores of earlier epochs are still verified (their bindings sign
 * over that epoch's ctx) and read (with that epoch's key). Each stored binding
 * carries the epoch it verified under. A current core always belongs to the
 * current epoch: at a switch every current core becomes previous, and a core
 * of an older epoch is only ever kept as history.
 */

const b4a = require('b4a')
const { conversationContext, groupSecret, hash, writeUintBE } = require('./kdf')
const { verifyCoreBinding, normalizeBinding } = require('./records')

const MAX_PREVIOUS_CORES = 4
const MAX_PAST_EPOCHS = 4
const MAX_DROPPED = 1024
// A member's current core may change (rotation, a new device) at most
// CORE_CHANGE_BURST times at once, then once an hour (SR M1). Honest members
// change it every 30 days; the burst covers a reader following a chain of
// next-core records after months away (the longest chain anyone still serves
// is MAX_PREVIOUS_CORES links) plus a new device. A re-key empties every
// current core, so the core that follows it is not a change.
const CORE_CHANGE_BURST = 8
const CORE_CHANGE_REFILL_MS = 60 * 60 * 1000
const ROSTER_PREFIX = 'zapp-roster:v3'
const ZERO_KEY = b4a.alloc(32)
const HEX32 = /^[0-9a-f]{64}$/

function hex32 (value, name) {
  const out = (b4a.isBuffer(value) ? b4a.toString(value, 'hex') : String(value || '')).toLowerCase()
  if (!HEX32.test(out)) throw new Error(name + ' must be a 32-byte hex key')
  return out
}

/** Spend one of `member`'s core changes (a token bucket kept on the member). */
function takeCoreChange (member, now) {
  const c = validChanges(member.changes) ? member.changes : { tokens: CORE_CHANGE_BURST, at: now }
  const tokens = Math.min(CORE_CHANGE_BURST, c.tokens + Math.max(0, now - c.at) / CORE_CHANGE_REFILL_MS)
  if (tokens < 1) return false
  member.changes = { tokens: tokens - 1, at: now }
  return true
}

function validChanges (c) {
  return !!c && Number.isFinite(c.tokens) && c.tokens >= 0 && Number.isFinite(c.at)
}

class ConversationState {
  /**
   * @param {Object} o
   * @param {string} o.id local conversation id
   * @param {'dm'|'group'} o.kind
   * @param {Buffer} o.secret 32-byte conversation secret (kdf.dmSecret / kdf.groupSecret)
   * @param {string} o.self our identity (hex)
   * @param {string} [o.owner] group owner (hex)
   * @param {string} [o.groupId] group id (hex), groups only
   * @param {string} [o.peer] the other identity, DMs only
   */
  constructor ({ id, kind, secret, self, owner = null, groupId = null, peer = null, name = '' }) {
    if (kind !== 'dm' && kind !== 'group') throw new Error('conversation kind must be dm or group')
    this.id = id
    this.kind = kind
    this.secret = secret
    this.ctx = conversationContext(secret)
    this.self = hex32(self, 'self')
    this.owner = owner ? hex32(owner, 'owner') : null
    this.groupId = groupId ? hex32(groupId, 'groupId') : null
    this.name = name || ''
    this.renamedAt = 0 // ts of the last group_renamed record applied
    this.members = new Map()
    this.order = []
    this.pending = new Set()
    this.rotation = { index: 0, startedAt: 0 }
    this.epoch = 0
    this.past = [] // [{ epoch, groupId }], newest first
    this._pastCtx = new Map() // epoch -> ctx
    this.removed = false // we were removed from this group
    // Owner only: a removal in progress (rekey.js), and members still to
    // confirm the current epoch, with their resend schedule.
    this.removal = null
    this.rekeyWaiting = {}
    // Owner only: invitees whose invite was cancelled, still to be told so.
    this.cancelNotices = {}
    // Member only: we switched epochs and the owner hasn't had our new core yet.
    this.joinPending = false
    // Keys of cores no longer listed (a previous core past MAX_PREVIOUS_CORES,
    // a removed member's): still in local storage, so deleting the
    // conversation must find them. The oldest MAX_DROPPED are kept.
    this.dropped = []

    if (kind === 'dm') {
      const other = hex32(peer, 'peer')
      for (const member of [this.self, other].sort()) this.addMember(member)
    }
  }

  get peer () {
    return this.kind === 'dm' ? this.order.find(m => m !== this.self) : null
  }

  isOwner () {
    return this.kind === 'group' && this.owner === this.self
  }

  isMember (identity) {
    return this.members.has(hex32(identity, 'identity'))
  }

  /** Who may complete a hello with us: members, and (owner only) pending invitees. */
  mayConnect (identity) {
    const id = hex32(identity, 'identity')
    if (id === this.self) return false
    return this.members.has(id) || (this.isOwner() && this.pending.has(id))
  }

  addMember (identity, { name = '' } = {}) {
    const id = hex32(identity, 'identity')
    this.pending.delete(id)
    if (this.members.has(id)) {
      if (name) this.members.get(id).name = name
      return false
    }
    this.members.set(id, { identity: id, name, current: null, previous: [], since: this.epoch })
    this.order.push(id)
    this.order.sort()
    return true
  }

  removeMember (identity) {
    const id = hex32(identity, 'identity')
    this.pending.delete(id)
    const member = this.members.get(id)
    if (member) this._drop([member.current, ...member.previous])
    if (!this.members.delete(id)) return false
    this.order = this.order.filter(m => m !== id)
    return true
  }

  addPending (identity) {
    const id = hex32(identity, 'identity')
    if (!this.members.has(id) && id !== this.self) this.pending.add(id)
  }

  /** The ctx of `epoch` if we still know that epoch's secret, else null. */
  ctxOf (epoch) {
    if (epoch === this.epoch) return this.ctx
    if (!this._pastCtx.has(epoch)) {
      const past = this.past.find(p => p.epoch === epoch)
      if (!past) return null
      this._pastCtx.set(epoch, conversationContext(groupSecret(past.groupId)))
    }
    return this._pastCtx.get(epoch)
  }

  /** The groupId of `epoch`, or null. */
  groupIdOf (epoch) {
    if (epoch === this.epoch) return this.groupId
    const past = this.past.find(p => p.epoch === epoch)
    return past ? past.groupId : null
  }

  /** The epoch under which `binding` is `identity`'s, newest first; -1 if none. */
  bindingEpoch (binding, identity) {
    if (verifyCoreBinding(binding, identity, this.ctx)) return this.epoch
    for (const p of this.past) {
      if (verifyCoreBinding(binding, identity, this.ctxOf(p.epoch))) return p.epoch
    }
    return -1
  }

  /**
   * Accept `binding` as `identity`'s current core, after checking its
   * signature. A different current core moves the old one into `previous`.
   * A core of an earlier epoch is only kept as history.
   * Returns 'new' | 'same' | 'previous' (a core we already had as previous,
   * e.g. an out-of-date announcement) | 'history' (an earlier epoch's core,
   * newly kept as previous) | 'limited' (another member replaced its current
   * core too often; ignored) | 'invalid'.
   */
  setCore (identity, binding, now = Date.now()) {
    const id = hex32(identity, 'identity')
    const member = this.members.get(id)
    const b = normalizeBinding(binding)
    if (!member || !b) return 'invalid'
    const epoch = this.bindingEpoch(b, id)
    if (epoch < 0) return 'invalid'
    if (member.current && member.current.key === b.key) return 'same'
    if (member.previous.some(p => p.key === b.key)) return 'previous'
    if (epoch !== this.epoch) return this.addPreviousCore(id, b) ? 'history' : 'previous'
    if (member.current) {
      if (id !== this.self && !takeCoreChange(member, now)) return 'limited'
      member.previous.unshift(member.current)
      this._drop(member.previous.splice(MAX_PREVIOUS_CORES))
    }
    member.current = { ...b, epoch }
    return 'new'
  }

  /** Accept `binding` as one of `identity`'s previous cores (history only). */
  addPreviousCore (identity, binding) {
    const id = hex32(identity, 'identity')
    const member = this.members.get(id)
    const b = normalizeBinding(binding)
    if (!member || !b) return false
    const epoch = this.bindingEpoch(b, id)
    if (epoch < 0) return false
    if ((member.current && member.current.key === b.key) || member.previous.some(p => p.key === b.key)) return false
    if (member.previous.length >= MAX_PREVIOUS_CORES) return false
    member.previous.push({ ...b, epoch })
    return true
  }

  /** The epoch of a core we know, or null. */
  coreEpoch (coreKeyHex) {
    const key = String(coreKeyHex || '').toLowerCase()
    for (const member of this.members.values()) {
      if (member.current && member.current.key === key) return member.current.epoch || 0
      const p = member.previous.find(b => b.key === key)
      if (p) return p.epoch || 0
    }
    return null
  }

  /**
   * Move to a new group secret (rekey.js). The old groupId joins `past`; every
   * current core becomes previous, since none of them belongs to the new
   * epoch. `skipped` lists epochs between ours and the new one that we never
   * ran ({epoch, groupId}), so their cores can still be read.
   */
  switchEpoch (groupId, epoch, skipped = []) {
    if (this.kind !== 'group') throw new Error('only groups change epochs')
    if (!(epoch > this.epoch)) throw new Error('epochs only move forward')
    const past = [{ epoch: this.epoch, groupId: this.groupId }, ...this.past]
    for (const s of skipped) {
      if (s.epoch > this.epoch && s.epoch < epoch && !past.some(p => p.epoch === s.epoch)) past.push({ epoch: s.epoch, groupId: hex32(s.groupId, 'groupId') })
    }
    past.sort((a, b) => b.epoch - a.epoch)
    this.past = past.slice(0, MAX_PAST_EPOCHS)
    this._pastCtx.clear()
    this.groupId = hex32(groupId, 'groupId')
    this.secret = groupSecret(this.groupId)
    this.ctx = conversationContext(this.secret)
    this.epoch = epoch
    for (const member of this.members.values()) {
      if (!member.current) continue
      member.previous.unshift(member.current)
      this._drop(member.previous.splice(MAX_PREVIOUS_CORES))
      member.current = null
    }
  }

  /** Whose core is this? Returns { identity, current } or null. */
  coreOwner (coreKeyHex) {
    const key = String(coreKeyHex || '').toLowerCase()
    for (const member of this.members.values()) {
      if (member.current && member.current.key === key) return { identity: member.identity, current: true }
      if (member.previous.some(p => p.key === key)) return { identity: member.identity, current: false }
    }
    return null
  }

  _drop (bindings) {
    for (const b of bindings) {
      if (b && this.dropped.length < MAX_DROPPED && !this.dropped.includes(b.key)) this.dropped.push(b.key)
    }
  }

  /** Every core of the conversation, current and previous. */
  allCores () {
    const out = []
    for (const member of this.members.values()) {
      if (member.current) out.push({ identity: member.identity, key: member.current.key, current: true })
      for (const p of member.previous) out.push({ identity: member.identity, key: p.key, current: false })
    }
    return out
  }

  /** Members in group-state order, each with its current core key or null. */
  roster () {
    return this.order.map(id => {
      const member = this.members.get(id)
      return { identity: id, coreKey: member.current ? member.current.key : null }
    })
  }

  /**
   * BLAKE2b("zapp-roster:v3" ‖ uint32BE(n) ‖ n × (identity ‖ currentCoreKey|zeros)).
   * A have-claim carries it, so the lengths in the claim are only read
   * against the same roster and the same cores.
   */
  rosterHash () {
    const n = writeUintBE(b4a.alloc(4), this.order.length, 0, 4)
    const parts = [ROSTER_PREFIX, n]
    for (const { identity, coreKey } of this.roster()) {
      parts.push(b4a.from(identity, 'hex'), coreKey ? b4a.from(coreKey, 'hex') : ZERO_KEY)
    }
    return hash(parts)
  }

  toJSON () {
    return {
      id: this.id,
      kind: this.kind,
      secret: b4a.toString(this.secret, 'hex'),
      self: this.self,
      owner: this.owner,
      groupId: this.groupId,
      name: this.name,
      renamedAt: this.renamedAt,
      order: this.order.slice(),
      members: this.order.map(id => this.members.get(id)),
      pending: [...this.pending],
      rotation: { ...this.rotation },
      epoch: this.epoch,
      past: this.past.map(p => ({ ...p })),
      removed: this.removed,
      removal: this.removal ? { ...this.removal } : null,
      rekeyWaiting: JSON.parse(JSON.stringify(this.rekeyWaiting)),
      cancelNotices: JSON.parse(JSON.stringify(this.cancelNotices)),
      joinPending: this.joinPending,
      dropped: this.dropped.slice()
    }
  }

  static fromJSON (json) {
    const kind = json.kind
    const state = new ConversationState({
      id: json.id,
      kind,
      secret: b4a.from(json.secret, 'hex'),
      self: json.self,
      owner: json.owner,
      groupId: json.groupId,
      name: json.name,
      peer: kind === 'dm' ? json.order.find(m => m !== json.self) : null
    })
    state.epoch = json.epoch || 0
    state.renamedAt = Number.isSafeInteger(json.renamedAt) ? json.renamedAt : 0
    state.past = (json.past || []).map(p => ({ epoch: p.epoch, groupId: p.groupId }))
    state.removed = !!json.removed
    state.removal = json.removal || null
    state.rekeyWaiting = json.rekeyWaiting || {}
    state.cancelNotices = json.cancelNotices || {}
    state.joinPending = !!json.joinPending
    state.dropped = (json.dropped || []).filter(k => typeof k === 'string' && HEX32.test(k)).slice(0, MAX_DROPPED)
    state.members.clear()
    state.order = []
    const withEpoch = (b) => {
      const n = normalizeBinding(b)
      return n ? { ...n, epoch: b.epoch || 0 } : null
    }
    for (const m of json.members) {
      state.members.set(m.identity, {
        identity: m.identity,
        name: m.name || '',
        current: m.current ? withEpoch(m.current) : null,
        previous: (m.previous || []).map(withEpoch).filter(Boolean),
        since: m.since || 0,
        ...(Number.isSafeInteger(m.spent) && m.spent > 0 ? { spent: m.spent } : {}),
        ...(validChanges(m.changes) ? { changes: { tokens: m.changes.tokens, at: m.changes.at } } : {})
      })
      state.order.push(m.identity)
    }
    for (const p of json.pending || []) state.pending.add(p)
    state.rotation = { index: json.rotation?.index || 0, startedAt: json.rotation?.startedAt || 0 }
    return state
  }
}

module.exports = { ConversationState, MAX_PREVIOUS_CORES, MAX_PAST_EPOCHS, CORE_CHANGE_BURST, CORE_CHANGE_REFILL_MS, hex32 }
