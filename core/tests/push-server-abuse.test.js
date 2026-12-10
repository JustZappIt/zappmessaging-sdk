'use strict'

/**
 * Abuse (plan g, the push row) and fuzzing: token spam, the per-subscription
 * daily cap, registration floods, revocation bounds, oversized and malformed
 * requests. Whatever arrives, the server answers and keeps running, and never
 * with a 500.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const net = require('net')
const { startPush, subscriptionKeys } = require('./helpers/push-fixtures')
const tokens = require('../../server/push/token')

const DAY = 24 * 60 * 60 * 1000

function tokenFor (reg, now, tokenId = crypto.randomBytes(8)) {
  return tokens.mint({ id: Buffer.from(reg.id, 'base64url'), tokenKey: Buffer.from(reg.tokenKey, 'base64url'), tokenId, expiresAt: now + 30 * DAY }).toString('base64url')
}

async function setup (t, opts) {
  const p = await startPush(opts)
  t.after(() => p.stop())
  return p
}

test('spam test: one token gets its burst, then 1 per 20 s; other tokens are unaffected', async (t) => {
  const p = await setup(t)
  const reg = (await p.register('victim')).json
  const spam = tokenFor(reg, p.clock.now())
  const statuses = []
  for (let i = 0; i < 10; i++) statuses.push((await p.raw('/v1/push/ping', { body: { token: spam } })).status)
  assert.deepEqual(statuses, [202, 202, 202, 429, 429, 429, 429, 429, 429, 429])
  assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(reg, p.clock.now()) } })).status, 202, "a different member's token still works")
  p.clock.advance(19000)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: spam } })).status, 429)
  p.clock.advance(1000)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: spam } })).status, 202)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: spam } })).status, 429)
  await p.push.sender.idle()
  assert.ok(p.svc.requests.length <= 2, 'spam coalesces into at most two pushes, got ' + p.svc.requests.length)
})

test('spam test: an issuer minting many tokens hits the per-subscription daily cap', async (t) => {
  const p = await setup(t, { config: { subscriptionDailyPings: 20 } })
  const reg = (await p.register('selfspam')).json
  const other = (await p.register('other')).json
  let accepted = 0
  for (let i = 0; i < 30; i++) if ((await p.raw('/v1/push/ping', { body: { token: tokenFor(reg, p.clock.now()) } })).status === 202) accepted++
  assert.equal(accepted, 20)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(other, p.clock.now()) } })).status, 202, 'other subscriptions unaffected')
  p.clock.advance(DAY)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(reg, p.clock.now()) } })).status, 202, 'the cap resets the next day')
})

test('registration flood: the global per-minute limit holds, and working subscriptions are never evicted', async (t) => {
  const p = await setup(t, { config: { registerPerMinute: 10, maxSubscriptions: 8 } })
  const real = (await p.register('real')).json
  await p.raw('/v1/push/ping', { body: { token: tokenFor(real, p.clock.now()) } })
  await p.push.sender.idle()
  const statuses = []
  for (let i = 0; i < 15; i++) statuses.push((await p.register('flood' + i)).status)
  assert.equal(statuses.filter(s => s === 201).length, 9)
  assert.ok(statuses.slice(9).every(s => s === 429))
  p.clock.advance(60000)
  for (let i = 15; i < 30; i++) await p.register('flood' + i)
  assert.ok(p.push.store.size <= 8)
  assert.equal((await p.raw('/v1/push/status', { body: { id: real.id, secret: real.secret } })).status, 200, 'the working subscription survived the flood')
})

test('revocation bounds: per subscription and in all; a refused batch can be retried', async (t) => {
  const p = await setup(t, { config: { maxRevocationsPerSubscription: 5, maxRevocationsTotal: 8 } })
  const a = (await p.register('a')).json
  const b = (await p.register('b')).json
  const batch = (reg, n) => Array.from({ length: n }, () => tokenFor(reg, p.clock.now()))
  assert.equal((await p.raw('/v1/push/revoke', { body: { id: a.id, secret: a.secret, tokens: batch(a, 5) } })).status, 200)
  const over = await p.raw('/v1/push/revoke', { body: { id: a.id, secret: a.secret, tokens: batch(a, 1) } })
  assert.equal(over.status, 503)
  assert.equal(over.json.error, 'revocations-full')
  assert.equal((await p.raw('/v1/push/revoke', { body: { id: b.id, secret: b.secret, tokens: batch(b, 3) } })).status, 200)
  assert.equal((await p.raw('/v1/push/revoke', { body: { id: b.id, secret: b.secret, tokens: batch(b, 1) } })).status, 503, 'the global bound')
  assert.equal(p.push.store.revocations, 8)
})

test('management calls per subscription are rate limited', async (t) => {
  const p = await setup(t, { config: { subscriptionHourlyCalls: 5 } })
  const reg = (await p.register('dev')).json
  const statuses = []
  for (let i = 0; i < 7; i++) statuses.push((await p.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })).status)
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429])
  p.clock.advance(60 * 60 * 1000)
  assert.equal((await p.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })).status, 200)
})

test('the global request guard answers 429 with Retry-After', async (t) => {
  const p = await setup(t, { config: { requestsPerMinute: 5 } })
  const statuses = []
  for (let i = 0; i < 7; i++) statuses.push((await p.raw('/v1/push/vapid', { body: {} })))
  assert.deepEqual(statuses.map(s => s.status), [200, 200, 200, 200, 200, 429, 429])
  assert.equal(statuses[6].headers.get('retry-after'), '20')
})

test('the send queue is bounded: excess pushes are dropped, not buffered', async (t) => {
  const p = await setup(t, { config: { sendQueueMax: 3, sendConcurrency: 1 } })
  const regs = []
  for (let i = 0; i < 8; i++) regs.push((await p.register('q' + i)).json)
  p.svc.delayMs = 300
  const statuses = await Promise.all(regs.map(r => p.raw('/v1/push/ping', { body: { token: tokenFor(r, p.clock.now()) } })))
  assert.ok(statuses.some(s => s.status === 503), statuses.map(s => s.status).join())
  await p.push.sender.idle()
  assert.ok(p.svc.requests.length <= 4)
  assert.ok(p.push.metrics().counters.pushesDropped >= 1)
})

test('oversized bodies are refused with 413 and the server stays up', async (t) => {
  const p = await setup(t)
  const big = await p.raw('/v1/push/register', { body: 'x'.repeat(100000) })
  assert.equal(big.status, 413)
  assert.equal((await p.raw('/v1/push/vapid', { method: 'GET' })).status, 200)
})

test('fuzz: malformed requests never crash the server or produce a 500', async (t) => {
  const p = await setup(t, { config: { requestsPerMinute: 100000, registerPerMinute: 100000 } })
  const reg = (await p.register('fuzz')).json
  const good = tokenFor(reg, p.clock.now())
  const rnd = (n) => crypto.randomBytes(n)
  const values = [
    null, true, 0, -1, 1e308, '', 'a', [], {}, [[[]]], { __proto__: { x: 1 } }, 'é'.repeat(50), '\u0000',
    rnd(45).toString('base64url'), rnd(16).toString('base64url'), rnd(32).toString('base64url'), good, good.slice(0, -1) + '_',
    'https://127.0.0.1/', 'javascript:alert(1)', subscriptionKeys(), Array(70).fill(good)
  ]
  const pick = () => values[crypto.randomInt(values.length)]
  const fields = ['token', 'id', 'secret', 'tokens', 'endpoint', 'keys', 'vapidKey', '__proto__', 'constructor']
  const routes = ['vapid', 'register', 'status', 'unregister', 'revoke', 'ping', 'x', '../ping', 'ping/']
  const statuses = new Map()
  for (let i = 0; i < 600; i++) {
    const route = routes[crypto.randomInt(routes.length)]
    let body
    switch (i % 4) {
      case 0: body = JSON.stringify(pick()); break
      case 1: body = JSON.stringify(Object.fromEntries(fields.filter(() => Math.random() < 0.5).map(f => [f, pick()]))); break
      case 2: body = rnd(crypto.randomInt(200)).toString('latin1'); break
      default: body = '{"token":' + JSON.stringify(pick()) + ',"id":' + JSON.stringify(reg.id) + ',"secret":' + JSON.stringify(reg.secret) + ',"tokens":' + JSON.stringify(pick()) + '}'
    }
    const method = ['POST', 'GET', 'PUT', 'OPTIONS', 'DELETE'][crypto.randomInt(5)]
    let res
    try {
      res = await fetch(p.url + '/v1/push/' + route, { method, headers: { 'content-type': 'application/json' }, body: ['GET'].includes(method) ? undefined : body })
      await res.text()
    } catch (err) {
      assert.fail('request failed: ' + err.message)
    }
    statuses.set(res.status, (statuses.get(res.status) || 0) + 1)
    assert.notEqual(res.status, 500, 'route ' + route + ' body ' + body.slice(0, 120))
  }
  // Raw garbage on the socket.
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => {
      const s = net.connect(Number(new URL(p.url).port), '127.0.0.1', () => s.end(rnd(300)))
      s.on('error', resolve)
      s.on('close', resolve)
      s.resume()
    })
  }
  // (The fuzz may legitimately have unregistered `reg`: it sends its secret.)
  assert.equal((await p.raw('/v1/push/vapid', { method: 'GET' })).status, 200, 'still serving')
  assert.equal((await p.register('after-fuzz')).status, 201)
  assert.ok(statuses.size >= 4, 'the fuzz reached several outcomes: ' + [...statuses.keys()].join())
  assert.equal(p.push.metrics().counters['httpError.500'], undefined)
})
