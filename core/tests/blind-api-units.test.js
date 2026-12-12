'use strict'

/**
 * M8 pieces on their own: the byte-scaled proof of work, the server's copy
 * of the wire code, config parsing, bounded limiters and arrival checkpoints.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const pow = require('../lib/v3/pow')
const { BUDGET_UNIT, MAX_BUDGET, HOLD_PERIOD_MS, holdPeriod } = require('../lib/v3/hold')
const { drifted } = require('../../scripts/sync-server-wire')
const config = require('../../server/blind-api/config')
const { KeyedLimiter, ByteMeter, KeyedMutex } = require('../../server/blind-api/limits')
const { note, agedLength, dropAged, valid, GrowthBuffer } = require('../../server/blind-api/arrivals')

const core = () => b4a.toString(crypto.randomBytes(32), 'hex')

test('pow: one unit per started MiB of budget, each bound to the core and the unit count', async () => {
  assert.equal(pow.unitsFor(1), 1)
  assert.equal(pow.unitsFor(BUDGET_UNIT), 1)
  assert.equal(pow.unitsFor(BUDGET_UNIT + 1), 2)
  assert.equal(pow.unitsFor(MAX_BUDGET), MAX_BUDGET / BUDGET_UNIT)
  const c = core()
  const ts = Date.now()
  const stamp = await pow.stampHold({ core: c, budget: 3 * BUDGET_UNIT, ts }, { bits: 6 })
  assert.equal(stamp.nonces.length, 3)
  assert.equal(pow.verifyHoldStamp(stamp, { core: c, budget: 3 * BUDGET_UNIT, bits: 6, ts }), 3)
  assert.equal(pow.verifyHoldStamp(stamp, { core: c, budget: 2 * BUDGET_UNIT + 1, bits: 6, ts }), 3, 'any budget in the same units')
  assert.throws(() => pow.verifyHoldStamp(stamp, { core: c, budget: 3 * BUDGET_UNIT, bits: 7, ts }), /too weak/)
  assert.throws(() => pow.verifyHoldStamp(stamp, { core: c, budget: 4 * BUDGET_UNIT, bits: 6, ts }), /wrong unit count/)
  assert.throws(() => pow.verifyHoldStamp(stamp, { core: c, budget: BUDGET_UNIT, bits: 6, ts }), /wrong unit count/)
  assert.throws(() => pow.verifyHoldStamp(stamp, { core: core(), budget: 3 * BUDGET_UNIT, bits: 6, ts }), /invalid/)
})

test('pow: a hold stamp is bound to the period of the hold\'s ts (SR H5)', async () => {
  // A period edge relative to now: the stamp is checked against the ts it is given, no clock.
  const p = holdPeriod(Date.now()) + 1
  const edge = p * HOLD_PERIOD_MS
  assert.equal(holdPeriod(edge - 1), p - 1)
  assert.equal(holdPeriod(edge), p)
  for (const ts of [-1, 1.5, '1', undefined, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => holdPeriod(ts), /bad ts/)

  const c = core()
  const need = (ts) => ({ core: c, budget: BUDGET_UNIT, bits: 6, ts })
  const stamp = await pow.stampHold({ core: c, budget: BUDGET_UNIT, ts: edge - 1 }, { bits: 6 })
  assert.deepEqual([stamp.v, stamp.period], [pow.HOLD_VERSION, p - 1])
  // Good for any hold dated in its own period ...
  assert.equal(pow.verifyHoldStamp(stamp, need(edge - HOLD_PERIOD_MS)), 1)
  assert.equal(pow.verifyHoldStamp(stamp, need(edge - 1)), 1)
  // ... and for none dated in the next: that costs fresh work.
  assert.throws(() => pow.verifyHoldStamp(stamp, need(edge)), /wrong period/)
  assert.throws(() => pow.verifyHoldStamp({ ...stamp, period: p }, need(edge)), /invalid/, 'relabelling the period redoes no work')
  const next = await pow.stampHold({ core: c, budget: BUDGET_UNIT, ts: edge }, { bits: 6 })
  assert.equal(pow.verifyHoldStamp(next, need(edge)), 1)
  assert.throws(() => pow.verifyHoldStamp(next, need(edge - 1)), /wrong period/, 'nor backwards')
  // A v1 stamp (no period) is refused, and a client that leaves out ts can't stamp.
  assert.throws(() => pow.verifyHoldStamp({ v: 1, bits: 6, nonces: stamp.nonces }, need(edge - 1)), /missing/)
  await assert.rejects(pow.stampHold({ core: c, budget: BUDGET_UNIT }, { bits: 6 }), /ts is required/)
})

test('pow: malformed stamps are refused, never thrown past the check', () => {
  const ts = Date.now()
  const need = { core: core(), budget: BUDGET_UNIT, bits: 4, ts }
  const v = { v: 2, period: holdPeriod(ts) }
  const bad = [
    undefined, null, 7, 'x', [], {}, { v: 3, bits: 4, period: v.period, nonces: ['00'] },
    { v: 2, bits: 4, period: String(v.period), nonces: ['0000000000000000'] },
    { ...v, bits: 'many', nonces: ['0000000000000000'] },
    { ...v, bits: 99, nonces: ['0000000000000000'] },
    { ...v, bits: 4, nonces: 'zz' },
    { ...v, bits: 4, nonces: [12] },
    { ...v, bits: 4, nonces: ['xyz'] },
    { ...v, bits: 4, nonces: ['00'.repeat(9)] },
    { ...v, bits: 4, nonces: Array(5000).fill('0000000000000000') }
  ]
  for (const stamp of bad) assert.throws(() => pow.verifyHoldStamp(stamp, need), /^Error: pow: /)
  assert.equal(pow.leadingZeroBits(b4a.from([0, 0, 0x10])), 19)
})

test('the server\'s copy of the shared wire code matches core/lib/v3', () => {
  assert.deepEqual(drifted(), [], 'run node scripts/sync-server-wire.js')
})

test('config: environment parsing, with bad values refused at start-up', () => {
  const c = config.fromEnv({
    BLIND_API_HTTP_PORT: '5000',
    BLIND_API_CORS_ORIGINS: 'https://a.example, https://b.example',
    BLIND_API_V2_SWEEP_FROM: '2027-02-01T00:00:00Z',
    BLIND_API_HOST_DAILY_BYTES: '300mb',
    BLIND_API_HOST_CAPS: '203.0.113.5=20gb,198.51.100.7=5gb',
    BLIND_API_POW_BITS: '16'
  })
  assert.equal(c.httpPort, 5000)
  assert.deepEqual(c.corsOrigins, ['https://a.example', 'https://b.example'])
  assert.equal(c.v2SweepFrom, Date.parse('2027-02-01T00:00:00Z'))
  assert.equal(c.hostDailyBytes, 300 * 1000 * 1000)
  assert.deepEqual(c.hostCaps, { '203.0.113.5': 20e9, '198.51.100.7': 5e9 })
  assert.equal(c.powBits, 16)

  const d = config.resolve(config.fromEnv({}))
  assert.equal(d.httpHost, '127.0.0.1', 'loopback by default')
  assert.deepEqual(d.corsOrigins, ['https://app.justzappit.xyz'])
  assert.equal(d.v2SweepFrom, null, 'the v2 sweep is off until configured')
  assert.equal(d.capMs, 30 * config.DAY)

  for (const env of [{ BLIND_API_HTTP_PORT: 'x' }, { BLIND_API_V2_SWEEP_FROM: 'soon' }, { BLIND_API_HOST_CAPS: 'nocap' }, { BLIND_API_HOST_DAILY_BYTES: '-1' }, { BLIND_API_POW_BITS: '1.5' }]) {
    assert.throws(() => config.fromEnv(env), /blind api/)
  }
  assert.throws(() => config.resolve({ powBits: 40 }), /powBits/)
})

test('config: photos have a quota of their own, and both quotas an alert share', () => {
  const d = config.resolve(config.fromEnv({}))
  assert.equal(d.maxHeldCores, 250000, 'text keeps its full quota')
  assert.equal(d.maxHeldMediaCores, 4000)
  assert.equal(d.heldAlertPercent, 50)
  assert.ok(d.maxHeldMediaCores * 1024 * 1024 < 10e9 / 2, 'held photos stay under half the default mirror ceiling')
  const c = config.resolve(config.fromEnv({ BLIND_API_MAX_HELD_MEDIA_CORES: '10000', BLIND_API_HELD_ALERT_PERCENT: '75' }))
  assert.equal(c.maxHeldMediaCores, 10000)
  assert.equal(c.heldAlertPercent, 75)
  assert.equal(config.resolve(config.fromEnv({ BLIND_API_MAX_HELD_MEDIA_CORES: '0' })).maxHeldMediaCores, 0, '0 holds no photos')
  assert.throws(() => config.fromEnv({ BLIND_API_MAX_HELD_MEDIA_CORES: 'many' }), /blind api/)
  for (const pct of ['0', '101']) assert.throws(() => config.resolve(config.fromEnv({ BLIND_API_HELD_ALERT_PERCENT: pct })), /heldAlertPercent/)
})

test('held alert: once at the share, re-armed only below nine tenths of it, so a hovering count logs once', () => {
  const { HoldService } = require('../../server/blind-api/holds')
  const { Metrics } = require('../../server/blind-api/metrics')
  const lines = []
  const metrics = new Metrics()
  const holds = new HoldService({ state: null, peer: null, held: new Map(), mutex: null, growth: null, config: config.resolve({ maxHeldMediaCores: 100, heldAlertPercent: 50 }), metrics, now: () => 0, log: l => lines.push(l) })
  const add = n => { for (let i = 0; i < n; i++) holds._track('m' + holds.counts.media, { budget: 1, limit: null, floor: 0, kind: 'media' }) }
  const drop = n => { for (let i = 0; i < n; i++) holds._untrack('m' + (holds.counts.media - 1)) }
  add(49)
  assert.equal(lines.length, 0)
  add(1)
  assert.equal(lines.length, 1, 'at half')
  for (let i = 0; i < 20; i++) { drop(1); add(1) }
  assert.equal(lines.length, 1, 'hovering at half: no new line')
  drop(5) // 45: not below nine tenths of half yet
  add(5)
  assert.equal(lines.length, 1)
  drop(6) // 44: re-armed
  add(6)
  assert.equal(lines.length, 2)
  assert.equal(metrics.snapshot().counters['alert.mediaHeld'], 2)
})

test('limits: token buckets refill, and no map grows past its ceiling', async () => {
  let now = 0
  const limiter = new KeyedLimiter({ ratePerMinute: 2, maxKeys: 100, now: () => now })
  assert.ok(limiter.take('a'))
  assert.ok(limiter.take('a'))
  assert.ok(!limiter.take('a'))
  now += 30000
  assert.ok(limiter.take('a'))
  for (let i = 0; i < 1000; i++) limiter.take('k' + i)
  assert.equal(limiter.size, 100)

  const meter = new ByteMeter({ windowMs: 1000, maxKeys: 10, now: () => now })
  meter.add('host', 500)
  now += 500
  meter.add('host', 500)
  assert.equal(meter.get('host'), 1000)
  now += 1000
  assert.ok(meter.get('host') < 1000, 'the window slides')
  now += 5000
  assert.equal(meter.get('host'), 0)
  for (let i = 0; i < 100; i++) meter.add('c' + i, i)
  assert.equal(meter.ranked().length, 10)
  assert.equal(meter.ranked()[0].key, 'c99')

  const mutex = new KeyedMutex()
  const order = []
  await Promise.all([1, 2, 3].map(n => mutex.run('x', async () => {
    order.push('start' + n)
    await new Promise(resolve => setTimeout(resolve, 5))
    order.push('end' + n)
  })))
  assert.deepEqual(order, ['start1', 'end1', 'start2', 'end2', 'start3', 'end3'])
  assert.equal(mutex.size, 0, 'no lock outlives its runs')
})

test('arrival checkpoints: each block ages from its own arrival, coalesced and capped', () => {
  const opts = { intervalMs: 100, max: 3 }
  const cps = []
  note(cps, 2, 0, opts)
  note(cps, 3, 50, opts) // within the interval: joins the first, ages early
  note(cps, 5, 200, opts)
  assert.equal(note(cps, 4, 300, opts), false, 'a shorter length is no news')
  assert.deepEqual(cps, [[3, 0], [5, 200]])
  assert.equal(agedLength(cps, 100), 3)
  assert.equal(agedLength(cps, 199), 3)
  assert.equal(agedLength(cps, 200), 5)
  note(cps, 6, 400, opts)
  note(cps, 9, 600, opts)
  assert.equal(cps.length, 3, 'capped')
  assert.deepEqual(cps[0], [5, 0], 'the two oldest merged, dated to the older')
  dropAged(cps, 450)
  assert.deepEqual(cps, [[9, 600]])
  assert.ok(valid(cps))
  for (const v of [null, {}, [[1]], [['a', 1]], [[1, 2, 3]], [[-1, 0]]]) assert.ok(!valid(v))
})

test('arrival buffer: blocks are dated as if each arrival were written at once', async () => {
  let now = 0
  const rows = new Map()
  const state = {
    closed: false,
    get: async (prefix, key) => rows.get(prefix + key) || null,
    put: async (prefix, key, value) => { rows.set(prefix + key, structuredClone(value)) }
  }
  const growth = new GrowthBuffer({ state, mutex: new KeyedMutex(), now: () => now, intervalMs: 100, max: 10 })
  const c = core()
  // Block 1's download event comes before block 0's, and is flushed first.
  growth.add(c, 2)
  await growth.flush()
  // Block 0's event lands late: nothing new, but it must not lend its time to
  // blocks that arrive after it in the same batch.
  growth.add(c, 1)
  now = 1000
  growth.add(c, 4)
  now = 1050
  growth.add(c, 5) // within the interval: coalesced, as note() does
  await growth.flush()
  assert.deepEqual(rows.get('a' + c).cp, [[2, 0], [5, 1000]])
})
