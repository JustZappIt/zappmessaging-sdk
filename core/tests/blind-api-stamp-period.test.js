'use strict'

/**
 * SR H5: the held-core quota could be filled once and then kept full for
 * free, because a hold's proof of work bound only the core and the budget.
 * A stamp is now bound to the period of the hold's ts (hold.js holdPeriod,
 * pow.js), and the server lets a record lapse once its last stamp is two
 * periods old, whatever blocks keep arriving. Run against the real blind peer
 * with the API's clock moved relative to a period edge (atPeriodEdge), never
 * pinned to a date.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const hold = require('../lib/v3/hold')
const { stampHold, verifyHoldStamp } = require('../lib/v3/pow')
const { BlindPeerClient } = require('../lib/v3/blind-peer-client')
const { Delivery } = require('../lib/v3/delivery')
const { MemoryKV } = require('../lib/v3/memory-kv')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { DAY, writerCore, signed, upload, arrived, atPeriodEdge } = require('./helpers/blind-api-fixtures')

const MIN = 60 * 1000
const PATH = 'v3/blind/hold'
const token = () => crypto.randomBytes(32)
const counters = (bp) => bp.api.metrics().counters
const restamp = (bp, body) => stampHold({ core: body.core, budget: body.budget, ts: body.ts }, { bits: bp.api.config.powBits })

/** A held core with one block that arrived. */
async function heldCore (bp, t, opts = {}) {
  const w = await writerCore(t, 1, 10)
  const tk = token()
  const body = await signed(bp, w.core, { tokens: [tk], ...opts })
  await bp.post(PATH, body)
  await upload(bp, w.core)
  await arrived(bp, w.key, 1)
  return { ...w, tk, body }
}

async function appendArrived (bp, w) {
  await w.core.append(crypto.randomBytes(10))
  await arrived(bp, w.key, w.core.length)
}

test('an old period\'s stamp is refused on a new hold, and relabelling its period redoes no work', async t => {
  const bp = await startRealBlindPeer(t)
  const p = atPeriodEdge(bp, -5 * MIN)
  const w = await writerCore(t, 1)
  const tk = token()
  const first = await signed(bp, w.core, { tokens: [tk] })
  assert.equal(first.pow.period, p - 1)
  // At the test's low bits, the old nonces also meet period p's key about
  // 1 time in 16 per unit. Re-stamp until they don't, so the relabel below
  // is refused for redoing no work, not passed by luck.
  const relabelPasses = (pow) => {
    try {
      verifyHoldStamp({ ...pow, period: p }, { core: first.core, budget: first.budget, bits: bp.api.config.powBits, ts: p * hold.HOLD_PERIOD_MS })
      return true
    } catch { return false }
  }
  while (relabelPasses(first.pow)) first.pow = await restamp(bp, first)
  await bp.post(PATH, first)
  assert.equal((await bp.api.state.get('h', w.key)).period, p - 1)

  bp.clock.offset += 10 * MIN // five minutes into period p
  const again = await signed(bp, w.core, { tokens: [tk], pow: false })
  again.pow = first.pow
  await assert.rejects(bp.post(PATH, again), e => e.status === 403 && /wrong period/.test(e.message) && e.body.powBits === bp.api.config.powBits)
  again.pow = { ...first.pow, period: p }
  await assert.rejects(bp.post(PATH, again), e => e.status === 403 && /invalid/.test(e.message))
  assert.equal(counters(bp)['holdRefused.wrong-period'], 1)
  assert.equal(counters(bp)['holdRefused.invalid'], 1)

  again.pow = await restamp(bp, again)
  await bp.post(PATH, again)
  assert.equal((await bp.api.state.get('h', w.key)).period, p)
})

test('replay across periods: a captured hold is refused, and re-signing it doesn\'t revive its stamp', async t => {
  const bp = await startRealBlindPeer(t)
  atPeriodEdge(bp, MIN)
  const w = await heldCore(bp, t)
  // Released: the record goes, and its stub keeps the last seq.
  await bp.post(PATH, await signed(bp, w.core, { tokens: [], budget: 0, pow: false, seq: bp.clock.now() + 1 }))
  assert.equal(await bp.api.state.get('h', w.key), null)

  bp.clock.offset += hold.HOLD_PERIOD_MS
  await assert.rejects(bp.post(PATH, w.body), e => e.status === 403 && /stale|replayed/.test(e.message))
  // A fresh signature, a later seq and ts, the old stamp: refused.
  const resigned = await signed(bp, w.core, { tokens: [w.tk], pow: false })
  resigned.pow = w.body.pow
  await assert.rejects(bp.post(PATH, resigned), e => e.status === 403 && /wrong period/.test(e.message))
  assert.equal(await bp.api.state.get('h', w.key), null)
  resigned.pow = await restamp(bp, resigned)
  await bp.post(PATH, resigned)
  assert.ok(await bp.api.state.get('h', w.key))
})

test('H5: keeping the quota full costs fresh work every period; blocks alone can\'t keep a core', async t => {
  const bp = await startRealBlindPeer(t, { api: { maxHeldCores: 2 } })
  const p = atPeriodEdge(bp, MIN) // day 0 of period p
  const a = await heldCore(bp, t)
  const b = await heldCore(bp, t)
  const honest = await writerCore(t, 1)
  await assert.rejects(bp.post(PATH, await signed(bp, honest.core, { tokens: [token()] })), e => e.status === 503)

  // Day 29: a block for each keeps them from aging out, with no new work.
  bp.clock.offset += 29 * DAY
  for (const w of [a, b]) await appendArrived(bp, w)
  // Day 31, period p + 1: a stamp is good for its period and the next ...
  bp.clock.offset += 2 * DAY
  await bp.api.sweep()
  assert.ok(await bp.api.state.get('h', a.key))
  assert.ok(await bp.api.state.get('h', b.key))
  // ... but renewing in this period takes fresh work.
  const renew = await signed(bp, a.core, { tokens: [a.tk], pow: false })
  renew.pow = a.body.pow
  await assert.rejects(bp.post(PATH, renew), e => e.status === 403 && /wrong period/.test(e.message))
  renew.pow = await restamp(bp, renew)
  await bp.post(PATH, renew)
  assert.equal((await bp.api.state.get('h', a.key)).period, p + 1)

  // Day 59: fresh blocks for both again.
  bp.clock.offset += 28 * DAY
  for (const w of [a, b]) await appendArrived(bp, w)
  // Day 61, period p + 2: b, kept by blocks only, lapses; a, re-stamped, stays.
  bp.clock.offset += 2 * DAY
  await bp.api.sweep()
  assert.ok(await bp.api.state.get('h', a.key))
  assert.equal(await bp.api.state.get('h', b.key), null)
  assert.ok(await bp.api.state.get('s', b.key), 'a stub keeps its seq')
  assert.equal(counters(bp)['purged.lapsed'], 1)
  assert.equal(await bp.storedBlocks(b.key), 0)
  assert.equal(bp.api.metrics().gauges.heldText, 1)

  // Its place is free for someone else; taking it back costs b fresh work too.
  await bp.post(PATH, await signed(bp, honest.core, { tokens: [token()] }))
  const back = await signed(bp, b.core, { tokens: [b.tk], pow: false })
  back.pow = b.body.pow
  await assert.rejects(bp.post(PATH, back), e => e.status === 403 && /wrong period/.test(e.message))
  back.pow = await restamp(bp, back)
  await assert.rejects(bp.post(PATH, back), e => e.status === 503, 'and the quota is full again')
})

test('a period edge with clock skew: the hold\'s own ts names its period, within the ts window; even a last-minute stamp lasts 30 days', async t => {
  const bp = await startRealBlindPeer(t)
  const p = atPeriodEdge(bp, -MIN) // the server is a minute before period p
  const edge = p * hold.HOLD_PERIOD_MS

  // A writer 90 s fast already dates its hold in p: accepted, for p.
  const fast = await heldCore(bp, t, { ts: bp.clock.now() + 90 * 1000 })
  assert.equal(fast.body.pow.period, p)
  assert.equal((await bp.api.state.get('h', fast.key)).period, p)
  // A stamp for the server's period on a hold dated in p is refused.
  const mixed = await writerCore(t, 1)
  const wrong = await signed(bp, mixed.core, { tokens: [token()], ts: bp.clock.now() + 90 * 1000, pow: false })
  wrong.pow = await stampHold({ core: wrong.core, budget: wrong.budget, ts: bp.clock.now() }, { bits: bp.api.config.powBits })
  await assert.rejects(bp.post(PATH, wrong), e => e.status === 403 && /wrong period/.test(e.message))

  // A writer 5 minutes slow signs and stamps before the edge; the server
  // gets it after: still inside the ts window, so good for p - 1.
  const slowW = await writerCore(t, 1, 10)
  const slow = await signed(bp, slowW.core, { tokens: [token()], ts: edge - 5 * MIN })
  bp.clock.offset += 3 * MIN // two minutes into p
  await bp.post(PATH, slow)
  assert.equal((await bp.api.state.get('h', slowW.key)).period, p - 1)
  await upload(bp, slowW.core)
  await arrived(bp, slowW.key, 1)
  // Skew can't stretch a stamp past the ts window.
  const late = await writerCore(t, 1)
  const stale = await signed(bp, late.core, { tokens: [token()], ts: edge - 9 * MIN })
  bp.clock.offset += 2 * MIN
  await assert.rejects(bp.post(PATH, stale), e => e.status === 403 && /stale/.test(e.message))

  // The p - 1 stamp, made in that period's last minutes, still holds the
  // core until period p + 1 begins, 30 days on.
  bp.clock.offset = edge + 29 * DAY - Date.now()
  for (const w of [fast, slowW]) await appendArrived(bp, w)
  bp.clock.offset = edge + hold.HOLD_PERIOD_MS - 10 * MIN - Date.now()
  await bp.api.sweep()
  assert.ok(await bp.api.state.get('h', slowW.key))
  bp.clock.offset = edge + hold.HOLD_PERIOD_MS + MIN - Date.now()
  await bp.api.sweep()
  assert.equal(await bp.api.state.get('h', slowW.key), null, 'lapsed: its stamp is two periods old')
  assert.ok(await bp.api.state.get('h', fast.key), 'the p stamp is still good')
})

test('the writer renews a registered hold in each new period, with a fresh stamp the server accepts', async t => {
  const bp = await startRealBlindPeer(t)
  const p = atPeriodEdge(bp, -MIN)
  const w = await writerCore(t, 1)
  const self = crypto.keyPair()
  const recipient = crypto.keyPair().publicKey.toString('hex')
  const entry = { key: w.key, core: w.core }
  const state = { id: 'c', members: new Map([[self.publicKey.toString('hex'), { current: { key: w.key } }]]) }
  const messenger = {
    self: self.publicKey.toString('hex'),
    identity: self,
    emit: () => {},
    states: new Map([['c', state]]),
    views: new Map(),
    sessions: new Map(),
    sync: { entry: () => entry }
  }
  const delivery = new Delivery({ messenger, client: new BlindPeerClient(bp.transport()), kv: new MemoryKV(), now: () => bp.clock.now(), timers: { setTimeout, clearTimeout, setInterval, clearInterval } })
  delivery._upload = async () => {}
  const rec = { conv: 'c', core: w.key, length: 1, need: { [recipient]: 1 }, known: {}, sticky: [], pending: [recipient], registered: false, start: 0, lastSeq: 0, sent: 0, delivered: 0, checks: [], failures: 0, dirty: true }
  const holds = () => bp.requests.filter(r => r.route === PATH)

  await delivery._evaluate(rec)
  await delivery._evaluate(rec)
  assert.equal(holds().length, 1, 'once in a period')
  assert.equal(rec.period, p - 1)
  bp.clock.offset += 2 * MIN
  await delivery._evaluate(rec)
  assert.equal(holds().length, 2, 'renewed in the new period')
  assert.deepEqual([holds()[1].status, holds()[1].request.pow.period, rec.period], [200, p, p])
  assert.equal((await bp.api.state.get('h', w.key)).period, p)
  await delivery._evaluate(rec)
  assert.equal(holds().length, 2)
})
