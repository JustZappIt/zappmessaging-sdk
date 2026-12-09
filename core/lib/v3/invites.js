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
 *   { v: 3, t: 'group-join', conv, core: binding, ts }
 *       From an invitee back to the owner, with the invitee's new core. The
 *       owner then writes `group_member_added` with that core, so members who
 *       were offline learn it when they catch up (plan b2 point 5, N10).
 *
 * The sender's identity comes from the envelope's signature, never from the
 * payload, and every core binding is checked against its claimed writer by
 * ConversationState.setCore before use.
 */

const b4a = require('b4a')
const { normalizeBinding } = require('./records')

const VERSION = 3
const TYPES = Object.freeze({ DM: 'dm-invite', GROUP: 'group-invite', JOIN: 'group-join' })
const MAX_GROUP_MEMBERS = 100
const MAX_NAME_BYTES = 64
const HEX32 = /^[0-9a-f]{64}$/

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
      if (!Array.isArray(payload.members) || payload.members.length === 0 || payload.members.length > MAX_GROUP_MEMBERS) {
        throw new Error('invite: bad member list')
      }
      const seen = new Set()
      const members = payload.members.map(m => {
        const identity = hex32(m && m.identity, 'member')
        if (seen.has(identity)) throw new Error('invite: duplicate member')
        seen.add(identity)
        return { identity, name: name(m.name), core: binding(m.core, false) }
      })
      const owner = hex32(payload.owner, 'owner')
      if (!seen.has(owner)) throw new Error('invite: owner not a member')
      return {
        v: VERSION,
        t: TYPES.GROUP,
        ts: payload.ts,
        groupId: hex32(payload.groupId, 'groupId'),
        name: name(payload.name),
        owner,
        members
      }
    }
    case TYPES.JOIN:
      if (typeof payload.conv !== 'string' || payload.conv.length > 64) throw new Error('invite: bad conversation')
      return { v: VERSION, t: TYPES.JOIN, ts: payload.ts, conv: payload.conv, core: binding(payload.core, true) }
    default:
      throw new Error('invite: unknown type')
  }
}

module.exports = { TYPES, MAX_GROUP_MEMBERS, validateInvite }
