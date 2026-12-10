'use strict'

/**
 * The push client (core/lib/v3/push-client.js, ping-scheduler.js) against the
 * real push sender in-process: route classes, local token minting, pings with
 * the 0–15 s delay and 5 in flight, 410 → forget, revocation queued until a
 * flush, re-subscription after a VAPID rotation, and delivery's 50-random rule.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { startPush, fakePushService, subscriptionKeys, clock } = require('./helpers/push-fixtures')
const { PushClient, PUSH_PATHS } = require('../lib/v3/push-client')
const { PingScheduler, MAX_DELAY_MS } = require('../lib/v3/ping-scheduler')
const { PushCaps } = require('../lib/v3/push-caps')
const { MemoryKV } = require('../lib/v3/memory-kv')
const { Delivery, MAX_PINGS, PING_COOLDOWN_MS } = require('../lib/v3/delivery')
const pushToken = require('../lib/v3/push-token')
const { VapidKey, VapidKeys } = require('../../server/push/vapid')

const DAY = 24 * 60 * 60 * 1000

async function setup (t, opts = {}) {
  const p = await startPush(opts)
  t.after(() => p.stop())
  return p
}

async function client (p, opts = {}) {
  const c = new PushClient({ call: p.call, kv: opts.kv || new MemoryKV(), now: p.clock.now, delay: () => 0, ...opts })
  await c.ready()
  return c
}

async function subscribe (c, p, name) {
  const vapidKey = await c.vapidKey()
  return c.register({ endpoint: p.svc.endpoint(name), keys: subscriptionKeys(), vapidKey })
}

test('scheduler: each ping waits a random delay in [0, 15 s]', async () => {
  const waits = []
  const timers = { setTimeout: (fn, ms) => { waits.push(ms); return { fn } }, clearTimeout: () => {} }
  const s = new PingScheduler({ send: async () => {}, timers })
  for (let i = 0; i < 400; i++) s.add({ conversationId: 'c', member: 'm' + i, token: b4a.from([i >> 8, i & 255]) })
  assert.ok(waits.every(w => Number.isInteger(w) && w >= 0 && w <= MAX_DELAY_MS))
  assert.equal(MAX_DELAY_MS, 15000)
  assert.ok(Math.max(...waits) > 10000 && Math.min(...waits) < 5000, 'spread across the range')
  assert.ok(new Set(waits).size > 300, 'independent delays')
  s.close()
})

test('scheduler: at most 5 in flight; a token already queued is not queued twice; the queue is bounded', async () => {
  const release = []
  const sent = []
  const s = new PingScheduler({
    send: (e) => new Promise(resolve => { sent.push(e.member); release.push(resolve) }),
    delay: () => 0,
    maxQueued: 20
  })
  for (let i = 0; i < 12; i++) assert.ok(s.add({ conversationId: 'c', member: 'm' + i, token: b4a.alloc(4, i) }))
  assert.ok(s.add({ conversationId: 'c', member: 'm0', token: b4a.alloc(4, 0) }), 'dedupe answers true')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(s.inFlight, 5)
  assert.equal(sent.length, 5)
  while (release.length) {
    release.shift()()
    await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(s.inFlight <= 5)
  }
  await s.idle()
  assert.equal(sent.length, 12, 'each token once')
  assert.equal(s.maxSeenInFlight, 5)
  for (let i = 0; i < 25; i++) s.add({ conversationId: 'c', member: 'x' + i, token: b4a.alloc(5, i) })
  assert.equal(s.dropped, 5)
  s.close()
})

test('client: registration and pings use the push-register and push-ping route classes', async (t) => {
  const p = await setup(t)
  const c = await client(p)
  t.after(() => c.close())
  assert.equal(await c.status(), 'none')
  assert.ok(await subscribe(c, p, 'me'))
  assert.equal(await c.status(), 'ok')
  p.clock.advance(1234567)
  const cap = await c.issue({ conversationId: 'conv', member: 'bob' })
  assert.equal(cap.token.byteLength, pushToken.TOKEN_BYTES)
  assert.ok(cap.expiresAt > p.clock.now() + 29 * DAY && cap.expiresAt <= p.clock.now() + 30 * DAY)
  assert.equal(cap.expiresAt % (60 * 60 * 1000), 0, 'the expiry is to the hour, so it does not date the minting')
  c.ping({ conversationId: 'conv', member: 'me', token: cap.token })
  await c.scheduler.idle()
  await p.push.sender.idle()
  assert.equal(c.stats.pinged, 1)
  assert.equal(p.svc.requests.length, 1)
  assert.deepEqual(p.calls.map(x => x.cls + ' ' + x.path), [
    'push-register ' + PUSH_PATHS.VAPID,
    'push-register ' + PUSH_PATHS.REGISTER,
    'push-register ' + PUSH_PATHS.STATUS,
    'push-ping ' + PUSH_PATHS.PING
  ])
})

test('client: tokens are distinct per member and minted without calling the server', async (t) => {
  const p = await setup(t)
  const c = await client(p)
  t.after(() => c.close())
  await subscribe(c, p, 'me')
  const before = p.calls.length
  const caps = new PushCaps({ kv: new MemoryKV(), ...c.seams(), now: p.clock.now })
  const one = await caps.capFor('conv', 'bob')
  const two = await caps.capFor('conv', 'carol')
  const again = await caps.capFor('conv', 'bob')
  assert.equal(p.calls.length, before, 'no server call to issue')
  assert.ok(!b4a.equals(one.token, two.token))
  assert.ok(b4a.equals(one.token, again.token), 'kept while valid')
  assert.deepEqual(pushToken.parse(one.token).id, pushToken.parse(two.token).id)
})

test('client: a ping answered 410 tells the messenger to forget the token', async (t) => {
  const p = await setup(t)
  const c = await client(p)
  t.after(() => c.close())
  const gone = []
  c.seams().onGone((e) => gone.push(e))
  const dead = pushToken.mint({ id: b4a.alloc(16, 1), tokenKey: b4a.alloc(32, 2), tokenId: b4a.alloc(8, 3), expiresAt: p.clock.now() + DAY })
  c.ping({ conversationId: 'conv', member: 'alice', token: dead })
  await c.scheduler.idle()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(c.stats.gone, 1)
  assert.deepEqual(gone.map(e => e.member), ['alice'])
})

test('removal: revoke only queues; the next flush revokes at the server; a failed flush keeps the queue', async (t) => {
  const p = await setup(t)
  const kv = new MemoryKV()
  const c = await client(p, { kv })
  t.after(() => c.close())
  await subscribe(c, p, 'me')
  const caps = new PushCaps({ kv: new MemoryKV(), ...c.seams(), now: p.clock.now })
  const forBob = await caps.capFor('conv', 'bob')
  const forCarol = await caps.capFor('conv', 'carol')
  const ping = (token) => p.raw('/v1/push/ping', { body: { token: Buffer.from(token).toString('base64url') } })

  const calls = p.calls.length
  assert.ok(await caps.memberRemoved('conv', 'bob'))
  assert.equal(p.calls.length, calls, 'nothing sent until the next append or reconnect')
  assert.equal((await ping(forBob.token)).status, 202)

  // The server is unreachable for one flush: the revocation stays queued, durably.
  const realCall = c.call
  c.call = async () => { const e = new Error('offline'); e.status = undefined; throw e }
  await c.flush()
  c.call = realCall
  const restarted = await client(p, { kv })
  t.after(() => restarted.close())
  assert.equal(restarted.state.revocations.length, 1)
  await restarted.flush()
  assert.equal(restarted.state.revocations.length, 0)
  p.clock.advance(60000)
  assert.equal((await ping(forBob.token)).status, 410, 'bob can no longer ping')
  assert.equal((await ping(forCarol.token)).status, 202, 'carol still can')
})

test('re-subscribing retires the old subscription: its tokens die and members get fresh ones', async (t) => {
  const p = await setup(t)
  const c = await client(p)
  t.after(() => c.close())
  await subscribe(c, p, 'first')
  const caps = new PushCaps({ kv: new MemoryKV(), ...c.seams(), now: p.clock.now })
  const old = await caps.capFor('conv', 'bob')
  await subscribe(c, p, 'second')
  await c.flush()
  assert.equal(c.state.retired.length, 0, 'the old one was unregistered')
  const fresh = await caps.capFor('conv', 'bob')
  assert.ok(!b4a.equals(old.token, fresh.token), 'valid() refused the old one, so a fresh one was issued')
  assert.equal((await p.raw('/v1/push/ping', { body: { token: Buffer.from(old.token).toString('base64url') } })).status, 410)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: Buffer.from(fresh.token).toString('base64url') } })).status, 202)
  assert.equal(p.push.store.size, 1)
})

test('tokens are re-issued once half their life is gone', async (t) => {
  const p = await setup(t)
  const c = await client(p)
  t.after(() => c.close())
  await subscribe(c, p, 'me')
  const caps = new PushCaps({ kv: new MemoryKV(), ...c.seams(), now: p.clock.now })
  const first = await caps.capFor('conv', 'bob')
  p.clock.advance(14 * DAY)
  assert.ok(b4a.equals((await caps.capFor('conv', 'bob')).token, first.token))
  p.clock.advance(2 * DAY)
  const second = await caps.capFor('conv', 'bob')
  assert.ok(!b4a.equals(second.token, first.token))

  // Bob still holds the first token, valid for 14 more days: removal revokes both.
  const ping = (token) => p.raw('/v1/push/ping', { body: { token: Buffer.from(token).toString('base64url') } })
  assert.ok(await caps.memberRemoved('conv', 'bob'))
  await c.flush()
  assert.equal((await ping(first.token)).status, 410, 'the replaced token is revoked too')
  assert.equal((await ping(second.token)).status, 410)
})

test('VAPID rotation: status says stale-key, the client re-subscribes with the new key, the old one is unregistered', async (t) => {
  const svc = await fakePushService()
  t.after(() => svc.close())
  const c0 = clock()
  const oldKey = VapidKey.generate()
  const before = await startPush({ service: svc, clock: c0, keys: new VapidKeys({ current: oldKey }), dataDir: true })
  const kv = new MemoryKV()
  const seam = { call: (...a) => before.call(...a) }
  const c = new PushClient({ call: (...a) => seam.call(...a), kv, now: c0.now, delay: () => 0 })
  await c.ready()
  t.after(() => c.close())
  await c.register({ endpoint: svc.endpoint('dev'), keys: subscriptionKeys(), vapidKey: await c.vapidKey() })
  before.push.store.save()
  await before.push.close()

  const after = await startPush({ service: svc, clock: c0, keys: new VapidKeys({ current: VapidKey.generate(), previous: oldKey }), dataDir: before.dataDir })
  t.after(async () => { await after.push.close(); require('fs').rmSync(before.dataDir, { recursive: true, force: true }) })
  seam.call = (...a) => after.call(...a)
  assert.equal(await c.status(), 'stale-key')
  assert.equal(c.registered, false)
  const newKey = await c.vapidKey()
  assert.notEqual(newKey, oldKey.publicKeyText)
  // The browser makes a new subscription (new endpoint) with the new key.
  await c.register({ endpoint: svc.endpoint('dev-new'), keys: subscriptionKeys(), vapidKey: newKey })
  await c.flush()
  assert.equal(await c.status(), 'ok')
  assert.equal(after.push.store.size, 1, 'the stale subscription was unregistered')
})

test('turning notifications off unregisters at the server and stops issuing', async (t) => {
  const p = await setup(t)
  const c = await client(p)
  t.after(() => c.close())
  await subscribe(c, p, 'me')
  await c.unregister()
  assert.equal(p.push.store.size, 0)
  assert.equal(await c.issue({ conversationId: 'c', member: 'm' }), null)
  assert.equal(await c.status(), 'none')
})

test('delivery: above 50 members with tokens, a random 50 are pinged; at or below 50, all', async () => {
  const run = async (n) => {
    const pinged = []
    const tokens = {}
    for (let i = 0; i < n; i++) tokens['m' + i] = b4a.alloc(45, i)
    const m = { self: 'me', push: { tokens: async () => tokens }, pushPing: async (e) => { pinged.push(e) } }
    const d = new Delivery({ messenger: m, client: null, kv: new MemoryKV(), now: Date.now, timers: { setTimeout, clearTimeout } })
    const members = [...Object.keys(tokens), 'no-token-1', 'no-token-2']
    await d._ping({ id: 'conv' }, members)
    return pinged
  }
  assert.equal(MAX_PINGS, 50)
  const small = await run(50)
  assert.equal(small.length, 50)
  const sets = []
  for (let k = 0; k < 4; k++) {
    const big = await run(80)
    assert.equal(big.length, 50)
    assert.equal(new Set(big.map(e => e.member)).size, 50, 'distinct members')
    assert.ok(big.every(e => e.member.startsWith('m') && b4a.equals(e.token, b4a.alloc(45, Number(e.member.slice(1))))))
    sets.push(big.map(e => e.member).sort().join())
  }
  assert.ok(new Set(sets).size > 1, 'a different random 50 each time')
})

// A large group driven through Delivery itself: appends, then the 30 s check.
// `online` members are in the view but never reached; the rest are absent.
// Randomness is seeded, so a run is repeatable.
function bigGroup ({ size = 120, online = new Set(), seed = 1 } = {}) {
  let s = seed >>> 0
  const random = (n) => {
    s = (s + 0x6D2B79F5) >>> 0
    let x = s
    x = Math.imul(x ^ (x >>> 15), x | 1)
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61)
    return Math.floor((((x ^ (x >>> 14)) >>> 0) / 4294967296) * n)
  }
  const others = []
  for (let i = 1; i < size; i++) others.push('m' + i)
  const tokens = {}
  for (const r of others) tokens[r] = b4a.alloc(45, Number(r.slice(1)))
  const core = 'aa'.repeat(32)
  const state = { id: 'conv', order: ['me', ...others], members: new Map([['me', { current: { key: core } }]]) }
  const view = { fallback: false, isOnline: r => online.has(r), heldBy: () => 0, reached: () => false }
  const pinged = []
  const log = [] // [member, when]
  const errors = []
  const m = {
    self: 'me',
    states: new Map([['conv', state]]),
    views: new Map([['conv', view]]),
    sessions: new Map(),
    sync: { entry: () => null, openWriter: async () => null },
    push: { tokens: async () => tokens },
    pushPing: async (e) => { pinged.push(e.member); log.push([e.member, now]) },
    emit: (name, err) => { if (name === 'warning') errors.push(err) }
  }
  let now = 1e9
  const d = new Delivery({ messenger: m, client: null, kv: new MemoryKV(), now: () => now, timers: { setTimeout, clearTimeout }, options: { random } })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  let length = 0
  // One message: its append, then its 30 s check. Returns who it pinged.
  // Messages are `gap` apart, by default past the per-member cooldown.
  const message = async ({ gap = PING_COOLDOWN_MS } = {}) => {
    const from = pinged.length
    await d.onAppend(state, { coreKey: core, length: ++length, index: 0, epoch: 0 })
    await settle()
    now += 31 * 1000
    await d._run(d.records.get(core))
    await settle()
    now += Math.max(0, gap - 31 * 1000)
    return pinged.slice(from)
  }
  return { message, others, errors, d, log }
}

test('delivery: in a 120-member group, every absent member is pinged over later messages, none starved', async () => {
  const g = bigGroup({ seed: 7 })
  const first = await g.message()
  assert.equal(first.length, MAX_PINGS)
  const missed = new Set(g.others.filter(r => !first.includes(r)))
  assert.equal(missed.size, 69)
  for (let k = 0; k < 20; k++) {
    const got = await g.message()
    assert.equal(got.length, MAX_PINGS, 'message ' + (k + 2) + ' pings a fresh 50 of the members not caught up')
    assert.equal(new Set(got).size, got.length, 'each member at most once per message')
    for (const r of got) missed.delete(r)
  }
  assert.equal(missed.size, 0, 'members outside the first pick were pinged later: ' + [...missed].join())
  assert.deepEqual(g.errors, [])
})

test('delivery: one message never pings more than 50, across its append and its 30 s check', async () => {
  // 59 absent (registered at the append), 60 in the view but not reached
  // (registered at the 30 s check).
  const online = new Set()
  for (let i = 60; i < 120; i++) online.add('m' + i)
  for (const seed of [1, 2, 3]) {
    const g = bigGroup({ online, seed })
    for (let k = 0; k < 3; k++) {
      const got = await g.message()
      assert.equal(got.length, MAX_PINGS, 'seed ' + seed + ' message ' + (k + 1))
      assert.equal(new Set(got).size, got.length)
    }
    assert.deepEqual(g.errors, [])
  }
})

test('delivery: at or below 50 not caught up, every one is pinged for each message', async () => {
  const online = new Set()
  for (let i = 11; i < 120; i++) online.add('m' + i)
  // m1..m10 absent; the rest in the view and not reached, so late at the check.
  const g = bigGroup({ size: 30, online })
  for (let k = 0; k < 3; k++) {
    const got = await g.message()
    assert.equal(got.length, 29, 'each of the 29 members, once')
    assert.equal(new Set(got).size, 29)
  }
})

test('delivery: a reopened tab never pings more than 50 for a message, through its look again', async () => {
  // A record left with blocks unsent, its 30 s check already run: resume()
  // checks it again with a check that has no `pinged` (as one saved before
  // `pinged` existed). m1 is reached only through a neighbour, so a look
  // again follows every 5 s; the other 118 are absent.
  const others = []
  for (let i = 1; i < 120; i++) others.push('m' + i)
  const tokens = {}
  for (const r of others) tokens[r] = b4a.alloc(45, Number(r.slice(1)))
  const core = 'aa'.repeat(32)
  const state = { id: 'conv', order: ['me', ...others], members: new Map([['me', { current: { key: core } }]]) }
  const view = { fallback: false, isOnline: () => false, heldBy: () => 0, reached: r => r === 'm1' }
  const pinged = []
  const m = {
    self: 'me',
    states: new Map([['conv', state]]),
    views: new Map([['conv', view]]),
    sessions: new Map(),
    sync: { entry: () => null, openWriter: async () => null },
    push: { tokens: async () => tokens },
    pushPing: async (e) => { pinged.push(e.member) },
    emit: () => {}
  }
  const kv = new MemoryKV()
  const need = {}
  for (const r of others) need[r] = 1
  await kv.put('v3/delivery-index', [core])
  await kv.put('v3/delivery/' + core, { conv: 'conv', core, index: 0, epoch: 0, length: 1, need, known: {}, sticky: [], pending: [], registered: false, start: 0, lastSeq: 0, sent: 0, delivered: 0, checks: [], failures: 0, dirty: false })
  let now = 1e9
  const noTimer = { setTimeout: () => 0, clearTimeout () {}, setInterval: () => 0, clearInterval () {} }
  const d = new Delivery({ messenger: m, client: null, kv, now: () => now, timers: noTimer })
  await d.ready()
  now += 21 * 1000
  d.resume()
  const settle = () => new Promise(resolve => setImmediate(resolve))
  await d._busy.get(core)
  await settle()
  assert.equal(pinged.length, MAX_PINGS)
  for (let k = 0; k < 3; k++) {
    now += 5 * 1000
    await d._run(d.records.get(core))
    await settle()
  }
  assert.ok(d.records.get(core).checks.length > 0, 'the look again is still running')
  assert.equal(pinged.length, MAX_PINGS, 'no more pings for this message from its look again')
  assert.equal(new Set(pinged).size, MAX_PINGS)
})

test('delivery: each member is pinged at most once per conversation every 2 minutes; pings inside the cooldown are dropped', async () => {
  assert.equal(PING_COOLDOWN_MS, 2 * 60 * 1000)
  // Messages 31 s apart in a 120-member group, everyone absent.
  const g = bigGroup({ seed: 3 })
  for (let k = 0; k < 12; k++) {
    const got = await g.message({ gap: 31 * 1000 })
    assert.ok(got.length <= MAX_PINGS)
  }
  const last = new Map()
  for (const [r, at] of g.log) {
    if (last.has(r)) assert.ok(at - last.get(r) >= PING_COOLDOWN_MS, r + ' pinged twice inside the cooldown')
    last.set(r, at)
  }
  assert.ok(g.log.length < 12 * MAX_PINGS, 'pings inside the cooldown were dropped')
  const missed = g.others.filter(r => !last.has(r))
  assert.deepEqual(missed, [], 'the cooldown starves no one')
  // Dropped, not queued: with no new message, nothing goes out once the cooldowns end.
  const before = g.log.length
  const settle = () => new Promise(resolve => setImmediate(resolve))
  for (let k = 0; k < 6; k++) {
    await g.d._run(g.d.records.get('aa'.repeat(32)))
    await settle()
  }
  assert.equal(g.log.length, before)
  assert.deepEqual(g.errors, [])
})

test('delivery: a member back online after the cooldown gets the next message\'s ping', async () => {
  // One absent member, m1. Its claim (heldBy) shows what it holds while it is online.
  const core = 'aa'.repeat(32)
  const state = { id: 'conv', order: ['me', 'm1'], members: new Map([['me', { current: { key: core } }]]) }
  let online = false
  let held = 0
  const view = { fallback: false, isOnline: () => online, heldBy: () => (online ? held : 0), reached: () => false }
  const pinged = []
  const m = {
    self: 'me',
    states: new Map([['conv', state]]),
    views: new Map([['conv', view]]),
    sessions: new Map(),
    sync: { entry: () => null, openWriter: async () => null },
    push: { tokens: async () => ({ m1: b4a.alloc(45, 1) }) },
    pushPing: async (e) => { pinged.push(now) },
    emit: () => {}
  }
  let now = 1e9
  const d = new Delivery({ messenger: m, client: null, kv: new MemoryKV(), now: () => now, timers: { setTimeout, clearTimeout } })
  const settle = () => new Promise(resolve => setImmediate(resolve))
  let length = 0
  const message = async () => {
    await d.onAppend(state, { coreKey: core, length: ++length, index: 0, epoch: 0 })
    await settle()
    now += 31 * 1000
    await d._run(d.records.get(core))
    await settle()
  }

  await message()
  assert.equal(pinged.length, 1, 'pinged for the first message')
  // m1 comes online and catches up, then leaves again.
  online = true
  held = length
  await d._run(d.records.get(core))
  online = false
  now += 30 * 1000
  await message()
  assert.equal(pinged.length, 1, 'inside the cooldown: no ping')
  now += PING_COOLDOWN_MS
  await message()
  assert.equal(pinged.length, 2, 'after the cooldown the next message pings again')
})
