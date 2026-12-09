'use strict'

/**
 * M8: the v3 blind-peer API against the real blind peer (server/, blind-peer
 * 3.12.2 with the inert wakeup), over real HTTP and real Noise links; only
 * the DHT is faked. Plan b2 points 7-10, b3, l scenario 6 and T-15.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const hold = require('../lib/v3/hold')
const { stampHold } = require('../lib/v3/pow')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { until, sleep } = require('./helpers/blind-peer-net')

const DAY = 24 * 60 * 60 * 1000
const hex = b => b4a.toString(b, 'hex')
const token = () => crypto.randomBytes(32)
const th = t => hex(require('../lib/v3/ack-tokens').tokenHash(t))

async function writerCore (t, blocks = 3, size = 100) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-m8-w-'))
  const store = new Corestore(dir)
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const core = store.get({ name: 'writer' })
  await core.ready()
  for (let i = 0; i < blocks; i++) await core.append(crypto.randomBytes(size))
  return { store, core, key: hex(core.key) }
}

async function signed (bp, core, { tokens, start = 0, budget = hold.BUDGET_UNIT, seq, ts, pow = true } = {}) {
  const now = bp.clock.now()
  const body = hold.signHold(core.keyPair, { seq: seq ?? now, ts: ts ?? now, start, budget, tokens: tokens.map(t => b4a.from(th(t), 'hex')) })
  if (pow) body.pow = await stampHold({ core: body.core, budget }, { bits: bp.api.config.powBits })
  return body
}

async function upload (bp, core, opts = {}) {
  const link = await bp.connect({ keyPair: crypto.keyPair(), ...opts })
  core.replicate(link.stream)
  await link.addCore(core.key)
  return link
}

const ackOf = (core, length, t) => hold.ackBody(core.key, length, t)

async function stored (bp, key, n) {
  await until(async () => (await bp.storedBlocks(key)) === n, 8000)
}

test('add-core: a purged v3 core is refused until a new hold; a held one is stored from start', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 5)
  const tk = token()
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [tk], start: 2 }))
  const link = await upload(bp, w.core)
  await stored(bp, w.key, 3)
  for (const i of [0, 1]) {
    const copy = bp.blindPeer.store.get({ key: w.core.key })
    await copy.ready()
    assert.equal(await copy.has(i), false, 'block ' + i + ' is below start')
    await copy.close()
  }
  const record = await bp.blindPeer.db.getCoreRecord(w.core.key)
  assert.equal(record.priority, 1)
  assert.equal(record.referrer, null)
  assert.equal(record.announce, false)
  await link.close()

  // Released: purged, with a stub, and a registration without a hold is refused.
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [], seq: bp.clock.now() + 1 }))
  assert.equal(await bp.blindPeer.db.getCoreRecord(w.core.key), null)
  assert.ok(await bp.api.state.get('s', w.key))
  await assert.rejects(upload(bp, w.core), e => /no-hold/.test(e.cause && e.cause.message))
  assert.ok(bp.api.metrics().counters['addRefused.no-hold'] >= 1)
})

test('ack: the acked prefix is cleared at once; when every token acked, the core is purged and replay is refused (T-15)', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 4)
  const [a, b] = [token(), token()]
  const first = await signed(bp, w.core, { tokens: [a, b] })
  await bp.post('v3/blind/hold', first)
  await upload(bp, w.core)
  await stored(bp, w.key, 4)

  await bp.post('v3/blind/ack', ackOf(w.core, 4, a))
  assert.equal(await bp.storedBlocks(w.key), 4, 'b has not acked: nothing cleared')
  await bp.post('v3/blind/ack', ackOf(w.core, 2, b))
  await stored(bp, w.key, 2)
  const record = await bp.blindPeer.db.getCoreRecord(w.core.key)
  assert.equal(record.blocksCleared, 2)

  // A forged ack: a token the hold doesn't list.
  await assert.rejects(bp.post('v3/blind/ack', ackOf(w.core, 4, token())), e => e.status === 403)
  await bp.post('v3/blind/ack', ackOf(w.core, 4, b))
  await until(async () => (await bp.blindPeer.db.getCoreRecord(w.core.key)) === null)
  assert.equal(await bp.api.state.get('h', w.key), null)
  const stub = await bp.api.state.get('s', w.key)
  assert.equal(stub.lastSeq, first.seq)
  const copy = bp.blindPeer.store.get({ key: w.core.key })
  await copy.ready()
  assert.equal(copy.length, 0, 'storage purged, tree included')
  await copy.close()

  // T-15: the same signed hold, replayed inside its ts window, is refused by
  // the stub; past the window, by ts. A fresh hold with a later seq is fine.
  await assert.rejects(bp.post('v3/blind/hold', first), e => e.status === 403 && /replayed/.test(e.message))
  bp.clock.offset += hold.HOLD_MAX_AGE_MS + 1000
  await assert.rejects(bp.post('v3/blind/hold', first), e => e.status === 403 && /stale|replayed/.test(e.message))
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [a] }))
  assert.equal((await bp.api.state.get('s', w.key)), null)
})

test('hold: proof of work scales with the declared budget and binds the core', async t => {
  const bp = await startRealBlindPeer(t, { api: { powBits: 6 } })
  const w = await writerCore(t, 1)
  const other = await writerCore(t, 1)
  const tokens = [token()]
  const big = 3 * hold.BUDGET_UNIT
  await assert.rejects(bp.post('v3/blind/hold', await signed(bp, w.core, { tokens, pow: false })),
    e => e.status === 403 && e.body.powBits === 6)
  // A stamp for one MiB doesn't cover three.
  const body = await signed(bp, w.core, { tokens, budget: big, pow: false })
  body.pow = await stampHold({ core: body.core, budget: hold.BUDGET_UNIT }, { bits: 6 })
  await assert.rejects(bp.post('v3/blind/hold', body), e => e.status === 403 && /unit count/.test(e.message))
  // Another core's stamp doesn't either.
  body.pow = await stampHold({ core: other.key, budget: big }, { bits: 6 })
  await assert.rejects(bp.post('v3/blind/hold', body), e => e.status === 403)
  // Too few bits.
  body.pow = await stampHold({ core: body.core, budget: big }, { bits: 2 })
  await assert.rejects(bp.post('v3/blind/hold', body), e => e.status === 403 && /too weak/.test(e.message))
  body.pow = await stampHold({ core: body.core, budget: big }, { bits: 6 })
  assert.equal(body.pow.nonces.length, 3)
  assert.deepEqual(await bp.post('v3/blind/hold', body), { ok: true })
})

test('budget: blocks beyond the declared budget are refused until a hold declares more', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 6, 300 * 1024) // 1.8 MB, budget 1 MiB
  const tk = token()
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [tk], budget: hold.BUDGET_UNIT }))
  await upload(bp, w.core)
  await until(() => bp.api.metrics().counters.budgetRefusedBlocks > 0)
  await sleep(300)
  // Blocks end at 300, 600, 900, 1200 … KiB: the fourth ends past 1 MiB.
  assert.equal(await bp.storedBlocks(w.key), 3)
  assert.equal(bp.api.holds.held.get(w.key).limit, 3)

  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [tk], budget: 2 * hold.BUDGET_UNIT }))
  await stored(bp, w.key, 6)
})

test('a hold whose start moves back makes the blind peer fetch again from there', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 4)
  const a = token()
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [a], start: 3 }))
  await upload(bp, w.core)
  await stored(bp, w.key, 1)
  // A recipient who holds nothing is added: start goes back to 0.
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [a, token()], start: 0, seq: bp.clock.now() + 1 }))
  await stored(bp, w.key, 4)
})

test('a member who never acks: its blocks are cleared 30 days after they arrived, then the core is purged', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 2)
  const a = token()
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [a] }))
  await upload(bp, w.core)
  await stored(bp, w.key, 2)
  await bp.api.flush()

  // 20 days on, two more blocks arrive.
  bp.clock.offset += 20 * DAY
  await w.core.append([crypto.randomBytes(50), crypto.randomBytes(50)])
  await stored(bp, w.key, 4)
  await bp.api.flush()

  // Day 31: the first two are past 30 days, the last two are not.
  bp.clock.offset += 11 * DAY
  await bp.api.sweep()
  await stored(bp, w.key, 2)
  const rec = await bp.api.state.get('h', w.key)
  assert.equal(rec.aged, 2)

  // Day 51: everything aged out, and the record has been held over 30 days.
  bp.clock.offset += 20 * DAY
  await bp.api.sweep()
  assert.equal(await bp.blindPeer.db.getCoreRecord(w.core.key), null)
  const stub = await bp.api.state.get('s', w.key)
  assert.equal(stub.floor, 4, 'the stub keeps the aged floor')

  // The writer, not knowing, holds again from 0: aged blocks are not fetched back.
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [a], start: 0 }))
  await upload(bp, w.core)
  await w.core.append(crypto.randomBytes(50))
  await stored(bp, w.key, 1)
  await sleep(300)
  assert.equal(await bp.storedBlocks(w.key), 1)
})
