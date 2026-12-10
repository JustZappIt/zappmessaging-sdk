'use strict'

/**
 * Requests (SR M3, plan W12): `acceptInvite` may answer 'hold'. A held
 * invite is kept sealed in the KV with the invites to deleted conversations
 * (deletion.js): no conversation, core, writer or session, no reply to the
 * sender, and the mailbox entry acknowledged. acceptPending opens it without
 * asking again and only then replies; declinePending drops it. Requests are
 * bounded so a stranger flood can't fill storage.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const { PENDING_PREFIX, MAX_REQUESTS, MAX_REQUEST_BYTES } = require('../lib/v3/deletion')
const kdf = require('../lib/v3/kdf')
const { storedDiscoveryKey } = require('../lib/v3/core-purge')

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const mailboxEmpty = (h) => [...h.server.entries.values()].every(l => l.length === 0)
const entriesFor = (h, peer) => (h.server.entries.get(b4a.toString(kdf.mailboxRecipientTag(peer.identity.publicKey), 'hex')) || []).length

function restart (h, peer, opts = {}) {
  return peer.stop().then(() => h.createPeer({ dir: peer.dir, identity: peer.identity, kv: peer.kv, ...opts }))
}

test('requests: a held DM opens nothing and replies nothing until accepted', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const asked = []
  const acceptInvite = ({ sender }) => { asked.push(sender); return 'hold' }
  const a = await h.createPeer({ acceptInvite })
  const b = await h.createPeer()
  const pending = []
  a.messenger.on('invite-pending', (e) => pending.push(e))
  const opened = []
  a.messenger.on('conversation', (e) => opened.push(e))

  const conv = await b.messenger.startDirect(a.hex, { name: 'bob' })
  const before = h.server.deposits.length
  await a.messenger.drainMailbox()
  assert.deepEqual(asked, [b.hex])
  assert.deepEqual(pending, [{ conversationId: conv, kind: 'dm', from: b.hex, name: 'bob', reason: 'request' }])
  assert.deepEqual(opened, [])
  assert.equal(a.messenger.conversation(conv), null)
  assert.equal(a.messenger.session(conv), null)
  assert.equal(await storedDiscoveryKey(a.store, 'zapp-v3/' + conv + '/0'), null, 'no writer core')
  assert.ok(mailboxEmpty(h), 'the mailbox entry was acked')
  assert.equal(h.server.deposits.length, before, 'no reply to the sender')
  assert.ok(await a.kv.get(PENDING_PREFIX + conv))

  // Still a request after a restart.
  const a2 = await restart(h, a, { acceptInvite })
  assert.equal(a2.messenger.conversation(conv), null)
  const list = await a2.messenger.pendingInvites()
  assert.equal(list.length, 1)
  assert.equal(list[0].reason, 'request')
  assert.equal(list[0].from, b.hex)
  assert.equal(list[0].kind, 'dm')
  assert.equal(typeof list[0].at, 'number')
  assert.equal(list[0].payload, undefined, 'the list carries no payload')

  // Accepted: the hook isn't asked again; it opens with the sender's core and replies now.
  await a2.messenger.acceptPending(conv)
  assert.deepEqual(asked, [b.hex])
  const state = a2.messenger.conversation(conv)
  assert.ok(state)
  assert.equal(state.members.get(b.hex).current.key, b.messenger.conversation(conv).members.get(b.hex).current.key)
  assert.deepEqual(await a2.messenger.pendingInvites(), [])
  assert.equal(h.server.deposits.length, before + 1, 'the reply, only now')

  await b.messenger.drainMailbox()
  const aIn = inbox(a2.messenger)
  await b.messenger.send(conv, { text: 'hello' })
  await until(() => aIn.some(m => m.body.text === 'hello'), { what: 'message in the accepted DM' })
})

test('requests: starting the DM yourself opens a held request with its core', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const a = await h.createPeer({ acceptInvite: () => 'hold' })
  const b = await h.createPeer()
  const conv = await b.messenger.startDirect(a.hex)
  await a.messenger.drainMailbox()
  assert.equal((await a.messenger.pendingInvites()).length, 1)
  assert.equal(await a.messenger.startDirect(b.hex), conv)
  assert.equal(a.messenger.conversation(conv).members.get(b.hex).current.key, b.messenger.conversation(conv).members.get(b.hex).current.key)
  assert.deepEqual(await a.messenger.pendingInvites(), [])
})

test('requests: a held group invite can be declined; \'hold\' never holds a re-key or join of an open group', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer({ acceptInvite: () => 'hold' })
  const a = await h.createPeer({ acceptInvite: () => 'hold' })
  const b = await h.createPeer()
  const m = await h.createPeer()

  // A group invite from a stranger: held, then declined.
  const declined = await owner.messenger.createGroup({ name: 'spam', members: [] })
  await owner.messenger.inviteToGroup(declined, a.hex)
  await a.messenger.drainMailbox()
  assert.deepEqual((await a.messenger.pendingInvites()).map(p => [p.conversationId, p.kind, p.reason, p.from]), [[declined, 'group', 'request', owner.hex]])
  assert.equal(a.messenger.conversation(declined), null)
  await a.messenger.declinePending(declined)
  assert.deepEqual(await a.messenger.pendingInvites(), [])
  assert.equal(await a.kv.get(PENDING_PREFIX + declined), null)

  // Another: accepted. Its join reaches the owner although the owner's hook says 'hold'.
  const conv = await owner.messenger.createGroup({ name: 'real', members: [a.hex, b.hex, m.hex] })
  for (const p of [a, b, m]) await p.messenger.drainMailbox()
  await a.messenger.acceptPending(conv)
  await owner.messenger.drainMailbox()
  assert.ok([a, b, m].every(p => owner.messenger.conversation(conv).isMember(p.hex)), 'joins were not held')

  // A re-key to the open group isn't held either.
  await owner.messenger.removeFromGroup(conv, m.hex)
  await until(async () => {
    await a.messenger.drainMailbox()
    return a.messenger.conversation(conv).epoch === 1
  }, { what: 'a re-keyed', interval: 200 })
  assert.deepEqual(await a.messenger.pendingInvites(), [])
})

test('requests are bounded: past the count or the bytes a new one is dropped and acked; replacing one is not', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const a = await h.createPeer({ acceptInvite: () => 'hold' })
  const b = await h.createPeer()
  const dropped = []
  a.messenger.on('request-dropped', (e) => dropped.push(e))
  const fake = (i) => 'dm_' + i.toString(16).padStart(32, '0')
  for (let i = 0; i < MAX_REQUESTS; i++) {
    assert.equal(await a.messenger.deletion.hold(fake(i), { sender: 'ff'.repeat(32), payload: { n: i }, kind: 'dm', reason: 'request' }), true)
  }
  // A real stranger's DM: dropped, its mailbox entry still acked.
  const conv = await b.messenger.startDirect(a.hex)
  await a.messenger.drainMailbox()
  assert.deepEqual(dropped.map(d => d.conversationId), [conv])
  assert.ok(mailboxEmpty(h))
  assert.equal(await a.kv.get(PENDING_PREFIX + conv), null)
  assert.equal((await a.messenger.pendingInvites()).length, MAX_REQUESTS)
  // The same conversation again replaces its own entry.
  assert.equal(await a.messenger.deletion.hold(fake(0), { sender: 'ff'.repeat(32), payload: { n: 'again' }, kind: 'dm', reason: 'request' }), true)
  // Invites to deleted conversations don't count against requests.
  assert.equal(await a.messenger.deletion.hold(fake(1000), { sender: 'ff'.repeat(32), payload: {}, kind: 'dm', reason: 'deleted' }), true)

  // Bytes: two requests that together pass the budget.
  for (let i = 0; i < MAX_REQUESTS; i++) await a.messenger.declinePending(fake(i))
  const big = { pad: 'x'.repeat(Math.ceil(MAX_REQUEST_BYTES * 0.6)) }
  assert.equal(await a.messenger.deletion.hold(fake(1), { sender: 'ff'.repeat(32), payload: big, kind: 'dm', reason: 'request' }), true)
  assert.equal(await a.messenger.deletion.hold(fake(2), { sender: 'ff'.repeat(32), payload: big, kind: 'dm', reason: 'request' }), false)
  await a.messenger.declinePending(fake(1))
  assert.equal(await a.messenger.deletion.hold(fake(2), { sender: 'ff'.repeat(32), payload: big, kind: 'dm', reason: 'request' }), true)
})

test('requests: false still drops, true still opens (the hook\'s old answers are unchanged)', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const a = await h.createPeer({ acceptInvite: ({ sender }) => sender === c.hex })
  const b = await h.createPeer()
  const c = await h.createPeer()
  const fromB = await b.messenger.startDirect(a.hex)
  const fromC = await c.messenger.startDirect(a.hex)
  await a.messenger.drainMailbox()
  await sleep(100)
  assert.equal(a.messenger.conversation(fromB), null)
  assert.ok(a.messenger.conversation(fromC))
  assert.deepEqual(await a.messenger.pendingInvites(), [])
  assert.equal(entriesFor(h, a), 0)
  assert.equal(fromB, kdf.directConversationId(a.hex, b.hex))
})

test('requests: a group invite held across a re-key joins the new epoch when accepted', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer({ acceptInvite: ({ invite }) => invite.t === 'group-invite' ? 'hold' : true })
  const b = await h.createPeer()
  const m = await h.createPeer()
  const conv = await owner.messenger.createGroup({ name: 'g', members: [a.hex, b.hex, m.hex] })
  for (const p of [a, b, m]) await p.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  assert.equal((await a.messenger.pendingInvites()).length, 1)

  // The owner removes m while a's invite still waits: the re-key reaches the held invite.
  await owner.messenger.removeFromGroup(conv, m.hex)
  await a.messenger.drainMailbox()
  assert.equal(a.messenger.conversation(conv), null, 'still only a request')
  assert.equal((await a.kv.get(PENDING_PREFIX + conv)).payload.epoch, 1)

  await a.messenger.acceptPending(conv)
  assert.equal(a.messenger.conversation(conv).epoch, 1)
  await owner.messenger.drainMailbox()
  assert.ok(owner.messenger.conversation(conv).isMember(a.hex), 'the owner admits the join')
  await b.messenger.drainMailbox()
  const bIn = inbox(b.messenger)
  const mIn = inbox(m.messenger)
  const sent = await a.messenger.send(conv, { text: 'joined late' })
  assert.equal(a.messenger.conversation(conv).coreEpoch(sent.coreKey), 1)
  await until(() => bIn.some(x => x.body.text === 'joined late'), { what: 'b reads it' })
  assert.ok(!mIn.some(x => x.body.text === 'joined late'))
})
