'use strict'

/**
 * Payloads carried inside sealed mailbox envelopes (mailbox.js).
 *
 *   { v: 3, t: 'dm-invite', name, core: binding, ts }
 *       First contact for a DM, sent both ways: A to B to start, B back to A
 *       once B has its core, so each can fetch the other's core while the
 *       other is offline (plan b2 point 5).
 *
 *   { v: 3, t: 'group-invite', groupId, name, owner, members: [{ identity, name, core }], ts }
 *       From the group owner only. Carries the secret groupId and every
 *       member's core binding known so far.
 *
 *       After a re-key (epoch > 0) it also carries `conv` (the group's local
 *       id, which stays the first groupId's) and `epoch`.
 *
 *       An invite approving a join request made through a group link also
 *       carries `link: { id, nonce, sig }`, the owner's proof (link-wire.js).
 *       The joiner opens it without asking the app to hold it, but only when
 *       it answers the joiner's own outstanding request (links.js).
 *
 *   { v: 3, t: 'group-join', conv, core: binding, epoch, ts }
 *       From an invitee back to the owner, with the invitee's new core. The
 *       owner then writes `group_member_added` with that core, so members who
 *       were offline learn it when they catch up (plan b2 point 5, N10).
 *       After a re-key, members send it too, with their core of the new epoch.
 *
 *   { v: 3, t: 'group-rekey', conv, epoch, groupId, name, owner,
 *     members: [{ identity, name, core }], past: [{ epoch, groupId }], ts }
 *       From the owner only, to each remaining member after a removal
 *       (rekey.js): the group's new secret and its members. `core` is set for
 *       those whose core of the new epoch the owner already has. `past` holds
 *       earlier epochs' groupIds the member was there for, so a member that
 *       slept through a re-key can still read that epoch's cores.
 *
 *   { v: 3, t: 'group-cancel', conv, epoch, ts }
 *       From the owner only, to an invitee whose invite it cancelled at
 *       `epoch` (cancelInvite). The invitee flags a held invite of that epoch
 *       or older as cancelled, or, if it already opened one, treats the group
 *       as one it was removed from.
 *
 * The sender's identity comes from the envelope's signature, never from the
 * payload, and every core binding is checked against its claimed writer by
 * ConversationState.setCore before use.
 */

const b4a = require('b4a')
const { normalizeBinding } = require('./records')
const { normalizeAdmit } = require('./link-wire')

const VERSION = 3
const TYPES = Object.freeze({ DM: 'dm-invite', GROUP: 'group-invite', JOIN: 'group-join', REKEY: 'group-rekey', CANCEL: 'group-cancel' })
const MAX_GROUP_MEMBERS = 100
const MAX_NAME_BYTES = 64
const HEX32 = /^[0-9a-f]{64}$/
const CONV_ID = /^g3_[0-9a-f]{32}$/
const MAX_PAST = 4

function name (value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string' || b4a.byteLength(value) > MAX_NAME_BYTES) throw new Error('invite: bad name')
  return value
}

function hex32 (value, what) {
  const out = typeof value === 'string' ? value.toLowerCase() : ''
  if (!HEX32.test(out)) throw new Error('invite: bad ' + what)
  return out
}

function epochOf (value, min = 0) {
  if (value === undefined || value === null) {
    if (min > 0) throw new Error('invite: bad epoch')
    return 0
  }
  if (!Number.isSafeInteger(value) || value < min || value > 0xffffffff) throw new Error('invite: bad epoch')
  return value
}

function convId (value, required) {
  if ((value === undefined || value === null) && !required) return null
  if (typeof value !== 'string' || !CONV_ID.test(value)) throw new Error('invite: bad conversation')
  return value
}

function memberList (list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_GROUP_MEMBERS) {
    throw new Error('invite: bad member list')
  }
  const seen = new Set()
  const members = list.map(m => {
    const identity = hex32(m && m.identity, 'member')
    if (seen.has(identity)) throw new Error('invite: duplicate member')
    seen.add(identity)
    return { identity, name: name(m.name), core: binding(m.core, false) }
  })
  return { members, seen }
}

function binding (value, required) {
  if (value == null && !required) return null
  const b = normalizeBinding(value)
  if (!b) throw new Error('invite: bad core binding')
  return b
}

/** Validate a payload from a sealed envelope. Returns a normalized copy, or throws. */
function validateInvite (payload) {
  if (!payload || payload.v !== VERSION) throw new Error('invite: unsupported version')
  if (!Number.isSafeInteger(payload.ts) || payload.ts < 0) throw new Error('invite: bad ts')
  switch (payload.t) {
    case TYPES.DM:
      return { v: VERSION, t: TYPES.DM, ts: payload.ts, name: name(payload.name), core: binding(payload.core, true) }
    case TYPES.GROUP: {
      const { members, seen } = memberList(payload.members)
      const owner = hex32(payload.owner, 'owner')
      if (!seen.has(owner)) throw new Error('invite: owner not a member')
      const epoch = epochOf(payload.epoch)
      const out = {
        v: VERSION,
        t: TYPES.GROUP,
        ts: payload.ts,
        groupId: hex32(payload.groupId, 'groupId'),
        name: name(payload.name),
        owner,
        members,
        conv: convId(payload.conv, epoch > 0),
        epoch
      }
      const link = normalizeAdmit(payload.link)
      if (link) out.link = link
      return out
    }
    case TYPES.REKEY: {
      const { members, seen } = memberList(payload.members)
      const owner = hex32(payload.owner, 'owner')
      if (!seen.has(owner)) throw new Error('invite: owner not a member')
      const epoch = epochOf(payload.epoch, 1)
      const past = Array.isArray(payload.past) ? payload.past : []
      if (past.length > MAX_PAST) throw new Error('invite: bad past epochs')
      return {
        v: VERSION,
        t: TYPES.REKEY,
        ts: payload.ts,
        conv: convId(payload.conv, true),
        epoch,
        groupId: hex32(payload.groupId, 'groupId'),
        name: name(payload.name),
        owner,
        members,
        past: past.map(p => ({ epoch: epochOf(p && p.epoch), groupId: hex32(p && p.groupId, 'groupId') }))
          .filter(p => p.epoch < epoch)
      }
    }
    case TYPES.CANCEL:
      return { v: VERSION, t: TYPES.CANCEL, ts: payload.ts, conv: convId(payload.conv, true), epoch: epochOf(payload.epoch) }
    case TYPES.JOIN:
      if (typeof payload.conv !== 'string' || payload.conv.length > 64) throw new Error('invite: bad conversation')
      return { v: VERSION, t: TYPES.JOIN, ts: payload.ts, conv: payload.conv, core: binding(payload.core, true), epoch: epochOf(payload.epoch) }
    default:
      throw new Error('invite: unknown type')
  }
}

module.exports = { TYPES, MAX_GROUP_MEMBERS, validateInvite }
