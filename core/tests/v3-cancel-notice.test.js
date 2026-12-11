'use strict'

/**
 * A cancelled invite must not be accepted into a group that moved on
 * without the invitee (W13, plan n "SDK gap"). The owner's cancelInvite
 * sends the invitee a sealed `group-cancel`: a held invite of that epoch or
 * older is flagged (`cancelled: true`, 'invite-cancelled') and acceptPending
 * refuses it; a group already opened from the invite is closed as removed
 * ('removed' with reason 'invite-cancelled').
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, FAST } = require('./helpers/v3-harness')
const { PENDING_PREFIX } = require('../lib/v3/deletion')
const { GroupAdmin } = require('../lib/v3/group-admin')
const { ConversationState } = require('../lib/v3/conversation-state')
const { validateInvite } = require('../lib/v3/invites')
const kdf = require('../lib/v3/kdf')

const holdGroups = ({ invite }) => invite.t === 'group-invite' ? 'hold' : true

async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'g', members: members.map(m => m.hex) })
  for (const m of members) await m.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  return conv
}

function events (messenger, name) {
  const out = []
  messenger.on(name, (e) => out.push(e))
  return out
}

test('cancel notice: a held invite the owner cancelled is flagged and can\'t be accepted', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const x = await h.createPeer({ acceptInvite: holdGroups })
  const conv = await formGroup(owner, [a])
  await owner.messenger.inviteToGroup(conv, x.hex)
  await x.messenger.drainMailbox()
  assert.deepEqual((await x.messenger.pendingInvites()).map(p => [p.conversationId, p.cancelled]), [[conv, false]])

  const cancelled = events(x.messenger, 'invite-cancelled')
  await owner.messenger.cancelInvite(conv, x.hex)
  assert.deepEqual(owner.messenger.conversation(conv).cancelNotices, {}, 'told, so nothing left to send')
  await x.messenger.drainMailbox()
  assert.deepEqual(cancelled, [{ conversationId: conv, kind: 'group', from: owner.hex }])
  const list = await x.messenger.pendingInvites()
  assert.deepEqual(list.map(p => [p.conversationId, p.reason, p.cancelled]), [[conv, 'request', true]])

  await assert.rejects(x.messenger.acceptPending(conv), (err) => err.code === 'invite-cancelled' && /invite cancelled/.test(err.message))
  assert.equal(x.messenger.conversation(conv), null, 'nothing opened')
  assert.ok(await x.kv.get(PENDING_PREFIX + conv), 'still listed until declined')
  await x.messenger.declinePending(conv)
  assert.deepEqual(await x.messenger.pendingInvites(), [])
})

test('cancel notice: invite and cancel drained together; a re-invite afterwards is accepted and joins', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const x = await h.createPeer({ acceptInvite: holdGroups })
  const conv = await formGroup(owner, [a])
  await owner.messenger.inviteToGroup(conv, x.hex)
  await owner.messenger.cancelInvite(conv, x.hex)
  await x.messenger.drainMailbox()
  assert.deepEqual((await x.messenger.pendingInvites()).map(p => p.cancelled), [true])
  await assert.rejects(x.messenger.acceptPending(conv), /invite cancelled/)

  // Invited again at the new epoch: the new invite replaces the cancelled one.
  await owner.messenger.inviteToGroup(conv, x.hex)
  await x.messenger.drainMailbox()
  assert.deepEqual((await x.messenger.pendingInvites()).map(p => p.cancelled), [false])
  await x.messenger.acceptPending(conv)
  assert.equal(x.messenger.conversation(conv).epoch, 1)
  await until(async () => {
    await owner.messenger.drainMailbox()
    return owner.messenger.conversation(conv).isMember(x.hex)
  }, { what: 'the owner admits x', interval: 200 })
})

test('cancel notice: a group opened before the cancel arrived closes as removed, with the reason', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  // Offline like the web's unopened chats (activeOnly): connected to the
  // owner, x would read the owner's removal record first ('removed' with no
  // reason), which is the same closed state.
  const x = await h.createPeer({ options: { ...FAST, sessions: { activeOnly: true } } })
  const conv = await formGroup(owner, [a])
  await owner.messenger.inviteToGroup(conv, x.hex)
  await x.messenger.drainMailbox()
  assert.ok(x.messenger.conversation(conv), 'x opened it')
  assert.equal(x.messenger.session(conv), null, 'offline')
  // The owner cancels before x's join reaches it.
  const ownerEntries = h.server.entries.get(b4a.toString(kdf.mailboxRecipientTag(owner.identity.publicKey), 'hex'))
  if (ownerEntries) ownerEntries.length = 0
  await owner.messenger.cancelInvite(conv, x.hex)

  const removed = events(x.messenger, 'removed')
  await x.messenger.drainMailbox()
  assert.deepEqual(removed, [{ conversationId: conv, reason: 'invite-cancelled' }])
  assert.ok(x.messenger.conversation(conv).removed)
  await assert.rejects(x.messenger.send(conv, { text: 'hello?' }), /removed/)
})

test('cancel notice: only the owner\'s counts, and never against a newer invite', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const m = await h.createPeer()
  const x = await h.createPeer({ acceptInvite: holdGroups })
  const y = await h.createPeer()
  const conv = await formGroup(owner, [m, y])
  await owner.messenger.removeFromGroup(conv, y.hex) // epoch 1
  await owner.messenger.inviteToGroup(conv, x.hex)
  await x.messenger.drainMailbox()

  const cancelled = events(x.messenger, 'invite-cancelled')
  await m.messenger._deposit(x.hex, { v: 3, t: 'group-cancel', ts: Date.now(), conv, epoch: 1 }) // a member
  await owner.messenger._deposit(x.hex, { v: 3, t: 'group-cancel', ts: Date.now(), conv, epoch: 0 }) // an older epoch
  await x.messenger.drainMailbox()
  assert.deepEqual(cancelled, [])
  assert.deepEqual((await x.messenger.pendingInvites()).map(p => p.cancelled), [false])

  // An open group ignores them too: the owner's for an older epoch, and
  // anyone else's even for the current one.
  const removed = events(m.messenger, 'removed')
  await owner.messenger._deposit(m.hex, { v: 3, t: 'group-cancel', ts: Date.now(), conv, epoch: 0 })
  await x.messenger._deposit(m.hex, { v: 3, t: 'group-cancel', ts: Date.now(), conv, epoch: 1 })
  await m.messenger.drainMailbox()
  assert.equal(m.messenger.conversation(conv).epoch, 1)
  assert.deepEqual(removed, [])
  assert.ok(!m.messenger.conversation(conv).removed)

  await x.messenger.acceptPending(conv)
  assert.equal(x.messenger.conversation(conv).epoch, 1)
})

test('cancel notice: a deposit that fails is kept, saved, and retried until the mailbox takes it', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const x = await h.createPeer({ acceptInvite: holdGroups })
  const conv = await formGroup(owner, [a])
  await owner.messenger.inviteToGroup(conv, x.hex)
  await x.messenger.drainMailbox()

  const tag = b4a.toString(kdf.mailboxRecipientTag(x.identity.publicKey), 'hex')
  const deposit = owner.messenger.mailbox.deposit.bind(owner.messenger.mailbox)
  let down = true
  owner.messenger.mailbox.deposit = (to, payload) => {
    if (down && payload.t === 'group-cancel') return Promise.reject(new Error('mailbox down'))
    return deposit(to, payload)
  }
  owner.messenger.on('warning', () => {})
  await owner.messenger.cancelInvite(conv, x.hex)
  const state = owner.messenger.conversation(conv)
  assert.deepEqual(Object.keys(state.cancelNotices), [x.hex])
  assert.equal(state.cancelNotices[x.hex].epoch, 0)
  assert.equal(state.cancelNotices[x.hex].sent, 1)
  assert.deepEqual(ConversationState.fromJSON(JSON.parse(JSON.stringify(state.toJSON()))).cancelNotices, state.cancelNotices, 'saved')
  assert.equal((h.server.entries.get(tag) || []).length, 0)

  down = false
  await until(async () => {
    await owner.messenger.drainMailbox() // resumes admin work: notices due are sent
    return Object.keys(state.cancelNotices).length === 0
  }, { what: 'the notice went out', interval: 300 })
  await x.messenger.drainMailbox()
  assert.deepEqual((await x.messenger.pendingInvites()).map(p => p.cancelled), [true])
})

// ── Unit ────────────────────────────────────────────────────────────────────

test('group-cancel on the wire: conv required, epoch optional', () => {
  const conv = 'g3_' + 'a'.repeat(32)
  assert.deepEqual(validateInvite({ v: 3, t: 'group-cancel', ts: 1, conv, epoch: 2 }), { v: 3, t: 'group-cancel', ts: 1, conv, epoch: 2 })
  assert.equal(validateInvite({ v: 3, t: 'group-cancel', ts: 1, conv }).epoch, 0)
  assert.throws(() => validateInvite({ v: 3, t: 'group-cancel', ts: 1 }), /bad conversation/)
  assert.throws(() => validateInvite({ v: 3, t: 'group-cancel', ts: 1, conv: 'dm_' + 'a'.repeat(32) }), /bad conversation/)
  assert.throws(() => validateInvite({ v: 3, t: 'group-cancel', ts: 1, conv, epoch: -1 }), /bad epoch/)
})

test('GroupAdmin: a cancel notice is retried with backoff, then dropped after maxResends', async () => {
  const self = '01'.repeat(32)
  const member = '02'.repeat(32)
  const groupId = 'ab'.repeat(32)
  const state = new ConversationState({ id: kdf.groupConversationId(b4a.from(groupId, 'hex')), kind: 'group', secret: kdf.groupSecret(groupId), self, owner: self, groupId })
  state.addMember(self)
  state.cancelNotices[member] = { epoch: 3, due: 0, delay: 0, sent: 0 }
  let now = 1000
  const sent = []
  const m = { self, now: () => now, emit () {}, _save: async () => {}, _deposit: async (to, payload) => { sent.push({ to, payload }); return false } }
  const admin = new GroupAdmin(m, { resendMinMs: 10, resendMaxMs: 40, maxResends: 3 })
  await admin.distribute(state)
  assert.deepEqual(sent.map(s => [s.to, s.payload.t, s.payload.conv, s.payload.epoch]), [[member, 'group-cancel', state.id, 3]])
  assert.equal(state.cancelNotices[member].due, 1010)
  await admin.distribute(state) // not due yet
  assert.equal(sent.length, 1)
  now = 1010
  await admin.distribute(state)
  assert.equal(state.cancelNotices[member].due, 1030)
  now = 1030
  await admin.distribute(state)
  assert.equal(sent.length, 3)
  assert.deepEqual(state.cancelNotices, {}, 'given up after maxResends')
})
