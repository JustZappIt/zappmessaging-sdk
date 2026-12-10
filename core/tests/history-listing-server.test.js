'use strict'

/**
 * M9: the signed history listing on the real blind peer (plan c H4, g, h,
 * l scenarios 1 and 12). Only the identity's owner can list its cores; a
 * forged, replayed, stale or other user's request learns nothing; at most
 * 200 cores; tombstoned and aged blocks follow the 30-day sweep.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const history = require('../lib/v3/history')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { until } = require('./helpers/blind-peer-net')
const { DAY, phone, mirrored, arrived, blocksHeld } = require('./helpers/blind-api-fixtures')
const { hex, request, post, listAll, plant } = require('./helpers/history-fixtures')

/** Alice's and Bob's phones each wrote a DM to M; Bob also one to B. */
async function withPhones (t, opts = {}) {
  const bp = await startRealBlindPeer(t, opts)
  const m = crypto.keyPair()
  const b = crypto.keyPair()
  const alice = phone(t, bp.network, bp.blindPeer)
  const bob = phone(t, bp.network, bp.blindPeer)
  const toM = alice.store.get({ name: 'dm-alice-m' })
  await toM.append([b4a.from('one'), b4a.from('two'), b4a.from('three')])
  await alice.register(toM, { referrer: m.publicKey })
  const toB = bob.store.get({ name: 'dm-bob-b' })
  await toB.append([b4a.from('x')])
  await bob.register(toB, { referrer: b.publicKey })
  await mirrored(bp.blindPeer, toM)
  await mirrored(bp.blindPeer, toB)
  return { bp, m, b, alice, bob, toM, toB }
}

test('H4: the owner lists its own cores, and nobody else can', async t => {
  const { bp, m, b, toM, toB } = await withPhones(t)
  const own = await listAll(bp, m)
  assert.deepEqual(own.cores, [{ key: hex(toM.key), length: 3, blocksCleared: 0 }])
  assert.equal(own.truncated, false)
  assert.deepEqual((await listAll(bp, b)).cores.map(c => c.key), [hex(toB.key)], 'B sees only its own')

  // B asks for M's listing: it can't sign as M.
  const forged = request(bp, b)
  forged.identity = hex(m.publicKey)
  assert.equal((await post(bp, forged)).status, 403)
  // Neither can a stranger reuse M's signature on another cursor.
  const real = request(bp, m)
  const moved = { ...real, cursor: hex(crypto.randomBytes(32)) }
  assert.equal((await post(bp, moved)).status, 403)
  // A signature over the same fields under another prefix (the mailbox's) fails here.
  const other = request(bp, m)
  const bytes = b4a.concat([b4a.from('zapp-mailbox-auth:v3'), history.requestBytes(other).subarray(history.PREFIX.byteLength)])
  const sig = b4a.alloc(64)
  sodium.crypto_sign_detached(sig, bytes, m.secretKey)
  assert.equal((await post(bp, { ...other, sig: hex(sig) })).status, 403)
  // An identity with nothing referring to it gets an empty listing, the
  // same answer as one whose cores all aged out.
  assert.deepEqual((await listAll(bp, crypto.keyPair())).cores, [])
  assert.equal(bp.api.metrics().counters['historyRefused.bad-signature'], 3)
})

test('replay: an identical retry passes three times, then nothing; a reused nonce or stale request is refused', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const body = request(bp, m)
  for (let i = 0; i < 3; i++) assert.equal((await post(bp, body)).status, 200, 'retry ' + i)
  assert.equal((await post(bp, body)).status, 403, 'a fourth copy is a replay')

  const nonce = crypto.randomBytes(16)
  assert.equal((await post(bp, request(bp, m, { nonce }))).status, 200)
  const again = request(bp, m, { nonce, cursor: hex(crypto.randomBytes(32)) })
  assert.equal((await post(bp, again)).status, 403, 'same nonce, different request')

  const stale = await post(bp, request(bp, m, { ts: bp.clock.now() - 6 * 60 * 1000 }))
  assert.equal(stale.status, 403)
  assert.match(stale.body.error, /stale/)
  assert.equal((await post(bp, request(bp, m, { ts: bp.clock.now() + 6 * 60 * 1000 }))).status, 403, 'from the future')

  // A request dated ahead stays valid after its first window: its nonce is
  // remembered for as long as its ts passes.
  const ahead = request(bp, m, { ts: bp.clock.now() + 4 * 60 * 1000 })
  assert.equal((await post(bp, ahead)).status, 200)
  bp.clock.offset += 6 * 60 * 1000
  assert.equal((await post(bp, ahead)).status, 200, 'second copy, inside its ts window')
  assert.equal((await post(bp, ahead)).status, 200, 'third copy')
  assert.equal((await post(bp, ahead)).status, 403, 'a fourth copy is still a replay')

  // Past the window a captured request is stale, whatever the nonce table forgot.
  const captured = request(bp, crypto.keyPair())
  bp.clock.offset += 6 * 60 * 1000
  assert.equal((await post(bp, captured)).status, 403)
})

test('rate limit: per identity, after the signature', async t => {
  const bp = await startRealBlindPeer(t, { api: { historyPerIdentityPerMinute: 3 } })
  const m = crypto.keyPair()
  for (let i = 0; i < 3; i++) assert.equal((await post(bp, request(bp, m))).status, 200)
  const limited = await post(bp, request(bp, m))
  assert.equal(limited.status, 429)
  // Someone else's forged requests don't spend M's allowance, and M's limit isn't anyone else's.
  const other = crypto.keyPair()
  assert.equal((await post(bp, request(bp, other))).status, 200)
  const forged = request(bp, other)
  forged.identity = hex(m.publicKey)
  assert.equal((await post(bp, forged)).status, 403)
  bp.clock.offset += 60 * 1000
  assert.equal((await post(bp, request(bp, m))).status, 200, 'refilled')
})

test('the 200 cap: newest and oldest halves, two pages, nothing ineligible', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const base = Date.now() - 100 * DAY
  const eligible = []
  for (let i = 0; i < 250; i++) {
    eligible.push({ key: await plant(bp.blindPeer, { referrer: m.publicKey, updated: base + i * 1000, length: 5, blocksCleared: i % 3 }), updated: base + i * 1000 })
  }
  // Never listed: nothing held, everything cleared, trusted-peer announced,
  // a v3 core the API holds, someone else's.
  const empty = await plant(bp.blindPeer, { referrer: m.publicKey, length: 0, updated: base + 1e9 })
  const cleared = await plant(bp.blindPeer, { referrer: m.publicKey, length: 4, blocksCleared: 4, updated: base + 1e9 })
  const announced = await plant(bp.blindPeer, { referrer: m.publicKey, announce: true, updated: base + 1e9 })
  const heldKey = await plant(bp.blindPeer, { referrer: m.publicKey, updated: base + 1e9 })
  bp.api.holds.held.set(heldKey, { budget: 0, limit: null, floor: 0 })
  await plant(bp.blindPeer, { referrer: crypto.keyPair().publicKey })

  const { cores, truncated, pages } = await listAll(bp, m)
  assert.equal(pages, 2)
  assert.equal(cores.length, 200)
  assert.equal(truncated, true)
  assert.equal(new Set(cores.map(c => c.key)).size, 200, 'no core twice across pages')
  assert.deepEqual(cores.map(c => c.key), [...cores.map(c => c.key)].sort(), 'key order')
  const byAge = eligible.map(e => e.key)
  const want = new Set([...byAge.slice(0, 100), ...byAge.slice(150)])
  assert.ok(cores.every(c => want.has(c.key)), 'the oldest 100 and the newest 100')
  for (const key of [empty, cleared, announced, heldKey]) assert.ok(!cores.some(c => c.key === key))
  const one = cores.find(c => c.key === byAge[2])
  assert.equal(one.blocksCleared, 2, 'each core says where its held blocks start')

  // A cursor past every key ends the listing.
  const last = await post(bp, request(bp, m, { cursor: 'f'.repeat(64) }))
  assert.deepEqual(last.body.cores, [])
  assert.equal(last.body.cursor, null)
})

test('the cap holds against a flood: planted cores crowd out at most the middle, and work stays bounded', async t => {
  const bp = await startRealBlindPeer(t, { api: { historyScanLimit: 60, historyMaxCores: 20, historyPageSize: 20 } })
  const m = crypto.keyPair()
  const base = Date.now() - 50 * DAY
  const real = []
  for (let i = 0; i < 15; i++) real.push(await plant(bp.blindPeer, { referrer: m.publicKey, updated: base + i }))
  // Exactly the cap and a complete scan: everything, not truncated.
  const before = await listAll(bp, m)
  assert.equal(before.cores.length, 15)
  assert.equal(before.truncated, false)
  // The flood: 100 newer records, half of them empty, past the scan limit.
  for (let i = 0; i < 100; i++) {
    await plant(bp.blindPeer, { referrer: m.publicKey, updated: base + DAY + i, length: i % 2 ? 1 : 0 })
  }
  const after = await listAll(bp, m)
  assert.equal(after.truncated, true)
  assert.equal(after.cores.length, 20)
  const oldest = real.slice(0, 10)
  assert.ok(oldest.every(k => after.cores.some(c => c.key === k)), 'the history older than the flood stays listed')
})

test('retention: aged blocks move blocksCleared; a tombstoned core leaves the listing (30-day sweep)', async t => {
  const m = crypto.keyPair()
  let alice = null
  let dm = null
  const bp = await startRealBlindPeer(t, {
    api: { v2SweepFrom: Date.now() },
    async beforeAttach ({ network, blindPeer }) {
      alice = phone(t, network, blindPeer)
      dm = alice.store.get({ name: 'dm-to-m' })
      await dm.append([b4a.from('one'), b4a.from('two'), b4a.from('three')])
      await alice.register(dm, { referrer: m.publicKey })
      await mirrored(blindPeer, dm)
    }
  })
  bp.clock.offset += 15 * DAY
  await dm.append([b4a.from('four'), b4a.from('five')])
  await alice.register(dm)
  await until(async () => (await blocksHeld(bp.blindPeer, dm.key)).held.length === 5)
  await arrived(bp, dm.key, 5)
  await mirrored(bp.blindPeer, dm)
  assert.deepEqual((await listAll(bp, m)).cores, [{ key: hex(dm.key), length: 5, blocksCleared: 0 }])

  bp.clock.offset += 16 * DAY
  await bp.api.sweep()
  assert.deepEqual((await listAll(bp, m)).cores, [{ key: hex(dm.key), length: 5, blocksCleared: 3 }], 'the first three aged out')

  bp.clock.offset += 15 * DAY
  await bp.api.sweep()
  assert.ok(await bp.blindPeer.db.getCoreRecord(dm.key), 'a tombstone record remains')
  assert.deepEqual((await listAll(bp, m)).cores, [], 'but it names no referrer, so the listing is empty')
})

test('malformed input never crashes the server, and nothing identifying is logged', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const good = request(bp, m)
  const values = [null, true, 0, -1, 1.5, 2 ** 60, '', 'zz', 'f'.repeat(63), 'F'.repeat(64), 'f'.repeat(64), 'f'.repeat(128), [], {}, [1], { a: 1 }]
  const fields = ['v', 'identity', 'ts', 'nonce', 'cursor', 'sig']
  let seed = 7
  const pick = list => list[(seed = (seed * 1103515245 + 12345) % 2147483648) % list.length]
  const statuses = new Set()
  for (let i = 0; i < 300; i++) {
    const body = { ...good }
    const n = 1 + (i % 3)
    for (let j = 0; j < n; j++) body[pick(fields)] = pick(values)
    if (i % 17 === 0) delete body[pick(fields)]
    const raw = i % 29 === 0
    const { status } = await post(bp, raw ? JSON.stringify(pick(values)) : body)
    // A mutation that changed nothing is the signed request itself.
    if (status === 200) assert.ok(!raw && fields.every(f => body[f] === good[f]), 'only the unchanged request passes')
    else statuses.add(status)
  }
  for (const raw of ['', '{', '[]', '"x"', 'null', '{"v":1,"identity":' + '1'.repeat(5000) + '}']) statuses.add((await post(bp, raw)).status)
  assert.ok([...statuses].every(s => [400, 403].includes(s)), 'only refusals: ' + [...statuses].join(','))
  assert.equal((await post(bp, request(bp, m))).status, 200, 'still serving')

  bp.api.logMetrics()
  const logged = bp.lines.join('\n') + JSON.stringify(bp.api.metrics())
  assert.ok(!logged.includes(hex(m.publicKey)))
  assert.ok(!logged.includes(good.nonce))
  assert.ok((bp.api.metrics().counters['historyRefused.malformed'] || 0) > 0)
})

test('memory is bounded: the nonce table and the limiter keep their ceilings against minted identities', async t => {
  const bp = await startRealBlindPeer(t, { api: { historyMaxNonces: 50, maxRequestsPerMinute: 100000 } })
  const service = bp.api.history
  for (let i = 0; i < 120; i++) await service.list(request(bp, crypto.keyPair()))
  assert.ok(service.nonces.size <= 50)
  assert.ok(service.limiter.size <= 50000)
})

test('CORS: the web origin may call the listing; preflight answered', async t => {
  const bp = await startRealBlindPeer(t)
  const pre = await fetch(bp.base + history.PATH, { method: 'OPTIONS', headers: { origin: 'https://app.example' } })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://app.example')
  const evil = await fetch(bp.base + history.PATH, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify(request(bp, crypto.keyPair())) })
  assert.equal(evil.status, 403)
})
