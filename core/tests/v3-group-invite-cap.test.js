'use strict'

/**
 * The group size cap (MAX_GROUP_MEMBERS, members and pending invites
 * together) and inviteToGroup. Re-sending an invite to someone already
 * pending (the app's Resend) adds nobody, so it must work at the cap; only a
 * new person past the cap is refused.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { GroupAdmin } = require('../lib/v3/group-admin')
const { ConversationState } = require('../lib/v3/conversation-state')
const { MAX_GROUP_MEMBERS, validateInvite } = require('../lib/v3/invites')
const kdf = require('../lib/v3/kdf')

const id = (n) => n.toString(16).padStart(64, '0')
const OWNER = id(1)
const GROUP_ID = 'ab'.repeat(32)

/** An owned group of `total` people: the owner, `members - 1` members and the rest pending. */
function groupOf ({ members, pending }) {
  const state = new ConversationState({
    id: kdf.groupConversationId(b4a.from(GROUP_ID, 'hex')),
    kind: 'group',
    secret: kdf.groupSecret(GROUP_ID),
    self: OWNER,
    owner: OWNER,
    groupId: GROUP_ID,
    name: 'cap'
  })
  state.addMember(OWNER)
  for (let i = 1; i < members; i++) state.addMember(id(1000 + i))
  for (let i = 0; i < pending; i++) state.addPending(id(5000 + i))
  return state
}

function adminFor (state) {
  const deposits = []
  const m = {
    self: OWNER,
    now: () => 1,
    _owned: () => state,
    _save: async () => {},
    _deposit: async (to, payload) => { deposits.push({ to, payload }); return true }
  }
  return { admin: new GroupAdmin(m), deposits }
}

for (const total of [MAX_GROUP_MEMBERS - 1, MAX_GROUP_MEMBERS]) {
  test(`invite cap: at ${total} people, re-sending a pending invite works and is a valid invite`, async () => {
    const state = groupOf({ members: 50, pending: total - 50 })
    const { admin, deposits } = adminFor(state)
    const invitee = id(5000)
    await admin.invite(state.id, invitee)
    assert.equal(deposits.length, 1)
    assert.equal(deposits[0].to, invitee)
    assert.equal(state.members.size + state.pending.size, total, 'nobody added')
    assert.doesNotThrow(() => validateInvite(deposits[0].payload))
  })
}

test('invite cap: a new person at 99 makes 100; at 100 they would make 101 and are refused', async () => {
  const state = groupOf({ members: 50, pending: MAX_GROUP_MEMBERS - 1 - 50 })
  const { admin, deposits } = adminFor(state)
  await admin.invite(state.id, id(9000))
  assert.equal(state.members.size + state.pending.size, MAX_GROUP_MEMBERS)
  await assert.rejects(admin.invite(state.id, id(9001)), /group full/)
  assert.equal(state.members.size + state.pending.size, MAX_GROUP_MEMBERS)
  assert.ok(!state.pending.has(id(9001)))
  assert.equal(deposits.length, 1, 'nothing sent to the refused one')
})

test('invite cap: a full group of members only (100) still refuses a new invite', async () => {
  const state = groupOf({ members: MAX_GROUP_MEMBERS, pending: 0 })
  const { admin } = adminFor(state)
  await assert.rejects(admin.invite(state.id, id(9000)), /group full/)
})

test('invite cap: the wire takes a member list of 100 and refuses 101', () => {
  const list = (n) => Array.from({ length: n }, (_, i) => ({ identity: i === 0 ? OWNER : id(1000 + i) }))
  const invite = (n) => ({ v: 3, t: 'group-invite', ts: 1, groupId: GROUP_ID, name: '', owner: OWNER, members: list(n) })
  assert.equal(validateInvite(invite(MAX_GROUP_MEMBERS - 1)).members.length, MAX_GROUP_MEMBERS - 1)
  assert.equal(validateInvite(invite(MAX_GROUP_MEMBERS)).members.length, MAX_GROUP_MEMBERS)
  assert.throws(() => validateInvite(invite(MAX_GROUP_MEMBERS + 1)), /bad member list/)
})

test('invite cap, end to end: Resend at 100 reaches the invitee, who joins; a 101st is refused', { timeout: 90000 }, async (t) => {
  const { createHarness, until } = require('./helpers/v3-harness')
  const crypto = require('hypercore-crypto')
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const x = await h.createPeer()
  const conv = await owner.messenger.createGroup({ name: 'big' })
  const others = Array.from({ length: MAX_GROUP_MEMBERS - 2 }, () => b4a.toString(crypto.keyPair().publicKey, 'hex'))
  for (const other of others) await owner.messenger.inviteToGroup(conv, other)
  await owner.messenger.inviteToGroup(conv, x.hex)
  const state = owner.messenger.conversation(conv)
  assert.equal(state.members.size + state.pending.size, MAX_GROUP_MEMBERS)

  // x lost the first invite (its mailbox was cleared); the owner re-sends it.
  h.server.entries.clear()
  await owner.messenger.inviteToGroup(conv, x.hex)
  assert.equal(state.members.size + state.pending.size, MAX_GROUP_MEMBERS)
  await assert.rejects(owner.messenger.inviteToGroup(conv, b4a.toString(crypto.keyPair().publicKey, 'hex')), /group full/)

  await x.messenger.drainMailbox()
  assert.ok(x.messenger.conversation(conv), 'x opened the re-sent invite')
  await until(async () => {
    await owner.messenger.drainMailbox()
    return state.isMember(x.hex)
  }, { what: 'the owner admits x', interval: 200 })
  assert.equal(state.members.size + state.pending.size, MAX_GROUP_MEMBERS)
})

// Members enforce the cap on receipt too (defence in depth): an owner on this
// SDK never goes past it, so only a broken or hostile owner's records or
// invite could, and past 99 recipients a hold can't list everyone.

test('member cap: a member at 100 ignores a member_added for a 101st; one already in still counts', async () => {
  const { Messenger } = require('../lib/v3/messenger')
  const { TYPES: RECORD } = require('../lib/v3/records')
  const SELF = id(2)
  const state = new ConversationState({ id: kdf.groupConversationId(b4a.from(GROUP_ID, 'hex')), kind: 'group', secret: kdf.groupSecret(GROUP_ID), self: SELF, owner: OWNER, groupId: GROUP_ID, name: 'cap' })
  state.addMember(OWNER)
  state.addMember(SELF)
  for (let i = 3; i <= MAX_GROUP_MEMBERS - 1; i++) state.addMember(id(1000 + i))
  state.coreEpoch = () => state.epoch // the owner's current core
  const warnings = []
  const learned = []
  const m = { self: SELF, emit: (name, err) => { if (name === 'warning') warnings.push(err) }, _coreLearned: async (s, who) => { learned.push(who) } }
  const added = (member) => Messenger.prototype._onControlRecord.call(m, state, OWNER, 'aa'.repeat(32), { v: 3, t: RECORD.MEMBER_ADDED, ts: 1, member, name: '', core: null })

  assert.equal(state.members.size, MAX_GROUP_MEMBERS - 1)
  await added(id(9000))
  assert.equal(state.members.size, MAX_GROUP_MEMBERS, 'the 100th is added')
  assert.deepEqual(learned, [id(9000)])
  await added(id(9001))
  assert.equal(state.members.size, MAX_GROUP_MEMBERS)
  assert.ok(!state.isMember(id(9001)), 'the 101st is not')
  assert.equal(learned.length, 1)
  assert.match(warnings[0].message, /group full/)
  // A record for a member already in (a re-key confirmation) still goes through.
  await added(id(9000))
  assert.ok(state.isMember(id(9000)))
  assert.equal(warnings.length, 1)
})

test('member cap: an invite that would make us the 101st is dropped; at 100 with us it is taken', async () => {
  const SELF = id(2)
  const created = []
  const m = {
    self: SELF,
    now: () => 1,
    states: new Map(),
    _activate: async (state) => { created.push(state) },
    _myBinding: () => null,
    _deposit: async () => true,
    emit: () => {}
  }
  const admin = new GroupAdmin(m)
  const invite = (others) => ({
    v: 3,
    t: 'group-invite',
    ts: 1,
    groupId: GROUP_ID,
    name: '',
    owner: OWNER,
    members: [{ identity: OWNER, name: '', core: null }, ...Array.from({ length: others - 1 }, (_, i) => ({ identity: id(1000 + i), name: '', core: null }))]
  })
  assert.equal(await admin.onInvite(OWNER, invite(MAX_GROUP_MEMBERS)), true)
  assert.equal(created.length, 0, 'dropped')
  assert.equal(await admin.onInvite(OWNER, invite(MAX_GROUP_MEMBERS - 1)), true)
  assert.equal(created.length, 1)
  assert.equal(created[0].members.size, MAX_GROUP_MEMBERS)
  // 100 listed, us among them: 100 with us.
  const withUs = invite(MAX_GROUP_MEMBERS)
  withUs.members[1].identity = SELF
  assert.equal(await admin.onInvite(OWNER, withUs), true)
  assert.equal(created.length, 2)
  assert.equal(created[1].members.size, MAX_GROUP_MEMBERS)
})

test('member cap, end to end: a hostile owner\'s member_added records stop at 100 on a member', { timeout: 90000 }, async (t) => {
  const { createHarness, until } = require('./helpers/v3-harness')
  const crypto = require('hypercore-crypto')
  const { TYPES: RECORD } = require('../lib/v3/records')
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const x = await h.createPeer()
  const conv = await owner.messenger.createGroup({ name: 'big' })
  await owner.messenger.inviteToGroup(conv, x.hex)
  await x.messenger.drainMailbox()
  const state = owner.messenger.conversation(conv)
  await until(async () => {
    await owner.messenger.drainMailbox()
    return state.isMember(x.hex)
  }, { what: 'the owner admits x', interval: 200 })

  // Past invite()'s check: records the SDK's own owner never writes.
  const extra = Array.from({ length: MAX_GROUP_MEMBERS }, () => b4a.toString(crypto.keyPair().publicKey, 'hex'))
  for (const member of extra) {
    await owner.messenger._appendTracked(state, { v: 3, t: RECORD.MEMBER_ADDED, ts: owner.messenger.now(), member, name: '', core: null })
  }
  await owner.messenger.renameGroup(conv, 'after')
  const mine = x.messenger.conversation(conv)
  await until(async () => mine.name === 'after', { what: 'x reads past the records', interval: 200 })
  assert.equal(mine.members.size, MAX_GROUP_MEMBERS, 'owner, x and the first 98')
  assert.deepEqual(extra.filter(e => mine.isMember(e)), extra.slice(0, MAX_GROUP_MEMBERS - 2))
})
