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
const { Delivery, MAX_PINGS } = require('../lib/v3/delivery')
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
