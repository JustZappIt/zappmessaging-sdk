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
 */

const b4a = require('b4a')
const { conversationContext, hash, writeUintBE } = require('./kdf')
const { verifyCoreBinding, normalizeBinding } = require('./records')

const MAX_PREVIOUS_CORES = 4
const ROSTER_PREFIX = 'zapp-roster:v3'
const ZERO_KEY = b4a.alloc(32)
const HEX32 = /^[0-9a-f]{64}$/

function hex32 (value, name) {
  const out = (b4a.isBuffer(value) ? b4a.toString(value, 'hex') : String(value || '')).toLowerCase()
  if (!HEX32.test(out)) throw new Error(name + ' must be a 32-byte hex key')
  return out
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
    this.members = new Map()
    this.order = []
    this.pending = new Set()
    this.rotation = { index: 0, startedAt: 0 }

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
    this.members.set(id, { identity: id, name, current: null, previous: [] })
    this.order.push(id)
    this.order.sort()
    return true
  }

  removeMember (identity) {
    const id = hex32(identity, 'identity')
    this.pending.delete(id)
    if (!this.members.delete(id)) return false
    this.order = this.order.filter(m => m !== id)
    return true
  }

  addPending (identity) {
    const id = hex32(identity, 'identity')
    if (!this.members.has(id) && id !== this.self) this.pending.add(id)
  }

  /**
   * Accept `binding` as `identity`'s current core, after checking its
   * signature. A different current core moves the old one into `previous`.
   * Returns 'new' | 'same' | 'previous' (a core we already had as previous,
   * e.g. an out-of-date announcement) | 'invalid'.
   */
  setCore (identity, binding) {
    const id = hex32(identity, 'identity')
    const member = this.members.get(id)
    const b = normalizeBinding(binding)
    if (!member || !b || !verifyCoreBinding(b, id, this.ctx)) return 'invalid'
    if (member.current && member.current.key === b.key) return 'same'
    if (member.previous.some(p => p.key === b.key)) return 'previous'
    if (member.current) {
      member.previous.unshift(member.current)
      member.previous.length = Math.min(member.previous.length, MAX_PREVIOUS_CORES)
    }
    member.current = b
    return 'new'
  }

  /** Accept `binding` as one of `identity`'s previous cores (history only). */
  addPreviousCore (identity, binding) {
    const id = hex32(identity, 'identity')
    const member = this.members.get(id)
    const b = normalizeBinding(binding)
    if (!member || !b || !verifyCoreBinding(b, id, this.ctx)) return false
    if ((member.current && member.current.key === b.key) || member.previous.some(p => p.key === b.key)) return false
    if (member.previous.length >= MAX_PREVIOUS_CORES) return false
    member.previous.push(b)
    return true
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
      order: this.order.slice(),
      members: this.order.map(id => this.members.get(id)),
      pending: [...this.pending],
      rotation: { ...this.rotation }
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
    state.members.clear()
    state.order = []
    for (const m of json.members) {
      state.members.set(m.identity, {
        identity: m.identity,
        name: m.name || '',
        current: m.current ? normalizeBinding(m.current) : null,
        previous: (m.previous || []).map(normalizeBinding).filter(Boolean)
      })
      state.order.push(m.identity)
    }
    for (const p of json.pending || []) state.pending.add(p)
    state.rotation = { index: json.rotation?.index || 0, startedAt: json.rotation?.startedAt || 0 }
    return state
  }
}

module.exports = { ConversationState, MAX_PREVIOUS_CORES, hex32 }
