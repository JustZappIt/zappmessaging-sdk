'use strict'

/**
 * M8: the abuse controls of plan (g) on the real blind peer. Writer and
 * session keys are free to mint (re-audit N9), so every test uses fresh ones
 * from one host, over direct connections.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const hold = require('../lib/v3/hold')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { until, sleep } = require('./helpers/blind-peer-net')
const { DAY, writerCore, signed, upload, phone, mirrored, blocksHeld, ackOf, arrived } = require('./helpers/blind-api-fixtures')

const token = () => crypto.randomBytes(32)
const KB = 1000

test('per-host byte cap: a host over its daily bytes is cut off and refused; other hosts and exempt hosts are not', async t => {
  const bp = await startRealBlindPeer(t, { api: { hostDailyBytes: 120 * KB, hostCaps: { '10.0.0.99': 10 * 1000 * KB } } })
  const flooder = phone(t, bp.network, bp.blindPeer, { host: '10.0.0.66' })
  for (let i = 0; i < 4; i++) {
    const core = flooder.store.get({ name: 'flood-' + i })
    await core.ready()
    await core.append([crypto.randomBytes(30 * KB), crypto.randomBytes(30 * KB)])
    await flooder.register(core).catch(() => {})
  }
  await until(() => bp.api.metrics().counters.hostCapDrops > 0)
  assert.ok(bp.api.peer.hostBytes('10.0.0.66') >= 120 * KB)

  // Its next registration, by any key, is refused.
  const late = await writerCore(t, 1)
  await bp.post('v3/blind/hold', await signed(bp, late.core, { tokens: [token()] }))
  await assert.rejects(upload(bp, late.core, { host: '10.0.0.66' }), e => /host-cap/.test(e.cause && e.cause.message))

  // Another phone, on another address, is unaffected.
  const friend = phone(t, bp.network, bp.blindPeer, { host: '10.0.0.7' })
  const dm = friend.store.get({ name: 'dm' })
  await dm.append([crypto.randomBytes(30 * KB), crypto.randomBytes(30 * KB)])
  await friend.register(dm)
  await mirrored(bp.blindPeer, dm)

  // The relay has its own, larger cap, and carries held cores only.
  const big = await writerCore(t, 8, 30 * KB)
  await bp.post('v3/blind/hold', await signed(bp, big.core, { tokens: [token()] }))
  await upload(bp, big.core, { host: '10.0.0.99' })
  await until(async () => (await blocksHeld(bp.blindPeer, big.core.key)).held.length === 8)
  const relay = await bp.connect({ keyPair: crypto.keyPair(), host: '10.0.0.99' })
  const v2 = crypto.randomBytes(32)
  await assert.rejects(relay.addCore(v2), e => /no-hold/.test(e.cause && e.cause.message))
  assert.equal(await bp.blindPeer.db.getCoreRecord(v2), null, 'no v2 record through the relay')
})

test('fill test: a flood of fresh keys from one host never evicts a legitimate held core; the largest recent writers go first', async t => {
  const bp = await startRealBlindPeer(t, { blindPeer: { maxBytes: 400 * KB }, api: { hostDailyBytes: 100 * 1000 * KB } })
  const legit = await writerCore(t, 4, 25 * KB)
  const a = token()
  await bp.post('v3/blind/hold', await signed(bp, legit.core, { tokens: [a] }))
  await upload(bp, legit.core, { host: '10.0.0.7' })
  await until(async () => (await blocksHeld(bp.blindPeer, legit.core.key)).held.length === 4)
  await arrived(bp, legit.key, 4)

  // A day later, the flood: fresh v2 cores and fresh held v3 cores.
  bp.clock.offset += 2 * DAY
  const flooder = phone(t, bp.network, bp.blindPeer, { host: '10.0.0.66' })
  const junk = []
  for (let i = 0; i < 6; i++) {
    const core = flooder.store.get({ name: 'junk-' + i })
    await core.ready()
    await core.append([crypto.randomBytes(50 * KB), crypto.randomBytes(50 * KB)])
    await flooder.register(core)
    junk.push(core)
  }
  for (let i = 0; i < 2; i++) {
    const w = await writerCore(t, 2, 50 * KB)
    await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [token()] }))
    await upload(bp, w.core, { host: '10.0.0.66' })
  }
  await until(async () => {
    await bp.blindPeer.flush()
    return bp.api.metrics().counters.evicted > 0 && bp.blindPeer.db.digest.bytesAllocated <= 400 * KB
  }, 15000)
  assert.deepEqual((await blocksHeld(bp.blindPeer, legit.core.key)).held, [0, 1, 2, 3], 'the held core is intact')
  assert.ok(await bp.api.state.get('h', legit.key))
  let cleared = 0
  for (const core of junk) if ((await blocksHeld(bp.blindPeer, core.key)).held.length === 0) cleared++
  assert.ok(cleared > 0, 'the flood paid for its own storage')
})

test('fill test through the relay: the relay\'s own traffic does not make its users\' held cores the largest writers', async t => {
  const RELAY = '10.0.0.9'
  const bp = await startRealBlindPeer(t, { api: { hostDailyBytes: 100 * 1000 * KB, hostCaps: { [RELAY]: 10 * 1000 * 1000 * KB } } })
  // Earlier relay traffic, already delivered and purged: it still counts
  // toward the relay's bytes for the day.
  const earlier = await writerCore(t, 9, 100 * KB)
  const e = token()
  await bp.post('v3/blind/hold', await signed(bp, earlier.core, { tokens: [e] }))
  await upload(bp, earlier.core, { host: RELAY })
  await until(async () => (await blocksHeld(bp.blindPeer, earlier.core.key)).held.length === 9)
  await bp.post('v3/blind/ack', ackOf(earlier.core, 9, e))
  await until(async () => (await bp.blindPeer.db.getCoreRecord(earlier.core.key)) === null)

  const legit = await writerCore(t, 4, 25 * KB)
  await bp.post('v3/blind/hold', await signed(bp, legit.core, { tokens: [token()] }))
  await upload(bp, legit.core, { host: RELAY })
  await until(async () => (await blocksHeld(bp.blindPeer, legit.core.key)).held.length === 4)

  // Storage pressure from a direct flood.
  bp.blindPeer.maxBytes = 400 * KB
  const flooder = phone(t, bp.network, bp.blindPeer, { host: '10.0.0.66' })
  for (let i = 0; i < 6; i++) {
    const core = flooder.store.get({ name: 'junk-' + i })
    await core.ready()
    await core.append([crypto.randomBytes(50 * KB), crypto.randomBytes(50 * KB)])
    await flooder.register(core)
  }
  await until(async () => {
    await bp.blindPeer.flush()
    return bp.api.metrics().counters.evicted > 0 && bp.blindPeer.db.digest.bytesAllocated <= 400 * KB
  }, 15000)
  assert.equal(bp.api.metrics().counters.evictedHeld || 0, 0)
  assert.deepEqual((await blocksHeld(bp.blindPeer, legit.core.key)).held, [0, 1, 2, 3], 'the held core is intact')
  assert.ok(await bp.api.state.get('h', legit.key))
})

test('eviction of a held core leaves a stub, so its hold must be renewed', async t => {
  const bp = await startRealBlindPeer(t, { blindPeer: { maxBytes: 100 * KB } })
  const w = await writerCore(t, 4, 50 * KB)
  const first = await signed(bp, w.core, { tokens: [token()] })
  await bp.post('v3/blind/hold', first)
  await upload(bp, w.core)
  await until(async () => {
    await bp.blindPeer.flush()
    return bp.api.metrics().counters.evictedHeld > 0
  })
  // evicted() writes the stub first, then drops the hold: wait for both.
  await until(async () => (await bp.api.state.get('s', w.key)) !== null && (await bp.api.state.get('h', w.key)) === null)
  assert.equal(bp.api.holds.held.has(w.key), false)
  await assert.rejects(bp.post('v3/blind/hold', first), e => /replayed/.test(e.message))
})

test('v2 path without a hold: each new record costs its host, so one host can\'t mint records without limit', async t => {
  const bp = await startRealBlindPeer(t, { api: { hostDailyBytes: 200 * KB, newRecordBytes: 64 * KB } })
  const link = await bp.connect({ keyPair: crypto.keyPair(), host: '10.0.0.5' })
  const keys = []
  for (let i = 0; i < 4; i++) {
    keys.push(crypto.randomBytes(32))
    await link.addCore(keys[i])
  }
  await assert.rejects(link.addCore(crypto.randomBytes(32)), e => /host-cap/.test(e.cause && e.cause.message))
  assert.equal(await bp.blindPeer.db.getCoreRecord(keys[3]) !== null, true)
  // Another host is unaffected, and re-registering a known core costs nothing.
  const other = await bp.connect({ keyPair: crypto.keyPair(), host: '10.0.0.6' })
  await other.addCore(keys[0])
  await other.addCore(keys[0])
  await other.addCore(crypto.randomBytes(32))
  assert.equal(bp.api.peer.hostBytes('10.0.0.6'), 64 * KB)
})

test('SR: v2 records through the relay can\'t use up its cap and cut off its users\' held cores', async t => {
  const RELAY = '10.0.0.9'
  const bp = await startRealBlindPeer(t, { api: { newRecordBytes: 64 * KB, hostDailyBytes: 256 * KB, hostCaps: { [RELAY]: 256 * KB } } })
  // One relay client tries to mint v2 records (tiny add-core messages) to
  // spend the relay's cap: the web registers held cores only, so they are
  // refused and cost the relay nothing.
  const attacker = await bp.connect({ keyPair: crypto.keyPair(), host: RELAY })
  for (let i = 0; i < 5; i++) await assert.rejects(attacker.addCore(crypto.randomBytes(32)), e => /no-hold/.test(e.cause && e.cause.message))
  assert.equal(bp.api.peer.hostBytes(RELAY), 0)

  // A web writer behind the same relay still gets its held core mirrored,
  // blocks and all, past the cap.
  const legit = await writerCore(t, 4, 100 * KB)
  await bp.post('v3/blind/hold', await signed(bp, legit.core, { tokens: [token()] }))
  await upload(bp, legit.core, { host: RELAY })
  await until(async () => (await blocksHeld(bp.blindPeer, legit.core.key)).held.length === 4)
  assert.equal(bp.api.metrics().counters.hostCapDrops || 0, 0, 'no relay stream was cut')
  // A direct host keeps its cap on held cores too.
  const direct = await writerCore(t, 1)
  await bp.post('v3/blind/hold', await signed(bp, direct.core, { tokens: [token()] }))
  const flood = await bp.connect({ keyPair: crypto.keyPair(), host: '10.0.0.66' })
  for (let i = 0; i < 4; i++) await flood.addCore(crypto.randomBytes(32)).catch(() => {})
  await assert.rejects(upload(bp, direct.core, { host: '10.0.0.66' }), e => /host-cap/.test(e.cause && e.cause.message))
})

test('planted history: new records under a victim referrer are rate limited per session key and per referrer, and still mirrored', async t => {
  const bp = await startRealBlindPeer(t, { api: { referrerAddsPerKeyPerHour: 3, referrerAddsPerReferrerPerHour: 5 } })
  const victim = crypto.keyPair().publicKey
  const underVictim = async cores => {
    await sleep(300)
    await bp.blindPeer.flush()
    let n = 0
    for (const core of cores) {
      const record = await bp.blindPeer.db.getCoreRecord(core.key)
      assert.ok(record, 'every core is mirrored')
      if (record.referrer && b4a.equals(record.referrer, victim)) n++
    }
    return n
  }
  const mallory = phone(t, bp.network, bp.blindPeer)
  const planted = []
  for (let i = 0; i < 5; i++) {
    const core = mallory.store.get({ name: 'plant-' + i })
    await core.ready()
    await core.append(b4a.from('fake old message ' + i))
    await mallory.register(core, { referrer: victim })
    planted.push(core)
  }
  await until(async () => { await bp.blindPeer.flush(); return !!(await bp.blindPeer.db.getCoreRecord(planted[4].key)) })
  assert.equal(await underVictim(planted), 3, 'one session key gets its hourly allowance')

  // Fresh session keys share the victim's allowance.
  for (let i = 0; i < 4; i++) {
    const other = phone(t, bp.network, bp.blindPeer)
    const core = other.store.get({ name: 'plant' })
    await core.ready()
    await core.append(b4a.from('x'))
    await other.register(core, { referrer: victim })
    planted.push(core)
  }
  await until(async () => { await bp.blindPeer.flush(); return !!(await bp.blindPeer.db.getCoreRecord(planted[8].key)) })
  assert.equal(await underVictim(planted), 5)
  assert.ok(bp.api.metrics().counters.referrerStripped >= 4)

  // Re-registering a known core (every phone does, on every connect) is never limited.
  const before = bp.api.metrics().counters.referrerStripped
  await mallory.register(planted[0], { referrer: victim })
  await sleep(300)
  assert.equal(bp.api.metrics().counters.referrerStripped, before)
})

test('quotas and rate limits: held cores, holds per core, acks per token', async t => {
  const bp = await startRealBlindPeer(t, { api: { maxHeldCores: 2, holdsPerCorePerMinute: 3, acksPerTokenPerMinute: 2 } })
  const cores = [await writerCore(t, 1), await writerCore(t, 1), await writerCore(t, 1)]
  const a = token()
  await bp.post('v3/blind/hold', await signed(bp, cores[0].core, { tokens: [a] }))
  await bp.post('v3/blind/hold', await signed(bp, cores[1].core, { tokens: [a] }))
  await assert.rejects(bp.post('v3/blind/hold', await signed(bp, cores[2].core, { tokens: [a] })), e => e.status === 503)
  // A held core can still replace its hold.
  await bp.post('v3/blind/hold', await signed(bp, cores[0].core, { tokens: [a], seq: bp.clock.now() + 1 }))
  await bp.post('v3/blind/hold', await signed(bp, cores[0].core, { tokens: [a], seq: bp.clock.now() + 2 }))
  await assert.rejects(bp.post('v3/blind/hold', await signed(bp, cores[0].core, { tokens: [a], seq: bp.clock.now() + 3 })), e => e.status === 429)

  await bp.post('v3/blind/ack', ackOf(cores[1].core, 0, a))
  await bp.post('v3/blind/ack', ackOf(cores[1].core, 0, a))
  await assert.rejects(bp.post('v3/blind/ack', ackOf(cores[1].core, 0, a)), e => e.status === 429)
})

test('a stranger who knows the core key can\'t spend the writer\'s or the recipients\' per-core allowance', async t => {
  const bp = await startRealBlindPeer(t, { api: { holdsPerCorePerMinute: 2, acksPerCorePerMinute: 2 } })
  const w = await writerCore(t, 1)
  const a = token()
  for (let i = 0; i < 4; i++) {
    const forged = { ...(await signed(bp, w.core, { tokens: [a], seq: bp.clock.now() + i })), start: 1 }
    await assert.rejects(bp.post('v3/blind/hold', forged), e => e.status === 403 && /signature/.test(e.message))
  }
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [a], seq: bp.clock.now() + 10 }))
  for (let i = 0; i < 4; i++) {
    await assert.rejects(bp.post('v3/blind/ack', ackOf(w.core, 1, token())), e => e.status === 403)
  }
  await bp.post('v3/blind/ack', ackOf(w.core, 0, a))
})

test('a hold whose core never sends a block is purged after the idle window', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 1)
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [token()] }))
  await bp.api.sweep()
  assert.ok(await bp.api.state.get('h', w.key), 'still inside the idle window')
  bp.clock.offset += bp.api.config.idleHoldMs + 1000
  await bp.api.sweep()
  assert.equal(await bp.api.state.get('h', w.key), null)
  assert.ok(await bp.api.state.get('s', w.key))
  assert.ok(bp.api.metrics().counters['purged.idle'] >= 1)
})

test('stubs: expire after 30 days; over the cap, only those past the ts window are dropped', async t => {
  const bp = await startRealBlindPeer(t, { api: { maxStubs: 2 } })
  for (let i = 0; i < 4; i++) {
    const w = await writerCore(t, 1)
    await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [] }))
  }
  await bp.api.sweep()
  assert.equal(bp.api.metrics().gauges.stubs, 4, 'fresh stubs still guard the ts window')
  bp.clock.offset += 2 * hold.HOLD_MAX_AGE_MS + 1000
  await bp.api.sweep()
  assert.equal(bp.api.metrics().gauges.stubs, 2)
  bp.clock.offset += 30 * DAY
  await bp.api.sweep()
  assert.equal(bp.api.metrics().gauges.stubs, 0)
})
