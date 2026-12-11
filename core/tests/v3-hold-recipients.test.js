'use strict'

/**
 * Text holds with more pending recipients than the blind peer's hold may list
 * (hold.js MAX_TOKENS, 99). Before the fix, delivery.js put every pending
 * recipient in the hold, so at 100 signHold threw and the conversation's text
 * never reached the blind peer. Now the hold lists the first 99 registered,
 * keeps their places until they are released, reports the rest as `unheld`,
 * and doesn't call blocks Sent while an unheld recipient lacks them.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const hold = require('../lib/v3/hold')
const { Delivery } = require('../lib/v3/delivery')
const { BlindPeerClient } = require('../lib/v3/blind-peer-client')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')
const { MemoryKV } = require('../lib/v3/memory-kv')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { until } = require('./helpers/blind-peer-net')
const { writerCore } = require('./helpers/blind-api-fixtures')

const hex = (b) => b4a.toString(b, 'hex')
const timers = { setTimeout, clearTimeout, setInterval, clearInterval }
const alice = crypto.keyPair(b4a.alloc(32, 2))
const self = hex(alice.publicKey)

assert.equal(hold.MAX_TOKENS, 99)

function recipients (n) {
  return Array.from({ length: n }, () => hex(crypto.keyPair().publicKey))
}

const tokenOf = (coreHex, r) => hex(tokenHash(ackToken(alice, r, b4a.from(coreHex, 'hex'))))

/**
 * A Delivery on a fake messenger whose current core is `entry`; `claims`
 * maps a recipient to what its own claim shows it holds.
 */
function setup ({ entry, client, n, length }) {
  const coreHex = hex(entry.core.key)
  const claims = {}
  const events = []
  const state = { id: 'c', members: new Map([[self, { current: { key: coreHex } }]]) }
  const view = {
    fallback: false,
    isOnline: () => false,
    heldBy: (r) => claims[r] ?? -1,
    reached: () => false
  }
  const messenger = {
    self,
    identity: alice,
    emit: (name, data) => events.push({ name, data }),
    states: new Map([['c', state]]),
    views: new Map([['c', view]]),
    sessions: new Map(),
    sync: { entry: () => entry }
  }
  const delivery = new Delivery({ messenger, client, kv: new MemoryKV(), now: () => Date.now(), timers })
  const list = recipients(n)
  const need = {}
  for (const r of list) need[r] = length
  const rec = { conv: 'c', core: coreHex, length, need, known: {}, sticky: [], pending: list.slice(), registered: false, start: 0, lastSeq: 0, sent: 0, delivered: 0, checks: [], failures: 0, dirty: true }
  const holds = () => events.filter(e => e.name === 'hold').map(e => e.data)
  return { delivery, rec, list, claims, holds, coreHex }
}

/** A core stand-in for the unit tests. */
function fakeEntry (byteLength = 100) {
  const keyPair = crypto.keyPair()
  const key = require('hypercore').key(keyPair.publicKey, { version: 1 })
  return { core: { keyPair, key, byteLength } }
}

for (const n of [98, 99, 100, 128]) {
  test('hold with ' + n + ' absent recipients: lists ' + Math.min(n, 99) + ', the rest reported unheld, nothing thrown', async () => {
    const posted = []
    let blindHas = 0
    const client = { hold: async (body) => { posted.push(body) }, heldLength: () => blindHas }
    const entry = fakeEntry()
    const { delivery, rec, list, holds, coreHex } = setup({ entry, client, n, length: 3 })
    let uploads = 0
    delivery._upload = async () => { uploads++ }

    await delivery._evaluate(rec)
    assert.equal(posted.length, 1, 'the hold went out')
    const listed = list.slice(0, 99)
    assert.deepEqual(posted[0].tokens, listed.map(r => tokenOf(coreHex, r)).sort())
    hold.verifyHold(posted[0], { now: Date.now() })
    assert.equal(rec.registered, true)
    assert.equal(rec.dirty, false)
    const [event] = holds()
    assert.deepEqual(event.recipients, listed)
    assert.deepEqual(event.unheld, list.slice(99))

    // The blind peer now holds every block.
    blindHas = 3
    await delivery._evaluate(rec)
    if (n <= 99) {
      assert.equal(rec.sent, 3, 'Sent: the blind peer holds it for every recipient')
    } else {
      assert.equal(rec.sent, 0, 'still Sending…: the blind peer won\'t serve the unheld')
    }
    assert.equal(rec.uploaded, 3)
    const before = uploads
    await delivery._evaluate(rec)
    assert.equal(uploads, before, 'nothing left to upload: the link may close')
    // A reopened tab: the in-memory upload counts are gone.
    blindHas = 0
    await delivery._evaluate(rec)
    assert.equal(uploads, before, 'not uploaded again after a reopen')
    assert.equal(rec.uploaded, 3)
    assert.equal(posted.length, 1, 'no new hold while nothing changed')
  })
}

test('over the cap: a released recipient\'s place goes to the next unheld one; listed ones keep theirs', async () => {
  const posted = []
  const client = { hold: async (body) => { posted.push(body) }, heldLength: () => 0 }
  const entry = fakeEntry()
  const { delivery, rec, list, claims, holds, coreHex } = setup({ entry, client, n: 101, length: 2 })
  delivery._upload = async () => {}
  await delivery._evaluate(rec)
  assert.equal(posted[0].tokens.length, 99)

  // Listed recipient 10's own claim shows it caught up.
  claims[list[10]] = 2
  await delivery._evaluate(rec)
  assert.equal(posted.length, 2, 'a new hold')
  const listed = [...list.slice(0, 10), ...list.slice(11, 100)]
  assert.deepEqual(posted[1].tokens, listed.map(r => tokenOf(coreHex, r)).sort())
  const event = holds()[1]
  assert.deepEqual(event.recipients, listed)
  assert.deepEqual(event.unheld, [list[100]])
  // One unheld recipient catching up live frees no place but counts for Sent.
  claims[list[100]] = 2
  await delivery._evaluate(rec)
  assert.equal(holds()[2].unheld.length, 0)
  assert.deepEqual(holds()[2].recipients, listed)
})

test('over the cap: Sent covers only blocks every unheld recipient already has', async () => {
  const client = { hold: async () => {}, heldLength: () => 5 }
  const entry = fakeEntry()
  const { delivery, rec, list, claims } = setup({ entry, client, n: 100, length: 5 })
  delivery._upload = async () => {}
  // The unheld recipient's own claim shows the first 3 blocks.
  claims[list[99]] = 3
  await delivery._evaluate(rec)
  assert.equal(rec.sent, 3)
  claims[list[99]] = 5
  await delivery._evaluate(rec)
  assert.equal(rec.sent, 5)
})

test('over the cap: an unheld recipient behind the hold\'s start doesn\'t keep the link open', async () => {
  // A stand-in for BlindPeerClient.heldLength: the blind peer stores only
  // from the hold's start, so its contiguous length from block 0 stays 0.
  const blind = new Set()
  const client = { hold: async () => {}, heldLength: (core, from = 0) => { let end = from; while (blind.has(end)) end++; return end } }
  const entry = fakeEntry()
  const { delivery, rec, list, claims } = setup({ entry, client, n: 100, length: 3 })
  for (const r of list.slice(0, 99)) claims[r] = 2 // the listed hold 2 of 3
  let uploads = 0
  delivery._upload = async () => { uploads++; blind.add(2) }
  await delivery._evaluate(rec)
  assert.equal(rec.start, 2)
  await delivery._evaluate(rec)
  assert.equal(rec.uploaded, 3, 'the blind peer holds all the hold covers')
  assert.equal(rec.sent, 0, 'still Sending…: the unheld recipient has nothing')
  const before = uploads
  await delivery._evaluate(rec)
  assert.equal(uploads, before, 'nothing left to upload')
  // The link closes although Sent is short of the length.
  delivery.records.set(rec.core, rec)
  let closed = false
  delivery.links.set('c', { link: { close: async () => { closed = true } }, cores: new Set([rec.core]), idleSince: 0 })
  delivery.linkLingerMs = 0
  delivery._closeIdleLinks()
  delivery._closeIdleLinks()
  assert.equal(closed, true)
})

test('a record saved before `uploaded` existed still closes its link once Sent', async () => {
  const client = { hold: async () => {}, heldLength: () => 0 }
  const entry = fakeEntry()
  const { delivery, rec } = setup({ entry, client, n: 1, length: 2 })
  rec.registered = true
  rec.dirty = false
  rec.sent = 2
  delete rec.uploaded
  delivery.records.set(rec.core, rec)
  let closed = false
  delivery.links.set('c', { link: { close: async () => { closed = true } }, cores: new Set([rec.core]), idleSince: 0 })
  delivery.linkLingerMs = 0
  delivery._closeIdleLinks()
  delivery._closeIdleLinks()
  assert.equal(closed, true)
})

test('real server: holds for 98, 99, 100 and 128 recipients are accepted with at most 99 tokens; a freed place moves to the unheld, keeping acks', async t => {
  const bp = await startRealBlindPeer(t)
  for (const n of [98, 99, 100, 128]) {
    const w = await writerCore(t, 3)
    const client = new BlindPeerClient(bp.transport())
    const entry = { core: w.core }
    const { delivery, rec, list, claims, holds } = setup({ entry, client, n, length: 3 })
    t.after(() => delivery.close())

    await delivery._evaluate(rec)
    const accepted = bp.requests.filter(r => r.route === 'v3/blind/hold' && r.request && r.request.core === w.key)
    assert.equal(accepted.length, 1, n + ': one hold')
    assert.equal(accepted[0].status, 200, n + ': accepted')
    const record = await bp.api.state.get('h', w.key)
    const listed = list.slice(0, 99)
    assert.deepEqual(record.tokens, listed.map(r => tokenOf(w.key, r)).sort(), n + ': the first 99 registered')
    assert.deepEqual(holds()[0].unheld, list.slice(99))
    // The core reached the blind peer over the real link.
    await until(async () => (await bp.storedBlocks(w.key)) === 3, 8000)
    await until(async () => { await delivery._evaluate(rec); return rec.uploaded === 3 }, 8000)
    assert.equal(rec.sent, n <= 99 ? 3 : 0, n + ': Sent only when every recipient is listed')

    if (n <= 99) continue
    // A listed recipient acks at the blind peer while another is released by
    // its claim: the next hold lists an unheld one, and the ack survives.
    const acker = list[0]
    const ackTk = ackToken(alice, acker, w.core.key)
    await bp.post('v3/blind/ack', { v: 1, core: w.key, length: 2, token: hex(ackTk) })
    claims[list[5]] = 3
    await delivery._evaluate(rec)
    const after = await bp.api.state.get('h', w.key)
    assert.equal(after.tokens.length, 99)
    assert.ok(after.tokens.includes(tokenOf(w.key, list[99])), n + ': the first unheld is listed now')
    assert.ok(!after.tokens.includes(tokenOf(w.key, list[5])), n + ': the released one is not')
    assert.equal(after.acks[tokenOf(w.key, acker)], 2, n + ': the kept recipient\'s ack carried over')
    assert.deepEqual(holds()[1].unheld, list.slice(100))
    await delivery.close()
  }
  assert.ok(bp.requests.filter(r => r.route === 'v3/blind/hold').every(r => r.status === 200), 'every hold was accepted')
})

test('real server: an unheld recipient behind the hold\'s start doesn\'t stop the upload counting as done', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 3)
  const client = new BlindPeerClient(bp.transport())
  const { delivery, rec, list, claims } = setup({ entry: { core: w.core }, client, n: 100, length: 3 })
  t.after(() => delivery.close())
  for (const r of list.slice(0, 99)) claims[r] = 2 // the listed hold 2 of 3; the unheld one nothing
  await delivery._evaluate(rec)
  assert.equal((await bp.api.state.get('h', w.key)).start, 2)
  await until(async () => (await bp.storedBlocks(w.key)) === 1, 8000)
  await until(async () => { await delivery._evaluate(rec); return rec.uploaded === 3 }, 8000)
  assert.equal(rec.sent, 0, 'still Sending…: the unheld recipient has nothing')
})
