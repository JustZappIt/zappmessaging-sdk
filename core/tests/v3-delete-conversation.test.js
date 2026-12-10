'use strict'

/**
 * Deleting a conversation (deletion.js) on a local testnet, with Corestores
 * on RocksDB: a deleted DM or group stays gone across a restart (state,
 * cursors, delivery, push books, cores); a new invite to it waits as pending;
 * sends in flight are cancelled cleanly; a delete interrupted by a restart
 * finishes at the next start; and a group we were removed from, once its
 * cores are purged, is not re-created empty (W8 review, finding 6).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const hold = require('../lib/v3/hold')
const { purgeStoredCore, storedDiscoveryKey } = require('../lib/v3/core-purge')
const { DELETED_PREFIX, DELETING_KEY } = require('../lib/v3/deletion')
const { PingScheduler } = require('../lib/v3/ping-scheduler')
const { MemoryKV } = require('../lib/v3/memory-kv')

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/** The cores of `keys` (hex) that `store` still holds. */
async function stored (store, keys) {
  const out = []
  for (const key of keys) {
    const s = await store.storage.resumeCore(hcrypto.discoveryKey(b4a.from(key, 'hex')))
    if (s === null) continue
    out.push(key)
    await s.close()
  }
  return out
}

/** Our writer cores of `conv` still stored under their names (rotations 0..max). */
async function storedWriters (store, conv, max = 3) {
  const out = []
  for (let i = 0; i <= max; i++) if (await storedDiscoveryKey(store, 'zapp-v3/' + conv + '/' + i)) out.push(i)
  return out
}

/** KV keys whose key or value mentions any of `needles` (MemoryKV). */
function mentions (kv, needles) {
  return [...kv._map].filter(([k, v]) => needles.some(n => k.includes(n) || v.includes(n))).map(([k]) => k).sort()
}

async function dmPair (h, opts = {}) {
  const a = await h.createPeer(opts.a)
  const b = await h.createPeer(opts.b)
  const conv = await a.messenger.startDirect(b.hex)
  await b.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  return { a, b, conv }
}

async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'test', members: members.map(m => m.hex) })
  for (const m of members) await m.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  return conv
}

function restart (h, peer, opts = {}) {
  return peer.stop().then(() => h.createPeer({ dir: peer.dir, identity: peer.identity, kv: peer.kv, ...opts }))
}

test('delete: a DM is gone for good, across a restart, and the contact\'s traffic does not bring it back', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await until(() => a.messenger.session(conv)?.peers.has(b.hex), { what: 'DM connection' })
  const aIn = inbox(a.messenger)
  await b.messenger.send(conv, { text: 'hi' })
  await a.messenger.send(conv, { text: 'yo' })
  await until(() => aIn.length === 1, { what: 'message' })

  const keys = a.messenger.conversation(conv).allCores().map(c => c.key)
  assert.equal(keys.length, 2)
  assert.deepEqual((await stored(a.store, keys)).sort(), keys.slice().sort())
  const deleted = []
  a.messenger.on('deleted', (e) => deleted.push(e.conversationId))

  await a.messenger.deleteConversation(conv)
  assert.deepEqual(deleted, [conv])
  assert.equal(a.messenger.conversation(conv), null)
  assert.equal(a.messenger.session(conv), null)
  assert.deepEqual(await stored(a.store, keys), [])
  assert.deepEqual(await storedWriters(a.store, conv), [])
  // Only the tombstone is left; it names the conversation in its key only.
  assert.deepEqual(mentions(a.kv, [conv, ...keys]), [DELETED_PREFIX + conv])
  assert.deepEqual(Object.keys(await a.kv.get(DELETED_PREFIX + conv)), ['at'])
  assert.deepEqual(await a.kv.get(DELETING_KEY), [])

  // Idempotent.
  await a.messenger.deleteConversation(conv)
  assert.deepEqual(deleted, [conv, conv])

  const a2 = await restart(h, a)
  assert.equal(a2.messenger.conversation(conv), null)
  assert.equal(a2.messenger.states.size, 0)
  assert.deepEqual(await stored(a2.store, keys), [])
  assert.deepEqual(await storedWriters(a2.store, conv), [])
  assert.deepEqual(mentions(a2.kv, [conv, ...keys]), [DELETED_PREFIX + conv])

  // The contact keeps its side and writes on; nothing reaches the deleted DM.
  const a2In = inbox(a2.messenger)
  await b.messenger.send(conv, { text: 'still there?' })
  await a2.messenger.drainMailbox()
  await sleep(1500)
  assert.equal(a2.messenger.conversation(conv), null)
  assert.deepEqual(a2In, [])
  assert.deepEqual(await stored(a2.store, keys), [])
})

test('delete: cores the state no longer lists (rotated past the previous cap) are purged too', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await until(() => a.messenger.session(conv)?.peers.has(b.hex), { what: 'DM connection' })
  const aIn = inbox(a.messenger)
  await b.messenger.send(conv, { text: 'oldest' })
  await until(() => aIn.length === 1, { what: 'first message' })
  const oldest = aIn[0].coreKey

  // b rotates past MAX_PREVIOUS_CORES: a's state drops its oldest core.
  for (let i = 0; i < 5; i++) {
    await b.messenger.rotateCore(conv)
    const current = b.messenger.conversation(conv).members.get(b.hex).current.key
    await until(() => a.messenger.conversation(conv).members.get(b.hex).current?.key === current, { what: 'rotation ' + (i + 1) })
  }
  assert.ok(!a.messenger.conversation(conv).allCores().some(c => c.key === oldest), 'dropped from the state')
  assert.deepEqual(await stored(a.store, [oldest]), [oldest], 'still stored, with the message on it')

  // After a restart nothing tracks it any more; the delete must still find it.
  const a2 = await restart(h, a)
  await a2.messenger.deleteConversation(conv)
  assert.deepEqual(await stored(a2.store, [oldest]), [])
  assert.deepEqual(mentions(a2.kv, [conv, oldest]), [DELETED_PREFIX + conv])
})

test('delete: a crash between its first two writes leaves it either done at the next start or not begun', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  for (const failing of [DELETED_PREFIX, DELETING_KEY]) {
    const inner = new MemoryKV()
    let crash = true
    const kv = {
      get: (k) => inner.get(k),
      del: (k) => inner.del(k),
      put: async (k, v) => {
        if (crash && k.startsWith(failing)) throw new Error('crash')
        return inner.put(k, v)
      }
    }
    const a = await h.createPeer({ kv })
    const b = await h.createPeer()
    const conv = await a.messenger.startDirect(b.hex)
    await assert.rejects(a.messenger.deleteConversation(conv), /crash/)
    crash = false
    const a2 = await restart(h, a)
    const tombstone = !!(await inner.get(DELETED_PREFIX + conv))
    const there = !!a2.messenger.conversation(conv)
    assert.equal(there, !tombstone, failing + ': conversation ' + (there ? 'back' : 'gone') + ', tombstone ' + tombstone)
    assert.deepEqual(await inner.get(DELETING_KEY) || [], [])
  }
})

test('delete: a core still opening when the delete begins is closed, not tracked, and purged', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await b.messenger.send(conv, { text: 'x' })
  const state = a.messenger.conversation(conv)
  const key = state.members.get(b.hex).current.key
  await a.messenger.sync.closeCores([key]) // untracked, as after a restart

  // Each opens its core synchronously, then awaits ready(); the delete marks
  // the state in between (deletion.js _erase), and may already have closed
  // and listed what was tracked.
  const opening = [
    a.messenger.sync.openRemote(state, b.hex, key),
    a.messenger.sync.openWriter(state, 0, 0),
    a.messenger.sync.ensureWriter(state).then(() => 'opened', (err) => err.message)
  ]
  state.deleted = true
  assert.deepEqual(await Promise.all(opening), [null, null, 'v3: conversation deleted'])
  assert.equal(a.messenger.sync.entry(key), null, 'not tracked')
  const dk = hcrypto.discoveryKey(b4a.from(key, 'hex'))
  assert.ok(!a.store.cores.resume(b4a.toString(dk, 'hex'))?.hasSession(), 'no session left open')
  await a.messenger.deleteConversation(conv)
  assert.deepEqual(await stored(a.store, [key]), [])
  assert.deepEqual(await storedWriters(a.store, conv), [])
})

test('delete: a new invite from the same contact is held as pending until the user accepts it', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await a.messenger.deleteConversation(conv)

  // The contact starts the DM again (its side still exists): a new first contact.
  const pending = []
  a.messenger.on('invite-pending', (e) => pending.push(e))
  const opened = []
  a.messenger.on('conversation', (e) => opened.push(e))
  await b.messenger.startDirect(a.hex, { name: 'bob' })
  await a.messenger.drainMailbox()
  assert.deepEqual(pending, [{ conversationId: conv, kind: 'dm', from: b.hex, name: 'bob', reason: 'deleted' }])
  assert.deepEqual(opened, [])
  assert.equal(a.messenger.conversation(conv), null)
  assert.equal(h.server.entries.size === 0 || [...h.server.entries.values()].every(l => l.length === 0), true, 'the mailbox entry was acked')
  const before = h.server.deposits.length

  // Still pending after a restart; no reply went to the contact.
  const a2 = await restart(h, a)
  assert.equal(a2.messenger.conversation(conv), null)
  const list = await a2.messenger.pendingInvites()
  assert.equal(list.length, 1)
  assert.equal(list[0].conversationId, conv)
  assert.equal(list[0].from, b.hex)
  assert.equal(h.server.deposits.length, before)

  // Accepted: it opens as a new conversation, with the contact's core, and replies.
  await a2.messenger.acceptPending(conv)
  const state = a2.messenger.conversation(conv)
  assert.ok(state)
  assert.equal(state.members.get(b.hex).current.key, b.messenger.conversation(conv).members.get(b.hex).current.key)
  assert.deepEqual(await a2.messenger.pendingInvites(), [])
  assert.equal(await a2.kv.get(DELETED_PREFIX + conv), null)
  assert.equal(h.server.deposits.length, before + 1, 'the reply to the contact')

  const a2In = inbox(a2.messenger)
  await until(() => a2.messenger.session(conv)?.peers.has(b.hex), { what: 'connected again' })
  await b.messenger.send(conv, { text: 'welcome back' })
  await until(() => a2In.some(m => m.body.text === 'welcome back'), { what: 'message in the new DM' })
})

test('delete: starting a deleted DM again opens it as new, with the core of a held invite', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await a.messenger.deleteConversation(conv)
  await b.messenger.startDirect(a.hex)
  await a.messenger.drainMailbox()
  assert.equal((await a.messenger.pendingInvites()).length, 1)

  assert.equal(await a.messenger.startDirect(b.hex), conv)
  const state = a.messenger.conversation(conv)
  assert.equal(state.members.get(b.hex).current.key, b.messenger.conversation(conv).members.get(b.hex).current.key)
  assert.deepEqual(await a.messenger.pendingInvites(), [])
  assert.equal(await a.kv.get(DELETED_PREFIX + conv), null)
})

test('delete: a group, by a member and by the owner; a re-invite waits and can be declined', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const conv = await formGroup(owner, [a, b])
  const ids = [owner, a, b].map(p => p.hex)
  await until(() => [owner, a, b].every(p => ids.every(id => p.messenger.conversation(conv).members.get(id)?.current)), { what: 'every core known' })
  const ownerIn = inbox(owner.messenger)
  await a.messenger.send(conv, { text: 'from a' })
  await until(() => ownerIn.length === 1, { what: 'group message' })

  const keys = a.messenger.conversation(conv).allCores().map(c => c.key)
  assert.equal(keys.length, 3)
  await a.messenger.deleteConversation(conv)
  assert.deepEqual(await stored(a.store, keys), [])
  assert.deepEqual(mentions(a.kv, [conv, ...keys]), [DELETED_PREFIX + conv])
  // Local only: the others keep the group.
  assert.ok(owner.messenger.conversation(conv).isMember(a.hex))

  const a2 = await restart(h, a)
  assert.equal(a2.messenger.conversation(conv), null)
  assert.deepEqual(await stored(a2.store, keys), [])
  assert.deepEqual(await storedWriters(a2.store, conv), [])

  // The group carries on; a's copy stays gone.
  const a2In = inbox(a2.messenger)
  await owner.messenger.send(conv, { text: 'after a left' })
  await sleep(1500)
  assert.deepEqual(a2In, [])

  // The owner invites a again: held as pending, then declined.
  const pending = []
  a2.messenger.on('invite-pending', (e) => pending.push(e))
  await owner.messenger.inviteToGroup(conv, a.hex)
  await a2.messenger.drainMailbox()
  assert.deepEqual(pending.map(p => [p.conversationId, p.kind, p.from]), [[conv, 'group', owner.hex]])
  assert.equal(a2.messenger.conversation(conv), null)
  await a2.messenger.declinePending(conv)
  assert.deepEqual(await a2.messenger.pendingInvites(), [])
  assert.ok(await a2.kv.get(DELETED_PREFIX + conv), 'still deleted')
  assert.deepEqual(mentions(a2.kv, [conv, ...keys]), [DELETED_PREFIX + conv])

  // The owner deletes its own group: gone on its side, b keeps it.
  const ownerKeys = owner.messenger.conversation(conv).allCores().map(c => c.key)
  await owner.messenger.deleteConversation(conv)
  assert.equal(owner.messenger.conversation(conv), null)
  assert.deepEqual(await stored(owner.store, ownerKeys), [])
  assert.deepEqual(mentions(owner.kv, [conv, ...ownerKeys]), [DELETED_PREFIX + conv])
  assert.ok(b.messenger.conversation(conv))
})

test('delete: sends in flight are cancelled cleanly; the hold is released at the blind peer', { timeout: 90000 }, async (t) => {
  let open
  const gate = new Promise(resolve => { open = resolve })
  t.after(() => open()) // before teardown, which waits for the gated hold
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const base = h.blind.transport()
  const gated = []
  const transport = {
    ...base,
    post: async (route, body) => {
      if (route === hold.PATHS.HOLD && body.tokens.length > 0) {
        gated.push(body)
        await gate
      }
      return base.post(route, body)
    }
  }
  const { a, b, conv } = await dmPair(h, { a: { blindPeer: transport } })
  await b.stop() // absent: every append is registered with the blind peer
  await a.started()
  const warnings = []
  a.messenger.on('warning', (err) => warnings.push(err))

  const first = await a.messenger.send(conv, { n: 1 })
  await until(() => gated.length === 1, { what: 'a hold on its way' })
  // Not awaited: in flight too. It either lands before the delete or fails as deleted.
  const second = a.messenger.send(conv, { n: 2 }).then(() => null, (err) => err)
  await a.messenger.deleteConversation(conv) // resolves while the hold waits
  open()
  const err = await second
  assert.ok(err === null || /conversation deleted/.test(err.message), String(err))

  const core = first.coreKey
  await until(() => h.blind.log.holds.some(x => x.core === core && x.tokens.length === 0), { what: 'the release' })
  await sleep(800) // let the gated hold land and delivery settle
  assert.equal(h.blind.records.has(core), false, 'the blind peer holds nothing of it')
  assert.ok(h.blind.log.refused.some(r => r.route === 'hold'), 'the late hold is refused: the release came after it')
  assert.equal(a.messenger.delivery.records.size, 0)
  assert.deepEqual(a.messenger.sending(), [])
  assert.equal(a.messenger.deliveryState(core, first.seq), null)
  assert.deepEqual(mentions(a.kv, [conv, core]), [DELETED_PREFIX + conv])
  assert.deepEqual(await a.kv.get('v3/delivery-index'), [])
  assert.deepEqual(await stored(a.store, [core]), [])
  await assert.rejects(a.messenger.send(conv, { n: 3 }), /unknown conversation/)
  assert.deepEqual(warnings, [], 'the refused late hold is dropped quietly')

  const a2 = await restart(h, a)
  assert.equal(a2.messenger.delivery.records.size, 0)
  assert.equal(a2.messenger.conversation(conv), null)
})

test('delete: a restart in the middle of a delete finishes it at the next start', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h, { a: { purgeCore: async () => { throw new Error('interrupted') } } })
  await a.messenger.send(conv, { text: 'x' })
  const keys = a.messenger.conversation(conv).allCores().map(c => c.key)

  await assert.rejects(a.messenger.deleteConversation(conv), /interrupted/)
  assert.equal(a.messenger.conversation(conv), null, 'gone from memory at once')
  assert.deepEqual(await a.kv.get(DELETING_KEY), [conv])
  assert.ok(await a.kv.get('v3/conv/' + conv), 'its state is still stored')

  const deleted = []
  const a2 = await restart(h, a, { hooks: {} })
  a2.messenger.on('deleted', (e) => deleted.push(e.conversationId))
  assert.equal(a2.messenger.conversation(conv), null)
  assert.deepEqual(await a2.kv.get(DELETING_KEY), [])
  assert.deepEqual(await stored(a2.store, keys), [])
  assert.deepEqual(await storedWriters(a2.store, conv), [])
  assert.deepEqual(mentions(a2.kv, [conv, ...keys]), [DELETED_PREFIX + conv])
  assert.ok(b.messenger.conversation(conv))
})

test('removed from a group: once its cores are purged, nothing re-creates them; deleting it clears the rest', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const conv = await formGroup(owner, [a, b])
  await until(() => a.messenger.conversation(conv).members.get(b.hex)?.current && b.messenger.conversation(conv).members.get(a.hex)?.current, { what: 'cores known' })
  const ownerIn = inbox(owner.messenger)
  await b.messenger.send(conv, { text: 'from b' })
  await until(() => ownerIn.length === 1, { what: 'b\'s message' })
  assert.ok([...b.messenger.delivery.records.values()].some(r => r.conv === conv))

  let removed = false
  b.messenger.on('removed', (e) => { if (e.conversationId === conv) removed = true })
  await owner.messenger.removeFromGroup(conv, b.hex)
  await until(() => removed, { what: 'b told' })
  await until(() => ![...b.messenger.delivery.records.values()].some(r => r.conv === conv), { what: 'b\'s delivery records dropped' })
  assert.equal(await b.kv.get('v3/push/' + conv), null)

  // W8's retention pass: close every core of the removed group and purge it.
  const state = b.messenger.conversation(conv)
  const keys = state.allCores().map(c => c.key)
  for (const key of keys) {
    const entry = b.messenger.sync.cores.get(key)
    let dk = hcrypto.discoveryKey(b4a.from(key, 'hex'))
    if (entry) {
      dk = entry.core.discoveryKey
      b.messenger.sync.cores.delete(key)
      await entry.core.close()
    }
    await purgeStoredCore(b.store, dk)
  }
  assert.deepEqual(await stored(b.store, keys), [])

  // The next open keeps the state (removed) but re-creates no core and no delivery.
  const b2 = await restart(h, b)
  const again = b2.messenger.conversation(conv)
  assert.ok(again && again.removed)
  assert.deepEqual(await stored(b2.store, keys), [])
  assert.deepEqual(await storedWriters(b2.store, conv), [])
  assert.equal([...b2.messenger.sync.cores.values()].filter(e => e.state.id === conv).length, 0)
  assert.equal([...b2.messenger.delivery.records.values()].filter(r => r.conv === conv).length, 0)
  await assert.rejects(b2.messenger.rotateCore(conv), /removed/)

  // Deleting it (what W8's pass can call instead) leaves only the tombstone.
  await b2.messenger.deleteConversation(conv)
  assert.deepEqual(mentions(b2.kv, [conv, ...keys]), [DELETED_PREFIX + conv])
  const b3 = await restart(h, b2)
  assert.equal(b3.messenger.conversation(conv), null)
  assert.deepEqual(await stored(b3.store, keys), [])
  assert.deepEqual(await storedWriters(b3.store, conv), [])
})

test('delete: push tokens we gave are revoked, waiting pings cancelled, the push book forgotten', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const revoked = []
  const cancelled = []
  const push = {
    issue: async () => ({ token: hcrypto.randomBytes(16), expiresAt: Date.now() + 86400000 }),
    revoke: async (token) => { revoked.push(b4a.toString(token, 'hex')) },
    ping: async () => {},
    cancel: (id) => { cancelled.push(id) }
  }
  const { a, b, conv } = await dmPair(h, { a: { push }, b: { push } })
  await until(() => a.messenger.session(conv)?.peers.has(b.hex) && b.messenger.session(conv)?.peers.has(a.hex), { what: 'DM connection', timeout: 40000 })
  await until(async () => (await a.kv.get('v3/push/' + conv))?.issued[b.hex], { what: 'a token issued to b' })
  const issued = (await a.kv.get('v3/push/' + conv)).issued[b.hex].token

  await a.messenger.deleteConversation(conv)
  assert.deepEqual(revoked, [issued])
  assert.deepEqual(cancelled, [conv])
  assert.equal(await a.kv.get('v3/push/' + conv), null)
  assert.equal(await a.messenger.push.capFor(conv, b.hex), null, 'no new token for a deleted conversation')
  await a.messenger.push.receive(conv, b.hex, { token: hcrypto.randomBytes(16), expiresAt: Date.now() + 86400000 })
  assert.equal(await a.kv.get('v3/push/' + conv), null, 'nothing kept from a late frame')
})

test('PingScheduler.cancel drops one conversation\'s waiting pings only', () => {
  const sent = []
  const s = new PingScheduler({ send: async (e) => { sent.push(e) }, delay: () => 10000 })
  s.add({ conversationId: 'dm_1', member: 'x', token: b4a.alloc(16, 1) })
  s.add({ conversationId: 'dm_1', member: 'y', token: b4a.alloc(16, 2) })
  s.add({ conversationId: 'g3_2', member: 'x', token: b4a.alloc(16, 3) })
  assert.equal(s.cancel('dm_1'), 2)
  assert.deepEqual([...s.entries.values()].map(e => e.conversationId), ['g3_2'])
  s.close()
  assert.deepEqual(sent, [])
})
