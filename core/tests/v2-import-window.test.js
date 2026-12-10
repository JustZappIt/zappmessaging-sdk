'use strict'

/**
 * M10b: the import session's one window. Up to 7 days from the first start,
 * persisted; across restarts and clock changes; never again once ended.
 * Every clock here is a test clock: wall time and monotonic time move only
 * when a test moves them.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { ImportWindow, KEY, LIMIT_MS, CLOCK_TOLERANCE_MS, DAY_MS } = require('../lib/v2-import/window')
const { MemoryKV } = require('../lib/v3/memory-kv')

const HOUR = 60 * 60 * 1000
const T0 = Date.UTC(2026, 11, 10)

function clocks (wall = T0) {
  const c = { wall, mono: 1000 }
  c.now = () => c.wall
  c.monotonic = () => c.mono
  /** Real time passing: both clocks move. */
  c.pass = (ms) => { c.wall += ms; c.mono += ms }
  return c
}

/** A fresh ImportWindow over the same storage: a restart. */
function open (kv, c) {
  return new ImportWindow({ kv, now: c.now, monotonic: c.monotonic })
}

test('the first start is persisted before anything else; a restart resumes the same window', async () => {
  const kv = new MemoryKV()
  const c = clocks()
  const w = open(kv, c)
  assert.equal(await w.load(), null)
  assert.equal(w.remaining(), LIMIT_MS)
  await w.begin({ contacts: ['aa'] })
  const stored = await kv.get(KEY)
  assert.equal(stored.startedAt, T0)
  assert.equal(stored.endsAt, T0 + 7 * DAY_MS)
  assert.equal(stored.endedAt, null)
  assert.deepEqual(stored.data.contacts, ['aa'])

  c.pass(3 * DAY_MS)
  const again = open(kv, c)
  await again.begin({ contacts: [] })
  assert.equal(again.state.startedAt, T0, 'the window is counted from the first start')
  assert.deepEqual(again.state.data.contacts, ['aa'], 'a resume keeps the data')
  assert.equal(again.remaining(), 4 * DAY_MS)
})

test('7 days after the first start it ends, and it never starts again, whatever restarts', async () => {
  const kv = new MemoryKV()
  const c = clocks()
  const w = open(kv, c)
  await w.begin()
  // Closed most of the week: time off still counts.
  c.wall += 7 * DAY_MS - 1
  const later = open(kv, c)
  await later.begin()
  assert.equal(await later.check(), null)
  c.pass(1)
  assert.equal(await later.check(), 'limit')
  assert.equal(later.ended, true)
  assert.equal(later.remaining(), 0)

  for (let i = 0; i < 3; i++) {
    c.pass(DAY_MS)
    const restarted = open(kv, c)
    await assert.rejects(restarted.begin(), e => e.code === 'ENDED')
    assert.equal(restarted.state.endReason, 'limit')
  }
  // Data it no longer needs is gone; the dates and the reason stay.
  const stored = await kv.get(KEY)
  assert.deepEqual(stored.data.contacts, [])
  assert.deepEqual(stored.data.groups, [])
  assert.equal(stored.startedAt, T0)
})

test('a clock set back can\'t buy time; set back more than an hour, the window ends', async () => {
  const kv = new MemoryKV()
  const c = clocks()
  const w = open(kv, c)
  await w.begin()
  c.pass(6 * DAY_MS)
  await w.check()
  // Back 50 minutes (an honest correction would be seconds): time stands
  // still at the high-water mark instead of going back.
  c.wall -= 50 * 60 * 1000
  assert.equal(await w.check(), null)
  assert.equal(w.remaining(), DAY_MS)
  // Across a restart too.
  const restarted = open(kv, c)
  await restarted.begin()
  assert.equal(restarted.remaining(), DAY_MS)
  // More than the tolerance back: ended, for good.
  c.wall -= CLOCK_TOLERANCE_MS
  assert.equal(await restarted.check(), 'clock')
  await assert.rejects(open(kv, c).begin(), e => e.code === 'ENDED')
})

test('a clock set forward at the first start and corrected later ends the window', async () => {
  const kv = new MemoryKV()
  const c = clocks(T0 + 365 * DAY_MS)
  await open(kv, c).begin()
  c.wall = T0 // corrected: a year back
  const w = open(kv, c)
  await assert.rejects(w.begin(), e => e.code === 'ENDED')
  assert.equal(w.state.endReason, 'clock')
})

test('a clock set forward only ends the window early', async () => {
  const kv = new MemoryKV()
  const c = clocks()
  const w = open(kv, c)
  await w.begin()
  c.wall += 8 * DAY_MS
  assert.equal(await w.check(), 'limit')
})

test('a wall clock that stops can\'t stretch a run: running time counts too', async () => {
  const kv = new MemoryKV()
  const c = clocks()
  const w = open(kv, c)
  await w.begin()
  for (let day = 0; day < 6; day++) {
    c.mono += DAY_MS // the wall clock is stuck at T0
    assert.equal(await w.check(), null)
  }
  // Running time survives a restart.
  const restarted = open(kv, c)
  await restarted.begin()
  assert.equal(restarted.state.runMs, 6 * DAY_MS)
  c.mono += DAY_MS
  assert.equal(await restarted.check(), 'limit')
})

test('ended by the person: final, and persisted before anything else', async () => {
  const kv = new MemoryKV()
  const c = clocks()
  const w = open(kv, c)
  await w.begin({ contacts: ['aa'], links: [{ request: { secret: 'x' } }] })
  c.pass(HOUR)
  assert.equal(await w.end('user'), 'user')
  const stored = await kv.get(KEY)
  assert.equal(stored.endReason, 'user')
  assert.equal(stored.endedAt, T0 + HOUR)
  assert.deepEqual(stored.data.links, [], 'signed requests are dropped')
  await assert.rejects(open(kv, c).begin(), e => e.code === 'ENDED')
})

test('a record this code can\'t read is ended, never "not started"', async () => {
  const c = clocks()
  for (const bad of [{ v: 2 }, 'nope', { v: 1, startedAt: T0, endsAt: T0 + 999, highWater: T0, runMs: 0, endedAt: null, endReason: null, data: {} },
    { v: 1, startedAt: T0, endsAt: T0 + LIMIT_MS, highWater: T0, runMs: 0, endedAt: T0, endReason: 'whatever', data: {} }]) {
    const kv = new MemoryKV()
    await kv.put(KEY, bad)
    const w = open(kv, c)
    await assert.rejects(w.begin(), e => e.code === 'ENDED')
    assert.equal(w.state.endReason, 'corrupt')
  }
})
