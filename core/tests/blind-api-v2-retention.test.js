'use strict'

/**
 * M8: v2 retention on the real blind peer, driven by the blind-peering client
 * the phones ship (plan b3, D12, l scenario 7, T-7). Time is compressed by
 * moving the API's clock; the code paths are the same.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { until, sleep } = require('./helpers/blind-peer-net')
const { DAY, hex, phone, mirrored, blocksHeld: heldOf, arrived } = require('./helpers/blind-api-fixtures')

const blocksHeld = (blindPeer, core) => heldOf(blindPeer, core.key)

/**
 * A blind peer that already held Alice's DM to M (three blocks, referrer M)
 * before M8 was deployed; the API attaches with the v2 sweep starting
 * `sweepAfter` after the deploy.
 */
async function deployedOver (t, { sweepAfter = 10 * DAY } = {}) {
  const m = crypto.keyPair()
  let alice = null
  let dm = null
  const deployAt = Date.now()
  const bp = await startRealBlindPeer(t, {
    api: { v2SweepFrom: deployAt + sweepAfter },
    async beforeAttach ({ network, blindPeer }) {
      alice = phone(t, network, blindPeer)
      dm = alice.store.get({ name: 'dm-to-m' })
      await dm.append([b4a.from('one'), b4a.from('two'), b4a.from('three')])
      await alice.register(dm, { referrer: m.publicKey })
      await mirrored(blindPeer, dm)
    }
  })
  return { bp, m, alice, dm }
}

test('v2: nothing is swept before the configured start, however old the blocks', async t => {
  const { bp, dm } = await deployedOver(t, { sweepAfter: 60 * DAY })
  bp.clock.offset += 45 * DAY
  await bp.api.sweep()
  assert.deepEqual((await blocksHeld(bp.blindPeer, dm)).held, [0, 1, 2])
  const record = await bp.blindPeer.db.getCoreRecord(dm.key)
  assert.ok(record.referrer, 'the referrer stays while the sweep waits (D12)')
})

async function referring (blindPeer, identity) {
  const found = []
  const range = { gte: { referrer: identity }, lte: { referrer: identity } }
  for await (const r of blindPeer.db.find('@blind-peer/cores-by-referrer', range)) found.push(r)
  return found
}

test('v2: blocks held at deploy go 30 days after it; the referrer goes with the last block (tombstone)', async t => {
  const { bp, dm, m } = await deployedOver(t, { sweepAfter: 10 * DAY })
  assert.ok(await bp.api.state.getMeta('deployedAt'))
  assert.equal((await referring(bp.blindPeer, m.publicKey)).length, 1, 'the referrer index lists M\'s core')
  bp.clock.offset += 20 * DAY
  await bp.api.sweep()
  assert.deepEqual((await blocksHeld(bp.blindPeer, dm)).held, [0, 1, 2], 'past the sweep start, but not 30 days old')

  bp.clock.offset += 11 * DAY
  await bp.api.sweep()
  const record = await bp.blindPeer.db.getCoreRecord(dm.key)
  assert.ok(record, 'a tombstone keeps the record')
  assert.equal(record.referrer, null, 'the referrer went with the last block')
  assert.equal(record.blocksCleared, 3)
  assert.equal(record.bytesAllocated, 0)
  assert.equal((await blocksHeld(bp.blindPeer, dm)).length, 0, 'storage, tree included, is purged')
  assert.ok(await bp.api.state.get('t', hex(dm.key)))
  // Nothing in the referrer index points at M any more (the H4 listing's input).
  assert.equal((await referring(bp.blindPeer, m.publicKey)).length, 0)
})

test('v2: a record that never gets a block becomes a tombstone after 30 days and goes 30 days after its last registration', async t => {
  const bp = await startRealBlindPeer(t, { api: { v2SweepFrom: Date.now() } })
  const link = await bp.connect({ keyPair: crypto.keyPair() })
  const empty = crypto.randomBytes(32)
  await link.addCore(empty)
  bp.clock.offset += 20 * DAY
  await bp.api.sweep()
  assert.ok(await bp.blindPeer.db.getCoreRecord(empty), 'younger than 30 days: kept')
  assert.equal(await bp.api.state.get('t', hex(empty)), null)
  bp.clock.offset += 11 * DAY
  await bp.api.sweep()
  assert.ok(await bp.api.state.get('t', hex(empty)), 'a tombstone')
  await bp.api.sweep()
  assert.equal(await bp.blindPeer.db.getCoreRecord(empty), null, 'gone: last registered 31 days ago')
  assert.equal(await bp.api.state.get('t', hex(empty)), null)
})

test('T-7: a tombstone stops a full re-upload; the new blocks age out on their own; an expired tombstone means a full re-upload', async t => {
  const { bp, dm, alice } = await deployedOver(t, { sweepAfter: 0 })
  bp.clock.offset += 31 * DAY
  await bp.api.sweep()
  assert.equal((await bp.blindPeer.db.getCoreRecord(dm.key)).blocksCleared, 3)

  // The phone comes back with two new blocks and re-registers everything.
  await dm.append([b4a.from('four'), b4a.from('five')])
  await alice.register(dm, { referrer: crypto.keyPair().publicKey })
  await until(async () => (await blocksHeld(bp.blindPeer, dm)).held.length === 2)
  await sleep(300)
  assert.deepEqual((await blocksHeld(bp.blindPeer, dm)).held, [3, 4], 'only the new blocks were uploaded')
  assert.equal((await bp.blindPeer.db.getCoreRecord(dm.key)).referrer, null, 're-registering does not bring a referrer back')
  await bp.api.flush()
  await bp.api.sweep()
  assert.equal(await bp.api.state.get('t', hex(dm.key)), null, 'it holds blocks again: no longer a tombstone')

  // 31 days later the new blocks are gone too, and it is a tombstone again.
  bp.clock.offset += 31 * DAY
  await bp.api.sweep()
  assert.equal((await bp.blindPeer.db.getCoreRecord(dm.key)).blocksCleared, 5)
  assert.ok(await bp.api.state.get('t', hex(dm.key)))

  // 30 days with no registration: the tombstone itself goes.
  bp.clock.offset += 31 * DAY
  await bp.api.sweep()
  assert.equal(await bp.blindPeer.db.getCoreRecord(dm.key), null)
  assert.equal(await bp.api.state.get('t', hex(dm.key)), null)

  // A phone that returns after that uploads its core again; those blocks are
  // new arrivals and age out 30 days later (b3: stated plainly).
  await alice.register(dm)
  await until(async () => (await blocksHeld(bp.blindPeer, dm)).held.length === 5)
  await arrived(bp, dm.key, 5)
  bp.clock.offset += 31 * DAY
  await bp.api.sweep()
  assert.equal((await blocksHeld(bp.blindPeer, dm)).held.length, 0)
})

test('v2: each block ages from its own arrival, so a busy chat keeps only its last 30 days', async t => {
  const { bp, dm, alice } = await deployedOver(t, { sweepAfter: 0 })
  bp.clock.offset += 15 * DAY
  await dm.append([b4a.from('four'), b4a.from('five')])
  await alice.register(dm)
  await until(async () => (await blocksHeld(bp.blindPeer, dm)).held.length === 5)
  await bp.api.flush()
  bp.clock.offset += 16 * DAY
  await bp.api.sweep()
  assert.deepEqual((await blocksHeld(bp.blindPeer, dm)).held, [3, 4])
  const record = await bp.blindPeer.db.getCoreRecord(dm.key)
  assert.equal(record.blocksCleared, 3)
  assert.ok(record.referrer, 'the referrer stays while the core still holds blocks')
})

test('v2 phones are unchanged with the API attached: mirroring and offline delivery work', async t => {
  const bp = await startRealBlindPeer(t)
  const alice = phone(t, bp.network, bp.blindPeer)
  const m = crypto.keyPair()
  const dm = alice.store.get({ name: 'dm' })
  await dm.append([b4a.from('a'), b4a.from('b')])
  const peering = await alice.register(dm, { referrer: m.publicKey })
  await mirrored(bp.blindPeer, dm)
  await peering.close()
  const mPhone = phone(t, bp.network, bp.blindPeer)
  const copy = mPhone.store.get({ key: dm.key })
  await mPhone.register(copy)
  await until(async () => { await copy.update({ wait: true }); return copy.length === 2 })
  assert.equal(b4a.toString(await copy.get(1)), 'b')
  const record = await bp.blindPeer.db.getCoreRecord(dm.key)
  assert.ok(b4a.equals(record.referrer, m.publicKey))
})

test('SR (b3): before the v2 sweep starts, arrival times older than 30 days are merged, not kept as a timeline', async t => {
  const { bp, dm } = await deployedOver(t, { sweepAfter: 90 * DAY })
  const key = hex(dm.key)
  const t0 = bp.clock.now()
  // Hourly growth, as a busy DM leaves it.
  await bp.api.state.put('a', key, { cp: [[1, t0], [2, t0 + 3600000], [3, t0 + 7200000]] })
  bp.clock.offset += 29 * DAY
  await bp.api.sweep()
  assert.equal((await bp.api.state.get('a', key)).cp.length, 3, 'younger than 30 days: kept as they are')
  bp.clock.offset += 2 * DAY
  await bp.api.sweep()
  assert.deepEqual((await bp.api.state.get('a', key)).cp, [[3, t0 + 7200000]])
  assert.deepEqual((await blocksHeld(bp.blindPeer, dm)).held, [0, 1, 2], 'nothing swept before the start')
})

test('v2: blocks the blind peer has not written to its record yet are not swept with the aged ones', async t => {
  const { bp, dm, alice } = await deployedOver(t, { sweepAfter: 0 })
  bp.clock.offset += 15 * DAY
  // The blind peer writes a grown core's record just after the blocks land
  // (its flush); the sweep runs in that moment.
  const flush = bp.blindPeer.flush
  bp.blindPeer.flush = async () => {}
  t.after(() => { bp.blindPeer.flush = flush })
  await dm.append([b4a.from('four'), b4a.from('five')])
  await alice.register(dm)
  await until(async () => (await blocksHeld(bp.blindPeer, dm)).held.length === 5)
  await bp.api.flush()
  bp.clock.offset += 16 * DAY
  assert.equal((await bp.blindPeer.db.getCoreRecord(dm.key)).length, 3, 'the record still has the old length')
  await bp.api.sweep()
  assert.deepEqual((await blocksHeld(bp.blindPeer, dm)).held, [3, 4])
  const record = await bp.blindPeer.db.getCoreRecord(dm.key)
  assert.equal(record.blocksCleared, 3)
  assert.equal(await bp.api.state.get('t', hex(dm.key)), null, 'not a tombstone')
})
