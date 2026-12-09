'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const kdf = require('../lib/v3/kdf')
const { ConversationState } = require('../lib/v3/conversation-state')
const records = require('../lib/v3/records')
const { validateInvite } = require('../lib/v3/invites')

const kp = (n) => crypto.keyPair(b4a.alloc(32, n))
const hex = (k) => b4a.toString(k.publicKey, 'hex')
const owner = kp(1)
const alice = kp(2)
const bob = kp(3)
const groupId = b4a.alloc(32, 9)
const coreKey = (n) => b4a.alloc(32, 100 + n)

function group () {
  const state = new ConversationState({
    id: kdf.groupConversationId(groupId),
    kind: 'group',
    secret: kdf.groupSecret(groupId),
    self: hex(owner),
    owner: hex(owner),
    groupId: b4a.toString(groupId, 'hex')
  })
  for (const k of [owner, alice, bob]) state.addMember(hex(k))
  return state
}

test('a core binding names its writer, whoever distributes it', () => {
  const state = group()
  const binding = records.signCoreBinding(alice, state.ctx, coreKey(1))
  assert.ok(records.verifyCoreBinding(binding, hex(alice), state.ctx))
  assert.ok(!records.verifyCoreBinding(binding, hex(bob), state.ctx))
  // Bound to the conversation.
  assert.ok(!records.verifyCoreBinding(binding, hex(alice), kdf.conversationContext(b4a.alloc(32, 1))))

  // The owner can't pass off its own core as Alice's.
  const forged = records.signCoreBinding(owner, state.ctx, coreKey(2))
  assert.equal(state.setCore(hex(alice), forged), 'invalid')
  assert.equal(state.setCore(hex(alice), binding), 'new')
  assert.equal(state.setCore(hex(alice), binding), 'same')
})

test('a new current core moves the old one to previous, and the roster hash follows', () => {
  const state = group()
  const before = state.rosterHash()
  assert.equal(state.setCore(hex(alice), records.signCoreBinding(alice, state.ctx, coreKey(1))), 'new')
  const mid = state.rosterHash()
  assert.ok(!b4a.equals(before, mid))
  assert.equal(state.setCore(hex(alice), records.signCoreBinding(alice, state.ctx, coreKey(2))), 'new')
  const member = state.members.get(hex(alice))
  assert.equal(member.current.key, b4a.toString(coreKey(2), 'hex'))
  assert.deepEqual(member.previous.map(p => p.key), [b4a.toString(coreKey(1), 'hex')])
  // An out-of-date announcement doesn't roll the chain back.
  assert.equal(state.setCore(hex(alice), records.signCoreBinding(alice, state.ctx, coreKey(1))), 'previous')
  assert.deepEqual(state.coreOwner(b4a.toString(coreKey(1), 'hex')), { identity: hex(alice), current: false })
  assert.ok(!b4a.equals(mid, state.rosterHash()))
})

test('group-state order is by identity, whatever the arrival order', () => {
  const a = group()
  const b = new ConversationState({ id: 'x', kind: 'group', secret: kdf.groupSecret(groupId), self: hex(bob), owner: hex(owner), groupId: b4a.toString(groupId, 'hex') })
  for (const k of [bob, alice, owner]) b.addMember(hex(k))
  assert.deepEqual(a.order, b.order)
  assert.ok(b4a.equals(a.rosterHash(), b.rosterHash()))
})

test('the owner may hear from pending invitees; members may not', () => {
  const state = group()
  const dave = hex(kp(4))
  assert.equal(state.mayConnect(dave), false)
  state.addPending(dave)
  assert.equal(state.mayConnect(dave), true)
  assert.equal(state.mayConnect(hex(owner)), false) // self
  state.removeMember(hex(bob))
  assert.equal(state.mayConnect(hex(bob)), false)
})

test('conversation state survives a JSON round trip', () => {
  const state = group()
  state.setCore(hex(alice), records.signCoreBinding(alice, state.ctx, coreKey(1)))
  state.addPending(hex(kp(5)))
  state.rotation = { index: 2, startedAt: 1234 }
  const back = ConversationState.fromJSON(JSON.parse(JSON.stringify(state.toJSON())))
  assert.deepEqual(back.toJSON(), state.toJSON())
  assert.ok(b4a.equals(back.rosterHash(), state.rosterHash()))

  const dm = new ConversationState({ id: 'dm_x', kind: 'dm', secret: kdf.dmSecret(alice, bob.publicKey), self: hex(alice), peer: hex(bob) })
  const dmBack = ConversationState.fromJSON(dm.toJSON())
  assert.equal(dmBack.peer, hex(bob))
  assert.deepEqual(dmBack.order, dm.order)
})

test('records are validated strictly', () => {
  const ok = { v: 3, t: 'msg', id: 'abc', ts: 1, body: { text: 'hi' } }
  assert.deepEqual(records.validateRecord(ok), ok)
  for (const bad of [
    null, [], { ...ok, v: 2 }, { ...ok, ts: -1 }, { ...ok, id: '' }, { ...ok, body: 'x' },
    { ...ok, t: 'unknown' }, { v: 3, t: 'next-core', ts: 1, core: { key: 'zz', sig: 'yy' } },
    { v: 3, t: 'group_member_added', ts: 1, member: 'nope' },
    { v: 3, t: 'group_member_added', ts: 1, member: hex(alice), name: 'x'.repeat(65) }
  ]) {
    assert.throws(() => records.validateRecord(bad))
  }
  const added = records.validateRecord({ v: 3, t: 'group_member_added', ts: 1, member: hex(alice).toUpperCase() })
  assert.equal(added.member, hex(alice))
  assert.equal(added.core, null)
  assert.throws(() => records.encodeRecord({ ...ok, body: { text: 'x'.repeat(70 * 1024) } }), /too large/)
})

test('invite payloads are validated', () => {
  const state = group()
  const core = records.signCoreBinding(alice, state.ctx, coreKey(1))
  assert.equal(validateInvite({ v: 3, t: 'dm-invite', ts: 1, core }).t, 'dm-invite')
  assert.throws(() => validateInvite({ v: 3, t: 'dm-invite', ts: 1 }), /binding/)
  const g = { v: 3, t: 'group-invite', ts: 1, groupId: b4a.toString(groupId, 'hex'), owner: hex(owner), members: [{ identity: hex(owner), core: null }] }
  assert.equal(validateInvite(g).owner, hex(owner))
  assert.throws(() => validateInvite({ ...g, owner: hex(alice) }), /owner/)
  assert.throws(() => validateInvite({ ...g, members: [g.members[0], g.members[0]] }), /duplicate/)
  assert.throws(() => validateInvite({ ...g, members: new Array(101).fill(0).map((_, i) => ({ identity: b4a.toString(b4a.alloc(32, i), 'hex') })) }), /member list/)
  assert.throws(() => validateInvite({ v: 3, t: 'group-join', ts: 1, conv: 'x'.repeat(65), core }), /conversation/)
})
