'use strict'

/**
 * Group squatting (W13 audit, zapp-web #116): a group invite names its own
 * conversation (after a re-key `conv` is taken as written; at epoch 0 anyone
 * who knows the group id can write it). For a group we know (open, deleted
 * or with an invite held), only that group's owner may invite us; anyone
 * else's invite is refused ('invite-refused') and acknowledged away.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { createHarness, until } = require('./helpers/v3-harness')
const { Deletion, DELETED_PREFIX, PENDING_PREFIX } = require('../lib/v3/deletion')
const { MemoryKV } = require('../lib/v3/memory-kv')

const randomHex = () => b4a.toString(crypto.randomBytes(32), 'hex')
const kdf = require('../lib/v3/kdf')
const entriesFor = (h, peer) => (h.server.entries.get(b4a.toString(kdf.mailboxRecipientTag(peer.identity.publicKey), 'hex')) || []).length

async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'real', members: members.map(m => m.hex) })
  for (const m of members) await m.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  const all = [owner, ...members]
  await until(() => all.every(p => all.every(q => p.messenger.conversation(conv).members.get(q.hex)?.current)), { what: 'every core known' })
  return conv
}

/** A group invite `from` writes under someone else's conversation id, naming itself the owner. */
function squat (from, to, { conv, epoch, groupId = randomHex() }) {
  const payload = { v: 3, t: 'group-invite', ts: Date.now(), groupId, name: 'real (official)', owner: from.hex, members: [{ identity: from.hex, name: '' }, { identity: to.hex, name: '' }] }
  if (epoch > 0) Object.assign(payload, { conv, epoch })
  return from.messenger._deposit(to.hex, payload)
}

function events (messenger, name) {
  const out = []
  messenger.on(name, (e) => out.push(e))
  return out
}

test('squatting: after a re-key, a left group\'s id is refused from anyone but its owner; the owner\'s invite still waits', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const m = await h.createPeer()
  const r = await h.createPeer()
  const conv = await formGroup(owner, [a, m, r])

  await a.messenger.deleteConversation(conv)
  assert.equal((await a.kv.get(DELETED_PREFIX + conv)).owner, owner.hex, 'the tombstone keeps the owner')
  await owner.messenger.removeFromGroup(conv, r.hex)
  assert.equal(owner.messenger.conversation(conv).epoch, 1)
  await a.messenger.drainMailbox() // the re-key: nothing held, nothing to refresh

  // m, a member, knows the id and files an epoch-1 invite under it.
  const refused = events(a.messenger, 'invite-refused')
  const pending = events(a.messenger, 'invite-pending')
  await squat(m, a, { conv, epoch: 1 })
  await a.messenger.drainMailbox()
  assert.deepEqual(refused, [{ conversationId: conv, kind: 'group', from: m.hex, reason: 'not-owner' }])
  assert.deepEqual(pending, [])
  assert.deepEqual(await a.messenger.pendingInvites(), [])
  assert.equal(a.messenger.conversation(conv), null)
  assert.equal(entriesFor(h, a), 0, 'acknowledged away')
  assert.ok(await a.kv.get(DELETED_PREFIX + conv), 'still deleted')

  // The owner's own invite back is held as before, and opens the real group.
  await owner.messenger.inviteToGroup(conv, a.hex)
  await a.messenger.drainMailbox()
  assert.deepEqual((await a.messenger.pendingInvites()).map(p => [p.conversationId, p.from, p.reason]), [[conv, owner.hex, 'deleted']])
  await a.messenger.acceptPending(conv)
  const state = a.messenger.conversation(conv)
  assert.equal(state.owner, owner.hex)
  assert.equal(state.epoch, 1)
  await until(async () => {
    await owner.messenger.drainMailbox()
    return owner.messenger.conversation(conv).isMember(a.hex)
  }, { what: 'the owner admits a', interval: 200 })
})

test('squatting: at epoch 0, someone who knows the group id can\'t claim it once it is known', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, m])
  const groupId = m.messenger.conversation(conv).groupId

  // Open: refused (it was ignored before, now it is reported too).
  const refused = events(a.messenger, 'invite-refused')
  await squat(m, a, { groupId, epoch: 0 })
  await a.messenger.drainMailbox()
  assert.equal(refused.length, 1)
  assert.equal(a.messenger.conversation(conv).owner, owner.hex)

  // Deleted: refused, not held as "deleted".
  await a.messenger.deleteConversation(conv)
  await squat(m, a, { groupId, epoch: 0 })
  await a.messenger.drainMailbox()
  assert.equal(refused.length, 2)
  assert.deepEqual(await a.messenger.pendingInvites(), [])
})

test('squatting: a held request is never replaced by someone else\'s invite under its id', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const m = await h.createPeer()
  const a = await h.createPeer({ acceptInvite: ({ invite }) => invite.t === 'group-invite' ? 'hold' : true })
  const b = await h.createPeer()
  const conv = await formGroup(owner, [m, b])
  await owner.messenger.removeFromGroup(conv, b.hex)
  await owner.messenger.inviteToGroup(conv, a.hex)
  await a.messenger.drainMailbox()
  assert.equal((await a.kv.get(PENDING_PREFIX + conv)).from, owner.hex)

  const refused = events(a.messenger, 'invite-refused')
  await squat(m, a, { conv, epoch: 1 })
  await a.messenger.drainMailbox()
  assert.equal(refused.length, 1)
  const held = await a.kv.get(PENDING_PREFIX + conv)
  assert.equal(held.from, owner.hex, 'the owner\'s invite is still the one held')
  assert.equal(held.payload.owner, owner.hex)

  await a.messenger.acceptPending(conv)
  assert.equal(a.messenger.conversation(conv).owner, owner.hex)
})

test('squatting: an unknown id is anyone\'s, so a new group from a stranger still waits as a request', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const s = await h.createPeer()
  const a = await h.createPeer({ acceptInvite: () => 'hold' })
  const conv = await s.messenger.createGroup({ name: 'new', members: [a.hex] })
  const refused = events(a.messenger, 'invite-refused')
  await a.messenger.drainMailbox()
  assert.deepEqual(refused, [])
  assert.deepEqual((await a.messenger.pendingInvites()).map(p => [p.conversationId, p.from, p.reason]), [[conv, s.hex, 'request']])
})

// ── Unit: Deletion.mayOwn and the tombstone's owner ─────────────────────────

function fakeMessenger () {
  return { kv: new MemoryKV(), states: new Map(), now: () => 1, emit () {} }
}

test('mayOwn: open, deleted, held and unknown groups', async () => {
  const m = fakeMessenger()
  const d = new Deletion(m, { purgeCore: async () => true, keys: { index: 'v3/index', state: 'v3/state/' } })
  const [owner, other] = [randomHex(), randomHex()]
  const id = (n) => 'g3_' + String(n).repeat(32)

  m.states.set(id(1), { kind: 'group', owner })
  assert.equal(await d.mayOwn(id(1), owner), true)
  assert.equal(await d.mayOwn(id(1), other), false)

  await m.kv.put('v3/state/' + id(2), { kind: 'group', owner })
  await d._tombstone(id(2))
  assert.deepEqual(await m.kv.get(DELETED_PREFIX + id(2)), { at: 1, owner })
  assert.equal(await d.mayOwn(id(2), owner), true)
  assert.equal(await d.mayOwn(id(2), other), false)

  await m.kv.put(PENDING_PREFIX + id(3), { kind: 'group', from: owner })
  assert.equal(await d.mayOwn(id(3), owner), true)
  assert.equal(await d.mayOwn(id(3), other), false)
  await d._tombstone(id(3)) // deleting a held request: its sender is the owner on record
  assert.equal((await m.kv.get(DELETED_PREFIX + id(3))).owner, owner)

  await m.kv.put(DELETED_PREFIX + id(4), { at: 1 }) // written before owners were recorded
  assert.equal(await d.mayOwn(id(4), owner), false)
  assert.equal(await d.mayOwn(id(4), other), false)

  assert.equal(await d.mayOwn(id(5), other), true)
})
