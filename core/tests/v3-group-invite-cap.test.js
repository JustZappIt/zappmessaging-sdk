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
