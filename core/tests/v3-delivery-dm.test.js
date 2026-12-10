'use strict'

/**
 * v3 delivery end to end, DMs, on a local testnet with the in-process fake
 * blind peer (plan l, scenarios 5 and 6): online peers never touch the blind
 * peer; an offline recipient is registered at once, with only its token; the
 * recipient catches up over a fresh link and its jittered ack clears the
 * blind peer; a closed tab resumes and still delivers (T-5); the sending
 * states. Timings are compressed (harness FAST); the code paths are the same.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')

async function dmPair (h) {
  const a = await h.createPeer()
  const b = await h.createPeer()
  // Let both start-up catch-ups run before there is a conversation. Under
  // load, setup can outlast the compressed start-up delay, and a catch-up
  // that then finds the other peer not yet in its view rightly opens a
  // blind-peer link before the test starts.
  await Promise.all([a.started(), b.started()])
  const conv = await a.messenger.startDirect(b.hex)
  await b.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  await until(() => a.messenger.session(conv).peers.has(b.hex) && b.messenger.session(conv).peers.has(a.hex), { what: 'DM connection' })
  return { a, b, conv }
}

async function restart (h, peer) {
  await peer.stop()
  return h.createPeer({ dir: peer.dir, identity: peer.identity, kv: peer.kv })
}

const hexOf = (buf) => b4a.toString(buf, 'hex')

test('online peers never touch the blind peer; Sending → Delivered', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  // Past the start-up grace, so the immediate rule is live.
  await new Promise(resolve => setTimeout(resolve, 1000))
  const bIn = inbox(b.messenger)
  const states = []
  a.messenger.on('delivery', (e) => states.push(e))

  const sent = await a.messenger.send(conv, { text: 'hi' })
  assert.equal(a.messenger.deliveryState(sent.coreKey, sent.seq), 'sending')
  assert.equal(a.messenger.sending().length, 1)
  await until(() => bIn.length === 1, { what: 'message' })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'delivered', { what: 'delivered' })
  assert.equal(a.messenger.sending().length, 0)
  assert.ok(states.some(e => e.delivered === sent.seq + 1))

  // Well past the 30 s check (compressed): still nothing at the blind peer.
  await new Promise(resolve => setTimeout(resolve, 2500))
  // Nor does a catch-up (the app reopening, a push ping) with nobody absent:
  // what the start-up catch-up, now run before the conversation, would check.
  await until(() => a.messenger.view(conv).absent().length === 0 && b.messenger.view(conv).absent().length === 0, { what: 'both in view' })
  await Promise.all([a.messenger.catchUp(), b.messenger.catchUp()])
  assert.deepEqual(h.blind.log.holds, [])
  assert.deepEqual(h.blind.log.adds, [])
  assert.equal(h.blind.links.length, 0)
})

test('an offline recipient: immediate registration with only its token, catch-up over a fresh link, ack clears', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  const bKv = b.kv
  await b.stop()
  await new Promise(resolve => setTimeout(resolve, 1000))

  const sent = await a.messenger.send(conv, { text: 'while you were out' })
  await until(() => h.blind.log.holds.length > 0, { what: 'hold' })
  const first = h.blind.log.holds[0]
  assert.equal(first.core, sent.coreKey)
  const expected = hexOf(tokenHash(ackToken(a.identity, b.hex, b4a.from(sent.coreKey, 'hex'))))
  assert.deepEqual(first.tokens, [expected], 'only the absent recipient\'s token hash')
  assert.ok(!JSON.stringify(h.blind.log).includes(a.hex) && !JSON.stringify(h.blind.log).includes(b.hex), 'no identity reaches the blind peer')
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'Sent' })
  const uploadKey = h.blind.links[0].publicKey
  assert.notEqual(uploadKey, a.messenger.session(conv).sessionKey, 'the upload link has its own key')

  // A goes away too; B comes back and catches up from the blind peer alone.
  await a.stop()
  const acked = []
  const b2 = await h.createPeer({ dir: b.dir, identity: b.identity, kv: bKv })
  b2.messenger.on('ack-sent', (e) => acked.push(e))
  const bIn = inbox(b2.messenger)
  await until(() => bIn.some(m => m.body.text === 'while you were out'), { what: 'caught up from the blind peer', timeout: 30000 })
  const catchUpLink = h.blind.links[h.blind.links.length - 1]
  assert.notEqual(catchUpLink.publicKey, uploadKey)
  assert.notEqual(catchUpLink.publicKey, hexOf(b.identity.publicKey))

  // The jittered ack, with B's derived token, clears and purges the core.
  await until(() => acked.length > 0, { what: 'ack', timeout: 30000 })
  assert.equal(h.blind.log.acks[0].tokenHash, expected)
  await until(() => !h.blind.records.has(sent.coreKey), { what: 'purged' })
  assert.ok(h.blind.stubs.has(sent.coreKey))
})

test('T-5: the tab closes 1 s after sending to an offline recipient; on reopen it still reaches the blind peer and the recipient', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  const bKv = b.kv
  await b.stop()

  // Sent during the start-up grace, so only the 30 s check would register it,
  // and the tab closes before that.
  const a1 = await restart(h, a)
  const sent = await a1.messenger.send(conv, { text: 'sent then closed' })
  await new Promise(resolve => setTimeout(resolve, 100))
  await a1.stop()
  assert.equal(h.blind.log.holds.length, 0, 'nothing reached the blind peer before the close')

  const a2 = await h.createPeer({ dir: a.dir, identity: a.identity, kv: a1.kv })
  assert.equal(a2.messenger.deliveryState(sent.coreKey, sent.seq), 'sending', 'Not sent yet, after reopening')
  await until(() => a2.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'resumed upload', timeout: 30000 })
  await a2.stop()

  const b2 = await h.createPeer({ dir: b.dir, identity: b.identity, kv: bKv })
  const bIn = inbox(b2.messenger)
  await until(() => bIn.some(m => m.body.text === 'sent then closed'), { what: 'recipient got it later', timeout: 30000 })
})

test('Delivered once the recipient comes back and its claim shows the block; the writer then releases the hold', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  const bKv = b.kv
  await b.stop()
  await new Promise(resolve => setTimeout(resolve, 1000))
  const sent = await a.messenger.send(conv, { text: 'x' })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'Sent' })

  // B returns while A is online: it gets the block directly.
  await h.createPeer({ dir: b.dir, identity: b.identity, kv: bKv })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'delivered', { what: 'Delivered', timeout: 30000 })
  // A's next hold lists nobody: a release, and the blind peer purges the core.
  await until(() => h.blind.log.holds.some(x => x.core === sent.coreKey && x.tokens.length === 0), { what: 'release', timeout: 30000 })
  assert.ok(!h.blind.records.has(sent.coreKey))
})

test('a recipient that leaves right after a message is registered once its last claim goes stale', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await new Promise(resolve => setTimeout(resolve, 1000))
  const bIn = inbox(b.messenger)
  const first = await a.messenger.send(conv, { text: 'one' })
  await until(() => bIn.length === 1, { what: 'first message' })
  await until(() => a.messenger.deliveryState(first.coreKey, first.seq) === 'delivered', { what: 'Delivered' })

  // B closes its tab. Its last claim, which names A as a neighbour, stays
  // fresh for up to 30 s, so the 30 s check finds B "reached".
  await b.stop()
  const sent = await a.messenger.send(conv, { text: 'two' })
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.equal(h.blind.log.holds.length, 0, 'reached through its own neighbour A, for now')

  // B's claim goes stale (time compressed on A's view): the check runs again
  // and registers B, instead of having been spent on the first look.
  const view = a.messenger.view(conv)
  view.now = () => Date.now() + 31 * 1000
  await until(() => h.blind.log.holds.some(x => x.core === sent.coreKey && x.tokens.length === 1), { what: 'B registered' })
})

test('a core rotation with everyone online: the old core never reaches the blind peer, and its record ends', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await new Promise(resolve => setTimeout(resolve, 1000))
  const bIn = inbox(b.messenger)
  const sent = await a.messenger.send(conv, { text: 'before the rotation' })
  await until(() => bIn.length === 1, { what: 'message' })

  // The old core ends with a next-core record, appended once it is no longer
  // current, so no claim speaks of it any more.
  await a.messenger.rotateCore(conv)
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq + 1) === 'delivered', { what: 'next-core Delivered', timeout: 10000 })
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.deepEqual(h.blind.log.holds, [])
  assert.deepEqual(a.messenger.sending(), [])
})

test('Sent when the hold starts past block 0: the blind peer stores only from start', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await new Promise(resolve => setTimeout(resolve, 1000))
  const bIn = inbox(b.messenger)
  const first = await a.messenger.send(conv, { text: 'one' })
  await until(() => bIn.length === 1, { what: 'first message' })
  await until(() => a.messenger.deliveryState(first.coreKey, first.seq) === 'delivered', { what: 'Delivered' })

  await b.stop()
  a.messenger.view(conv).now = () => Date.now() + 31 * 1000 // B is absent now
  const sent = await a.messenger.send(conv, { text: 'two' })
  await until(() => h.blind.log.holds.some(x => x.core === sent.coreKey), { what: 'hold' })
  assert.equal(h.blind.log.holds.find(x => x.core === sent.coreKey).start, 1, 'B already holds block 0')
  // remoteContiguousLength stays 0 here, since block 0 is never stored.
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'Sent' })
  assert.equal(await h.blind.storedBlocks(sent.coreKey), 1)
  assert.deepEqual(a.messenger.sending(), [])
})

test('while a recipient stays away: no fresh link every linger period, and no new hold on restart', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await b.stop()
  a.messenger.view(conv).now = () => Date.now() + 31 * 1000
  await new Promise(resolve => setTimeout(resolve, 1000))
  const sent = await a.messenger.send(conv, { text: 'x' })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'Sent' })
  const links = h.blind.links.length
  // Many link-linger periods (compressed): the idle link closes and stays closed.
  await new Promise(resolve => setTimeout(resolve, 4000))
  assert.equal(h.blind.links.length, links, 'no fresh link per linger period')
  assert.equal(h.blind.log.adds.length, 1)

  const holds = h.blind.log.holds.length
  const a2 = await restart(h, a)
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.equal(h.blind.log.holds.length, holds, 'the accepted hold is not re-sent')
  assert.equal(a2.messenger.deliveryState(sent.coreKey, sent.seq), 'sent')
})

test('a blind-peer link that is lost before the blocks arrive is opened again (a browser relay link can drop)', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const { a, b, conv } = await dmPair(h)
  await b.stop()
  a.messenger.view(conv).now = () => Date.now() + 31 * 1000
  await new Promise(resolve => setTimeout(resolve, 1000))
  // The first link drops as soon as it opens, as when the relay link under it goes.
  const connect = h.blind.connect.bind(h.blind)
  let drops = 1
  h.blind.connect = async (keyPair) => {
    const link = await connect(keyPair)
    if (drops-- > 0) link.stream.destroy()
    return link
  }
  const sent = await a.messenger.send(conv, { text: 'over a new link' })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'Sent over a second link' })
  assert.ok(h.blind.links.length >= 2, 'a fresh link replaced the lost one')
  assert.equal(await h.blind.storedBlocks(sent.coreKey), 1)
})
