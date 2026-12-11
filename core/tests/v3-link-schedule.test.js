'use strict'

/**
 * The owner's group links are read on their own random schedule
 * (link-schedule.js), never by drainMailbox(), so the mailbox operator can't
 * tie a link to its owner by timing. The schedule alone on a virtual clock,
 * then on the v3 harness with its timers and random source injected.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, FAST } = require('./helpers/v3-harness')
const wire = require('../lib/v3/link-wire')
const { LinkSchedule, READ_MIN_MS, READ_MAX_MS, LATE_MS } = require('../lib/v3/link-schedule')
const { CLOCK_SKEW_MS } = require('../lib/v3/links')

const HOUR = 60 * 60 * 1000
const flush = () => new Promise(resolve => setImmediate(resolve))

/** Timers on a virtual clock: `advance(ms)` runs what falls due, in order. */
function virtualClock () {
  let now = 0
  let n = 0
  const due = new Map() // handle -> { at, ms, fn }
  return {
    now: () => now,
    due,
    timers: {
      setTimeout (fn, ms) { const h = ++n; due.set(h, { at: now + ms, ms, fn }); return h },
      clearTimeout (h) { due.delete(h) }
    },
    /** Suspended for `ms` (a frozen tab), then every overdue timer fires at once. */
    async resume (ms) {
      now += ms
      const overdue = [...due].filter(([, t]) => t.at <= now).sort((x, y) => x[1].at - y[1].at)
      for (const [h] of overdue) due.delete(h)
      for (const [, t] of overdue) t.fn()
      await flush()
    },
    async advance (ms) {
      const end = now + ms
      for (;;) {
        let next = null
        for (const [h, t] of due) if (t.at <= end && (!next || t.at < next[1].at)) next = [h, t]
        if (!next) break
        due.delete(next[0])
        now = next[1].at
        next[1].fn()
        await flush()
      }
      now = end
    }
  }
}

/** A seeded random source with the SDK's shape: n => an integer in [0, n). */
function seeded (seed = 7) {
  const asked = []
  const random = (n) => {
    asked.push(n)
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed % n
  }
  random.asked = asked
  return random
}

/** Timers the test fires by hand. */
function manualTimers () {
  let n = 0
  const pending = new Map() // handle -> { fn, ms }
  return {
    pending,
    setTimeout (fn, ms) { const h = ++n; pending.set(h, { fn, ms }); return h },
    clearTimeout (h) { pending.delete(h) },
    fire (h) {
      const t = pending.get(h)
      pending.delete(h)
      t.fn()
    }
  }
}

test('link schedule: each link has its own timer, every delay drawn afresh within the bounds', async () => {
  assert.equal(READ_MIN_MS, 60 * 1000)
  assert.equal(READ_MAX_MS, 3 * 60 * 1000)
  const clock = virtualClock()
  const random = seeded()
  const reads = []
  const schedule = new LinkSchedule({
    read: async (id) => { reads.push({ id, at: clock.now() }); return true },
    ids: async () => ['a', 'b', 'c'],
    timers: clock.timers,
    now: clock.now,
    random
  })
  await schedule.start()
  assert.deepEqual(schedule.planned().sort(), ['a', 'b', 'c'])
  for (const t of clock.due.values()) assert.ok(t.ms >= READ_MIN_MS && t.ms <= READ_MAX_MS, 'first read within the bounds')
  await clock.advance(6 * HOUR)

  // Each read is one link, alone at its moment.
  const times = reads.map(r => r.at)
  assert.equal(new Set(times).size, times.length, 'no two links read at once')
  for (const id of ['a', 'b', 'c']) {
    const at = reads.filter(r => r.id === id).map(r => r.at)
    assert.ok(at.length >= 6 * HOUR / READ_MAX_MS - 1, id + ' read throughout')
    for (let i = 1; i < at.length; i++) {
      const gap = at[i] - at[i - 1]
      assert.ok(gap >= READ_MIN_MS && gap <= READ_MAX_MS, id + ' gap ' + gap + ' within the bounds')
    }
  }
  // One draw per planned read, each over the whole range [min, max].
  assert.equal(random.asked.length, reads.length + schedule.planned().length)
  assert.ok(random.asked.every(n => n === READ_MAX_MS - READ_MIN_MS + 1))
  // The bounds are reached at both ends.
  const low = new LinkSchedule({ read: async () => true, ids: async () => [], timers: clock.timers, random: () => 0 })
  const high = new LinkSchedule({ read: async () => true, ids: async () => [], timers: clock.timers, random: (n) => n - 1 })
  assert.deepEqual([low.delay(), high.delay()], [READ_MIN_MS, READ_MAX_MS])
  assert.throws(() => new LinkSchedule({ read: async () => true, ids: async () => [], timers: clock.timers, minMs: 10, maxMs: 9 }), /min <= max/)
  await schedule.stop()
})

test('link schedule: stop clears every timer, waits for a read in flight, and never starts again', async () => {
  const clock = virtualClock()
  let release
  const reads = []
  const schedule = new LinkSchedule({
    read: (id) => { reads.push(id); return id === 'a' ? new Promise(resolve => { release = resolve }) : Promise.resolve(true) },
    ids: async () => ['a', 'b'],
    timers: clock.timers,
    now: clock.now,
    random: (n) => n - 1 // 'a' and 'b' both at max: 'a' first, it was planned first
  })
  await schedule.start()
  // Two links planned at the same delay still fire one by one, each on its own timer.
  const [first] = [...clock.due.values()]
  await clock.advance(first.ms)
  assert.deepEqual(reads, ['a', 'b'])
  let stopped = false
  const stopping = schedule.stop().then(() => { stopped = true })
  await flush()
  assert.equal(stopped, false, 'waits for the read in flight')
  assert.equal(clock.due.size, 0, 'nothing planned')
  release(true)
  await stopping
  assert.equal(clock.due.size, 0, 'the finished read plans nothing')
  schedule.add('c')
  await schedule.start()
  await clock.advance(HOUR)
  assert.deepEqual(reads, ['a', 'b'])
})

test('link schedule: a failed read is tried at its next moment; a link done with, or removed, is not', async () => {
  const clock = virtualClock()
  const errors = []
  const reads = []
  const schedule = new LinkSchedule({
    read: async (id) => {
      reads.push(id)
      if (id === 'a') throw new Error('offline')
      return id !== 'b' // 'b' is closed after this read
    },
    ids: async () => ['a', 'b', 'c'],
    timers: clock.timers,
    now: clock.now,
    random: () => 0,
    onError: (err) => errors.push(err.message)
  })
  await schedule.start()
  schedule.remove('c')
  await clock.advance(READ_MIN_MS)
  assert.deepEqual(reads.sort(), ['a', 'b'])
  assert.deepEqual(errors, ['offline'])
  assert.deepEqual(schedule.planned(), ['a'])
  await schedule.stop()

  // An onError that throws (a 'warning' listener) neither ends the link's reads nor goes unhandled.
  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  const throwing = new LinkSchedule({
    read: async () => { throw new Error('offline') },
    ids: async () => ['x'],
    timers: clock.timers,
    now: clock.now,
    random: () => 0,
    onError: () => { throw new Error('listener threw') }
  })
  await throwing.start()
  await clock.advance(READ_MIN_MS)
  await new Promise(resolve => setTimeout(resolve, 10))
  process.off('unhandledRejection', onUnhandled)
  assert.deepEqual(unhandled, [])
  assert.deepEqual(throwing.planned(), ['x'])
  await throwing.stop()
})

test('link schedule: reads that came due during a suspension are not made at resume, each is drawn afresh', async () => {
  const clock = virtualClock()
  const random = seeded(3)
  const reads = []
  const schedule = new LinkSchedule({
    read: async (id) => { reads.push({ id, at: clock.now() }); return true },
    ids: async () => ['a', 'b', 'c'],
    timers: clock.timers,
    now: clock.now,
    random
  })
  await schedule.start()
  await clock.resume(10 * 60 * 1000)
  assert.deepEqual(reads, [], 'nothing read at resume')
  assert.deepEqual(schedule.planned().sort(), ['a', 'b', 'c'])
  const at = clock.now()
  for (const t of clock.due.values()) assert.ok(t.at - at >= READ_MIN_MS && t.at - at <= READ_MAX_MS, 'a fresh delay from the resume')
  await clock.advance(READ_MAX_MS)
  assert.deepEqual(reads.map(r => r.id).sort(), ['a', 'b', 'c'])
  assert.equal(new Set(reads.map(r => r.at)).size, 3, 'each alone')
  await schedule.stop()

  // Up to LATE_MS late (a throttled timer) still reads; any later does not.
  const one = []
  const z = new LinkSchedule({ read: async (id) => { one.push(id); return true }, ids: async () => ['z'], timers: clock.timers, now: clock.now, random: () => 0 })
  await z.start()
  await clock.resume(READ_MIN_MS + LATE_MS)
  assert.deepEqual(one, ['z'])
  await clock.resume(READ_MIN_MS + LATE_MS + 1)
  assert.deepEqual(one, ['z'])
  assert.deepEqual(z.planned(), ['z'])
  await z.stop()
})

/** The owner's mailbox calls: which seam, which path, signed by whom. */
function tapped (h) {
  const base = h.server.transport()
  const log = []
  const mailbox = {
    post: (path, body) => { log.push({ via: 'own', path, by: body.identity || null }); return base.post(path, body) },
    linkPost: (path, body) => { log.push({ via: 'link', path, by: body.identity || null }); return base.post(path, body) }
  }
  return { mailbox, log }
}

const rendezvousHex = (token) => b4a.toString(wire.parseLink(token).rendezvous, 'hex')
const reads = (log) => log.filter(e => e.path !== 'v3/put')

test('links: drainMailbox never reads a link; each link is read alone, at its own random moment', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const timers = manualTimers()
  const random = seeded(11)
  const { mailbox, log } = tapped(h)
  const opts = { mailbox, options: { ...FAST, links: { readMinMs: READ_MIN_MS, readMaxMs: READ_MAX_MS, timers, random } } }
  let owner = await h.createPeer(opts)
  const j1 = await h.createPeer()
  const j2 = await h.createPeer()
  const conv = await owner.messenger.createGroup({ name: 'club' })
  const one = await owner.messenger.links.create(conv)
  const two = await owner.messenger.links.create(conv)

  // One timer per link, each a fresh draw within the bounds.
  const planned = [...timers.pending.entries()]
  assert.equal(planned.length, 2)
  for (const [, p] of planned) assert.ok(p.ms >= READ_MIN_MS && p.ms <= READ_MAX_MS)
  assert.notEqual(planned[0][1].ms, planned[1][1].ms)
  assert.ok(random.asked.every(n => n === READ_MAX_MS - READ_MIN_MS + 1))
  const [[h1], [h2]] = planned

  await j1.messenger.links.request(one.token, { name: 'joe_1' })
  await j2.messenger.links.request(two.token, { name: 'ann_2' })

  // The owner's own drains read its own mailbox only, and leave the timers be.
  let mark = log.length
  for (let i = 0; i < 3; i++) await owner.messenger.drainMailbox()
  assert.ok(reads(log.slice(mark)).length >= 3)
  assert.ok(reads(log.slice(mark)).every(e => e.via === 'own' && e.by === owner.hex), 'only the owner\'s own reads')
  assert.deepEqual(await owner.messenger.links.requests(), [], 'no link was read')
  assert.deepEqual([...timers.pending.keys()], [h1, h2], 'nothing fired, nothing planned again')

  // Link one's moment: its mailbox alone, under its own seam.
  mark = log.length
  timers.fire(h1)
  await owner.messenger.links.schedule.idle()
  const burst = reads(log.slice(mark))
  assert.ok(burst.length >= 2, 'a list and an ack')
  assert.ok(burst.every(e => e.via === 'link' && e.by === rendezvousHex(one.token)), 'link one only, never the owner or link two')
  assert.deepEqual((await owner.messenger.links.requests()).map(r => [r.link, r.name]), [[one.id, 'joe_1']])
  // Planned again with a fresh draw; link two's timer untouched.
  assert.equal(timers.pending.size, 2)
  assert.ok(timers.pending.has(h2))
  const [h1b] = [...timers.pending.keys()].filter(k => k !== h2)
  assert.ok(timers.pending.get(h1b).ms >= READ_MIN_MS && timers.pending.get(h1b).ms <= READ_MAX_MS)

  mark = log.length
  timers.fire(h2)
  await owner.messenger.links.schedule.idle()
  assert.ok(reads(log.slice(mark)).every(e => e.via === 'link' && e.by === rendezvousHex(two.token)), 'link two only')
  assert.equal((await owner.messenger.links.requests()).length, 2)

  // Revoked: its timer goes. After a restart only the live link is planned.
  await owner.messenger.links.revoke(two.id)
  assert.equal(timers.pending.size, 1)
  const restartTimers = manualTimers()
  await owner.stop()
  assert.equal(timers.pending.size, 0, 'close clears the timers')
  owner = await h.createPeer({ ...opts, dir: owner.dir, identity: owner.identity, kv: owner.kv, options: { ...opts.options, links: { ...opts.options.links, timers: restartTimers } } })
  assert.equal(restartTimers.pending.size, 1)

  // Closed: a timer that fires late reads nothing.
  const [[h3, late]] = [...restartTimers.pending.entries()]
  await owner.stop()
  assert.equal(restartTimers.pending.size, 0)
  mark = log.length
  late.fn()
  await flush()
  assert.equal(log.length, mark, 'nothing read after close')
  assert.ok(h3)
})

test('links: deleting the group stops its links\' reads; an expired link is read once more, then never planned again', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const timers = manualTimers()
  const clock = { offset: 0 }
  const now = () => Date.now() + clock.offset
  const { mailbox, log } = tapped(h)
  const opts = { mailbox, now, options: { ...FAST, links: { readMinMs: READ_MIN_MS, readMaxMs: READ_MAX_MS, timers } } }
  let owner = await h.createPeer(opts)
  const joiner = await h.createPeer()

  // Deleting a group forgets its links, and their timers.
  const gone = await owner.messenger.createGroup({ name: 'gone' })
  await owner.messenger.links.create(gone)
  assert.equal(timers.pending.size, 1)
  await owner.messenger.deleteConversation(gone)
  assert.equal(timers.pending.size, 0)

  const conv = await owner.messenger.createGroup({ name: 'club' })
  const link = await owner.messenger.links.create(conv, { ttlMs: HOUR })
  await joiner.messenger.links.request(link.token, { name: 'joe_1' })
  const [[handle]] = [...timers.pending.entries()]

  // Past the expiry. The clock jumped, so the planned read is late: drawn
  // afresh, not made. The next one takes in what came in time and closes the link.
  clock.offset = HOUR + CLOCK_SKEW_MS + 1000
  let mark = log.length
  timers.fire(handle)
  await owner.messenger.links.schedule.idle()
  assert.equal(reads(log.slice(mark)).length, 0, 'a late read is not made')
  assert.equal((await owner.messenger.links.requests()).length, 0)
  const [[again]] = [...timers.pending.entries()]
  timers.fire(again)
  await owner.messenger.links.schedule.idle()
  assert.deepEqual((await owner.messenger.links.requests()).map(r => r.name), ['joe_1'])
  assert.equal((await owner.messenger.links.list())[0].status, 'expired')
  assert.equal(timers.pending.size, 0, 'never planned again')
  assert.deepEqual(owner.messenger.links.schedule.planned(), [])

  // Nor after a restart, and nothing reads it.
  await owner.stop()
  const after = manualTimers()
  owner = await h.createPeer({ ...opts, dir: owner.dir, identity: owner.identity, kv: owner.kv, options: { ...opts.options, links: { ...opts.options.links, timers: after } } })
  assert.equal(after.pending.size, 0)
  mark = log.length
  await owner.messenger.drainMailbox()
  assert.ok(reads(log.slice(mark)).every(e => e.via === 'own'))
  // Still listed through its grace, so the request can be approved.
  assert.equal((await owner.messenger.links.requests()).length, 1)
})
