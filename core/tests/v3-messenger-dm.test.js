'use strict'

/**
 * Protocol v3 DMs end to end on a local HyperDHT testnet: sealed first
 * contact, per-session keys and the hello, direct replication, core rotation,
 * `__history_keys`, push capabilities, restart, and the daily topic switch
 * (T-16). No live server is contacted.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const Hyperswarm = require('hyperswarm')
const Protomux = require('protomux')
const c = require('compact-encoding')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const { kdf, topics, wire, MemoryKV } = require('../lib/v3')
const { deriveDirectChatTopic, derivePersonalTopic } = require('../lib/rooms')

async function connectedPair (h, opts = {}) {
  const a = await h.createPeer(opts.a)
  const b = await h.createPeer(opts.b)
  const conv = await a.messenger.startDirect(b.hex)
  await b.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  await until(() => a.messenger.session(conv).peers.has(b.hex) && b.messenger.session(conv).peers.has(a.hex), { what: 'DM connection' })
  return { a, b, conv }
}

test('DM: sealed first contact, then direct replication both ways', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await connectedPair(h)
  const aIn = inbox(a.messenger)
  const bIn = inbox(b.messenger)

  // The mailbox saw two hashed recipients and two boxes, nothing else.
  assert.equal(h.server.deposits.length, 2)
  for (const d of h.server.deposits) {
    assert.deepEqual(Object.keys(d).sort(), ['box', 'to', 'v'])
    assert.ok(![a.hex, b.hex].includes(d.to))
  }

  await a.messenger.send(conv, { text: 'hello bob' })
  await b.messenger.send(conv, { text: 'hello alice' })
  await until(() => bIn.length === 1 && aIn.length === 1, { what: 'messages' })
  assert.deepEqual(bIn[0].body, { text: 'hello bob' })
  assert.equal(bIn[0].from, a.hex)
  assert.equal(aIn[0].from, b.hex)
  // Each side files the other's messages under the core the other bound to itself.
  assert.equal(b.messenger.conversation(conv).members.get(a.hex).current.key, bIn[0].coreKey)
  assert.equal(a.messenger.conversation(conv).members.get(b.hex).current.key, aIn[0].coreKey)
})

test('DM: the network only ever sees per-session keys and the secret daily topic', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await connectedPair(h)
  const sessionA = a.messenger.session(conv)
  const peerOnA = sessionA.peers.get(b.hex)

  assert.ok(!b4a.equals(sessionA.day.keyPair.publicKey, a.identity.publicKey))
  assert.ok(!b4a.equals(peerOnA.conn.publicKey, a.identity.publicKey))
  assert.ok(!b4a.equals(peerOnA.conn.remotePublicKey, b.identity.publicKey))
  assert.equal(peerOnA.conn.remotePublicKey.toString('hex'), b.messenger.session(conv).sessionKey)

  const topic = sessionA.day.topic
  assert.ok(!b4a.equals(topic, deriveDirectChatTopic(a.hex, b.hex)))
  assert.ok(!b4a.equals(topic, derivePersonalTopic(a.identity.publicKey)))
  const secret = kdf.dmSecret(a.identity, b.identity.publicKey)
  assert.ok(b4a.equals(topic, topics.topicFor(secret, topics.dayIndex(secret, Date.now()))))
  // The session's swarm is on this one topic and nothing else (no personal topic).
  assert.deepEqual([...sessionA.day.swarm._discovery.keys()], [b4a.toString(topic, 'hex')])
})

test('DM: a stranger who finds the topic learns no identity and is dropped', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, conv } = await connectedPair(h)
  const topic = a.messenger.session(conv).day.topic

  const dht = h.testnet.createNode()
  const stranger = new Hyperswarm({ dht })
  t.after(() => stranger.destroy())
  const seen = { hello: null, closed: false }
  stranger.on('connection', (conn) => {
    conn.on('error', () => {})
    const mux = Protomux.from(conn)
    const channel = mux.createChannel({
      protocol: wire.PROTOCOL,
      handshake: c.buffer,
      onopen: (hs) => { seen.hello = hs },
      onclose: () => { seen.closed = true }
    })
    channel.open(b4a.alloc(138, 7)) // a hello it can't seal
    conn.on('close', () => { seen.closed = true })
  })
  stranger.join(topic, { server: false, client: true })
  await until(() => seen.closed, { what: 'stranger dropped' })
  if (seen.hello) {
    // Whatever arrived is sealed: it doesn't contain the identity in the clear.
    assert.equal(b4a.indexOf(seen.hello, a.identity.publicKey), -1)
  }
  assert.equal(a.messenger.session(conv).peers.size, 1)
})

test('DM: rotation moves to a new core; the peer follows and keeps the old one as previous', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const { a, b, conv } = await connectedPair(h)
  const bIn = inbox(b.messenger)
  await a.messenger.send(conv, { n: 1 })
  await until(() => bIn.length === 1, { what: 'first message' })
  const oldKey = bIn[0].coreKey

  await a.messenger.rotateCore(conv)
  await a.messenger.send(conv, { n: 2 })
  await until(() => bIn.length === 2, { what: 'message on the new core' })
  assert.notEqual(bIn[1].coreKey, oldKey)
  const member = b.messenger.conversation(conv).members.get(a.hex)
  assert.equal(member.current.key, bIn[1].coreKey)
  assert.deepEqual(member.previous.map(p => p.key), [oldKey])
  assert.equal(a.messenger.conversation(conv).rotation.index, 1)
})

test('DM: `__history_keys` reaches the peer; push capabilities ride the channel', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  let issued = 0
  const push = { issue: async () => ({ token: b4a.alloc(16, ++issued), expiresAt: Date.now() + 60000 }) }
  const { a, b, conv } = await connectedPair(h, { a: { push }, b: { push } })

  const got = []
  b.messenger.on('history-keys', (e) => got.push(e))
  const keys = [b4a.alloc(32, 1), b4a.alloc(32, 2)]
  assert.equal(a.messenger.sendHistoryKeys(conv, keys), true)
  await until(() => got.length === 1, { what: 'history keys' })
  assert.equal(got[0].from, a.hex)
  assert.deepEqual(got[0].keys, keys.map(k => b4a.toString(k, 'hex')))

  await until(async () => Object.keys(await b.messenger.push.tokens(conv)).includes(a.hex), { what: 'push cap' })
  await until(async () => Object.keys(await a.messenger.push.tokens(conv)).includes(b.hex), { what: 'push cap back' })
})

test('DM: a restarted peer reconnects with a new session key and catches up', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const kv = new MemoryKV()
  const { a, b, conv } = await connectedPair(h, { b: { kv } })
  const firstKey = b.messenger.session(conv).sessionKey
  await b.stop()

  await a.messenger.send(conv, { n: 1 })
  await a.messenger.rotateCore(conv)
  await a.messenger.send(conv, { n: 2 })

  const b2 = await h.createPeer({ dir: b.dir, identity: b.identity, kv })
  const bIn = inbox(b2.messenger)
  await until(() => bIn.length === 2, { what: 'catch-up after restart', timeout: 30000 })
  assert.deepEqual(bIn.map(m => m.body.n).sort(), [1, 2])
  assert.notEqual(b2.messenger.session(conv).sessionKey, firstKey)
})

test('T-16: across the day switch both sides meet on the new topic with fresh keys', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  // Shift the clock so this conversation's switch comes 4 s from now.
  const probeA = await h.createPeer({ mailbox: null })
  const probeB = await h.createPeer({ mailbox: null })
  const secret = kdf.dmSecret(probeA.identity, probeB.identity.publicKey)
  const real = Date.now()
  const delta = topics.nextSwitchAt(secret, real) - real - 4000
  const now = () => Date.now() + delta
  await probeA.stop()
  await probeB.stop()

  const days = []
  const { a, b, conv } = await connectedPair(h, {
    a: { identity: probeA.identity, now },
    b: { identity: probeB.identity, now }
  })
  for (const p of [a, b]) p.messenger.on('session-day', (e) => days.push({ who: p.hex, ...e }))
  const before = { a: a.messenger.session(conv).sessionKey, b: b.messenger.session(conv).sessionKey, topic: a.messenger.session(conv).day.topic }

  await until(() => days.length === 2, { what: 'switch', timeout: 15000 })
  await until(() => a.messenger.session(conv).peers.has(b.hex) && b.messenger.session(conv).peers.has(a.hex), { what: 'reconnect on the new topic', timeout: 20000 })
  const after = { a: a.messenger.session(conv).sessionKey, b: b.messenger.session(conv).sessionKey, topic: a.messenger.session(conv).day.topic }
  assert.notEqual(after.a, before.a)
  assert.notEqual(after.b, before.b)
  assert.ok(!b4a.equals(after.topic, before.topic))
  assert.ok(b4a.equals(after.topic, topics.topicFor(secret, topics.dayIndex(secret, now()))))

  // No key was on two days' topics: each session key appears with one topic only.
  const topicsByKey = new Map()
  for (const d of days) topicsByKey.set(b4a.toString(d.sessionKey, 'hex'), b4a.toString(d.topic, 'hex'))
  assert.equal(topicsByKey.size, 2)
  assert.ok(![...topicsByKey.keys()].includes(before.a) && ![...topicsByKey.keys()].includes(before.b))

  const bIn = inbox(b.messenger)
  await a.messenger.send(conv, { after: 'switch' })
  await until(() => bIn.length === 1, { what: 'message after the switch' })
})
