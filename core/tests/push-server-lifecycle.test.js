'use strict'

/**
 * The push sender over time (plan b3, e): retention (30 days without a
 * successful delivery, time compressed), revocations ending with their token,
 * VAPID rotation with and without the previous key, persistence across a
 * restart, the subscription bound, and replacement by endpoint.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { startPush, fakePushService, clock } = require('./helpers/push-fixtures')
const { VapidKey, VapidKeys } = require('../../server/push/vapid')
const tokens = require('../../server/push/token')

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

function tokenFor (reg, now, ttl = 30 * DAY) {
  return tokens.mint({ id: Buffer.from(reg.id, 'base64url'), tokenKey: Buffer.from(reg.tokenKey, 'base64url'), tokenId: crypto.randomBytes(8), expiresAt: now + ttl }).toString('base64url')
}

async function setup (t, opts) {
  const p = await startPush(opts)
  t.after(() => p.stop())
  return p
}

test('retention: 30 days with no successful delivery drops a subscription; a delivery restarts the clock', async (t) => {
  const p = await setup(t)
  const idle = (await p.register('idle')).json
  const used = (await p.register('used')).json
  const failing = (await p.register('failing')).json
  p.svc.answers.set('/push/failing', 500)

  p.clock.advance(20 * DAY)
  await p.raw('/v1/push/ping', { body: { token: tokenFor(used, p.clock.now()) } })
  await p.raw('/v1/push/ping', { body: { token: tokenFor(failing, p.clock.now()) } })
  await p.push.sender.idle()

  p.clock.advance(10 * DAY - 2 * HOUR)
  p.push.sweep()
  assert.equal(p.push.store.size, 3, 'nothing goes before 30 days')

  p.clock.advance(4 * HOUR)
  p.push.sweep()
  assert.ok(!p.push.store.get(Buffer.from(idle.id, 'base64url').toString('hex')), 'idle for 30 days: dropped')
  assert.ok(!p.push.store.get(Buffer.from(failing.id, 'base64url').toString('hex')), 'only failed deliveries: dropped')
  assert.ok(p.push.store.get(Buffer.from(used.id, 'base64url').toString('hex')), 'delivered 10 days ago: kept')

  p.clock.advance(20 * DAY + 2 * HOUR)
  p.push.sweep()
  assert.equal(p.push.store.size, 0, '30 days after its last delivery: dropped')
  assert.equal((await p.raw('/v1/push/status', { body: { id: used.id, secret: used.secret } })).status, 410)
})

test('retention: a revocation lives only until its token expires', async (t) => {
  const p = await setup(t)
  const reg = (await p.register('dev')).json
  const token = tokenFor(reg, p.clock.now(), 2 * DAY)
  await p.raw('/v1/push/revoke', { body: { id: reg.id, secret: reg.secret, tokens: [token] } })
  assert.equal(p.push.store.revocations, 1)
  p.clock.advance(DAY)
  p.push.sweep()
  assert.equal(p.push.store.revocations, 1)
  assert.equal((await p.raw('/v1/push/ping', { body: { token } })).status, 410)
  p.clock.advance(DAY + 1000)
  p.push.sweep()
  assert.equal(p.push.store.revocations, 0)
  assert.equal((await p.raw('/v1/push/ping', { body: { token } })).status, 410, 'expired: still refused')
})

test('rotation with the previous key loaded: old subscriptions still get pushes signed with the old key, and are told to re-subscribe', async (t) => {
  const svc = await fakePushService()
  t.after(() => svc.close())
  const c = clock()
  const oldKey = VapidKey.generate()
  const newKey = VapidKey.generate()
  const before = await startPush({ service: svc, clock: c, keys: new VapidKeys({ current: oldKey }), dataDir: true })
  const reg = (await before.register('old')).json
  before.push.store.save()
  const dataDir = before.dataDir
  await before.push.close()

  const after = await startPush({ service: svc, clock: c, keys: new VapidKeys({ current: newKey, previous: oldKey }), dataDir })
  t.after(async () => { await after.push.close(); require('fs').rmSync(dataDir, { recursive: true, force: true }) })
  const vapid = await after.raw('/v1/push/vapid', { method: 'GET' })
  assert.equal(vapid.json.key, newKey.publicKeyText)

  const st = await after.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })
  assert.equal(st.status, 410)
  assert.equal(st.json.error, 'stale-key')

  assert.equal((await after.raw('/v1/push/ping', { body: { token: tokenFor(reg, c.now()) } })).status, 202)
  await after.push.sender.idle()
  const auth = svc.requests.at(-1).headers.authorization
  assert.ok(auth.endsWith('k=' + oldKey.publicKeyText), 'signed with the key the subscription was made under')

  // Registering with the old key is refused; with the new one it works.
  const old = await after.register('again', { vapidKey: oldKey.publicKeyText })
  assert.equal(old.status, 410)
  assert.equal(old.json.error, 'stale-key')
  assert.equal((await after.register('again')).status, 201)
})

test('rotation without the previous key: old subscriptions are stale, pings answered 410, nothing sent', async (t) => {
  const svc = await fakePushService()
  t.after(() => svc.close())
  const c = clock()
  const before = await startPush({ service: svc, clock: c, dataDir: true })
  const reg = (await before.register('old')).json
  before.push.store.save()
  await before.push.close()
  const after = await startPush({ service: svc, clock: c, dataDir: before.dataDir })
  t.after(async () => { await after.push.close(); require('fs').rmSync(before.dataDir, { recursive: true, force: true }) })
  assert.equal((await after.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })).json.error, 'stale-key')
  assert.equal((await after.raw('/v1/push/ping', { body: { token: tokenFor(reg, c.now()) } })).status, 410)
  await after.push.sender.idle()
  assert.equal(svc.requests.length, 0)
  // The client unregisters the stale one once it has re-subscribed.
  assert.equal((await after.raw('/v1/push/unregister', { body: { id: reg.id, secret: reg.secret } })).status, 200)
  assert.equal(after.push.store.size, 0)
})

test('persistence: subscriptions and revocations survive a restart; junk in the file is skipped', async (t) => {
  const svc = await fakePushService()
  t.after(() => svc.close())
  const c = clock()
  const keys = new VapidKeys({ current: VapidKey.generate() })
  const first = await startPush({ service: svc, clock: c, keys, dataDir: true })
  const reg = (await first.register('dev')).json
  const revoked = tokenFor(reg, c.now())
  await first.raw('/v1/push/revoke', { body: { id: reg.id, secret: reg.secret, tokens: [revoked] } })
  await first.push.close() // close flushes a pending save

  const fs = require('fs')
  const path = require('path')
  const file = path.join(first.dataDir, 'subscriptions.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  data.subs.push({ id: 'zz' }, null, 7, { ...data.subs[0], id: '00'.repeat(16), endpointHash: 'ab'.repeat(32) })
  fs.writeFileSync(file, JSON.stringify(data))

  const second = await startPush({ service: svc, clock: c, keys, dataDir: first.dataDir })
  t.after(async () => { await second.push.close(); fs.rmSync(first.dataDir, { recursive: true, force: true }) })
  assert.equal(second.push.store.size, 1)
  assert.ok(second.push.metrics().counters.loadSkipped >= 3)
  assert.equal((await second.raw('/v1/push/ping', { body: { token: revoked } })).status, 410)
  assert.equal((await second.raw('/v1/push/ping', { body: { token: tokenFor(reg, c.now()) } })).status, 202)
  assert.equal((await second.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })).status, 200)
})

test('a corrupt data file does not stop the server', async (t) => {
  const fs = require('fs')
  const path = require('path')
  const os = require('os')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-push-'))
  fs.writeFileSync(path.join(dir, 'subscriptions.json'), '{not json')
  const p = await setup(t, { dataDir: dir })
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  assert.equal(p.push.store.size, 0)
  assert.equal((await p.register('fresh')).status, 201)
})

test('the same endpoint registered again replaces the old subscription and its tokens', async (t) => {
  const p = await setup(t)
  const first = (await p.register('same')).json
  const second = (await p.register('same')).json
  assert.equal(p.push.store.size, 1)
  assert.notEqual(first.id, second.id)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(first, p.clock.now()) } })).status, 410)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(second, p.clock.now()) } })).status, 202)
})

test('when full, the oldest never-delivered subscription is evicted; working ones never are', async (t) => {
  const p = await setup(t, { config: { maxSubscriptions: 3 } })
  const a = (await p.register('a')).json
  await p.raw('/v1/push/ping', { body: { token: tokenFor(a, p.clock.now()) } })
  await p.push.sender.idle()
  p.clock.advance(2 * HOUR)
  const b = (await p.register('b')).json
  p.clock.advance(2 * HOUR)
  const c = (await p.register('c')).json
  p.clock.advance(2 * HOUR)
  assert.equal((await p.register('d')).status, 201)
  const has = (r) => !!p.push.store.get(Buffer.from(r.id, 'base64url').toString('hex'))
  assert.ok(has(a), 'a delivered: kept')
  assert.ok(!has(b), 'b: oldest never delivered, evicted')
  assert.ok(has(c))

  // All delivered: a newcomer is refused rather than evicting one that works.
  for (const r of [c]) await p.raw('/v1/push/ping', { body: { token: tokenFor(r, p.clock.now()) } })
  const d = [...p.push.store.subs.values()].find(r => r.endpoint.endsWith('/d'))
  p.push.store.delivered(d)
  await p.push.sender.idle()
  const full = await p.register('e')
  assert.equal(full.status, 503)
  assert.equal(p.push.store.size, 3)
})
