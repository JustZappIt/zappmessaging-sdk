'use strict'

/**
 * M8: M4b's own client (Messenger, delivery, BlindPeerClient, ack queue)
 * against the real blind peer and API, in process: the same scenarios
 * v3-delivery-dm runs against the fake (plan l, scenarios 5 and 6). The
 * server must accept exactly what the client sends.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')

async function setup (t) {
  const bp = await startRealBlindPeer(t)
  const h = await createHarness()
  t.after(() => h.teardown())
  const peer = (opts = {}) => h.createPeer({ blindPeer: bp.transport(), ...opts })
  const a = await peer()
  const b = await peer()
  // Let both start-up catch-ups run before there is a conversation. Under
  // load, setup can outlast the compressed start-up delay, and a catch-up
  // that then finds the other peer not yet in its view rightly opens a
  // blind-peer link before the test starts.
  await Promise.all([a.started(), b.started()])
  const conv = await a.messenger.startDirect(b.hex)
  await b.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  await until(() => a.messenger.session(conv).peers.has(b.hex) && b.messenger.session(conv).peers.has(a.hex), { what: 'DM connection' })
  return { bp, h, peer, a, b, conv }
}

const holdsOf = (bp, core) => bp.requests.filter(r => r.route === 'v3/blind/hold' && r.request && r.request.core === core)

test('real server: online peers never touch the blind peer', async t => {
  const { bp, a, b, conv } = await setup(t)
  await new Promise(resolve => setTimeout(resolve, 1000))
  const bIn = inbox(b.messenger)
  const sent = await a.messenger.send(conv, { text: 'hi' })
  await until(() => bIn.length === 1, { what: 'message' })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'delivered', { what: 'delivered' })
  await new Promise(resolve => setTimeout(resolve, 2500))
  // Nor does a catch-up (the app reopening, a push ping) with nobody absent:
  // what the start-up catch-up, now run before the conversation, would check.
  await until(() => a.messenger.view(conv).absent().length === 0 && b.messenger.view(conv).absent().length === 0, { what: 'both in view' })
  await Promise.all([a.messenger.catchUp(), b.messenger.catchUp()])
  assert.equal(bp.requests.length, 0)
  assert.equal(bp.links.length, 0)
})

test('real server: offline recipient, hold with its token only, upload, catch-up over a fresh link, ack, purge with a stub', async t => {
  const { bp, peer, a, b, conv } = await setup(t)
  const bKv = b.kv
  await b.stop()
  await new Promise(resolve => setTimeout(resolve, 1000))

  const sent = await a.messenger.send(conv, { text: 'while you were out' })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'Sent', timeout: 30000 })
  const accepted = bp.requests.find(r => r.route === 'v3/blind/hold' && r.status === 200)
  assert.ok(accepted, 'the client\'s hold, with its proof of work, was accepted')
  const expected = b4a.toString(tokenHash(ackToken(a.identity, b.hex, b4a.from(sent.coreKey, 'hex'))), 'hex')
  assert.ok(await bp.api.state.get('h', sent.coreKey))
  assert.deepEqual((await bp.api.state.get('h', sent.coreKey)).tokens, [expected])
  assert.ok(await bp.storedBlocks(sent.coreKey) > 0, 'the blind peer stored the upload')

  await a.stop()
  const acked = []
  const b2 = await peer({ dir: b.dir, identity: b.identity, kv: bKv })
  b2.messenger.on('ack-sent', e => acked.push(e))
  const bIn = inbox(b2.messenger)
  await until(() => bIn.some(m => m.body.text === 'while you were out'), { what: 'caught up from the real blind peer', timeout: 30000 })
  await until(() => acked.length > 0, { what: 'ack', timeout: 30000 })
  await until(async () => (await bp.api.state.get('h', sent.coreKey)) === null, { what: 'purged' })
  assert.ok(await bp.api.state.get('s', sent.coreKey), 'a stub guards against replay')
  assert.equal(await bp.blindPeer.db.getCoreRecord(b4a.from(sent.coreKey, 'hex')), null)
  assert.ok(bp.requests.every(r => r.status === 200), 'every request the client made was accepted')

  // Nothing identifying in what the server wrote out.
  const logged = bp.lines.join('\n')
  for (const secret of [a.hex, b.hex, sent.coreKey, '127.0.0.1']) assert.ok(!logged.includes(secret))
})

test('real server: Delivered while online, then the release purges the core', async t => {
  const { bp, peer, a, b, conv } = await setup(t)
  const bKv = b.kv
  await b.stop()
  await new Promise(resolve => setTimeout(resolve, 1000))
  const sent = await a.messenger.send(conv, { text: 'x' })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'sent', { what: 'Sent', timeout: 30000 })
  await peer({ dir: b.dir, identity: b.identity, kv: bKv })
  await until(() => a.messenger.deliveryState(sent.coreKey, sent.seq) === 'delivered', { what: 'Delivered', timeout: 30000 })
  await until(() => holdsOf(bp, sent.coreKey).some(r => r.request.tokens.length === 0 && r.status === 200), { what: 'release', timeout: 30000 })
  await until(async () => (await bp.api.state.get('h', sent.coreKey)) === null, { what: 'purged' })
})
