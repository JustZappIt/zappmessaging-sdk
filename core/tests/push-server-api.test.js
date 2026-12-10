'use strict'

/**
 * The push sender's API (P1, plan e): registration and its validation, CORS,
 * the empty-body VAPID push and its headers, what each push-service answer
 * does, revocation, and that nothing secret reaches metrics or logs. Every
 * push goes to an in-process fake push service.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { startPush, subscriptionKeys, SUBJECT, ORIGIN } = require('./helpers/push-fixtures')
const tokens = require('../../server/push/token')

const DAY = 24 * 60 * 60 * 1000

function tokenFor (reg, now, { tokenId = crypto.randomBytes(8), ttl = 30 * DAY } = {}) {
  return tokens.mint({
    id: Buffer.from(reg.id, 'base64url'),
    tokenKey: Buffer.from(reg.tokenKey, 'base64url'),
    tokenId,
    expiresAt: now + ttl
  }).toString('base64url')
}

async function setup (t, opts) {
  const p = await startPush(opts)
  t.after(() => p.stop())
  return p
}

test('vapid: the current public key, by GET or POST', async (t) => {
  const p = await setup(t)
  const get = await p.raw('/v1/push/vapid', { method: 'GET' })
  const post = await p.raw('/v1/push/vapid', { body: {} })
  assert.equal(get.status, 200)
  assert.equal(get.json.key, p.keys.current.publicKeyText)
  assert.equal(post.json.key, p.keys.current.publicKeyText)
  assert.equal(Buffer.from(get.json.key, 'base64url').length, 65)
})

test('register: returns id, secret and token key; validates every field', async (t) => {
  const p = await setup(t)
  const ok = await p.register('a')
  assert.equal(ok.status, 201)
  assert.equal(Buffer.from(ok.json.id, 'base64url').length, 16)
  assert.equal(Buffer.from(ok.json.secret, 'base64url').length, 32)
  assert.equal(Buffer.from(ok.json.tokenKey, 'base64url').length, 32)
  assert.ok(ok.json.maxTokenTtlMs >= 30 * DAY)

  const keys = subscriptionKeys()
  const vapidKey = p.keys.current.publicKeyText
  const bad = [
    { endpoint: 'ftp://127.0.0.1/x', keys, vapidKey },
    { endpoint: 'https://evil.example/x', keys, vapidKey },
    { endpoint: p.svc.endpoint('x') + '#frag', keys, vapidKey },
    { endpoint: 'http://user:pw@127.0.0.1/x', keys, vapidKey },
    { endpoint: p.svc.endpoint('x'.repeat(2000)), keys, vapidKey },
    { endpoint: p.svc.endpoint('x'), keys: { ...keys, p256dh: keys.p256dh.slice(4) }, vapidKey },
    { endpoint: p.svc.endpoint('x'), keys: { ...keys, auth: 'AAAA' }, vapidKey },
    { endpoint: p.svc.endpoint('x'), keys: { p256dh: Buffer.alloc(65, 5).toString('base64url'), auth: keys.auth }, vapidKey },
    { endpoint: p.svc.endpoint('x'), vapidKey },
    { endpoint: 42, keys, vapidKey }
  ]
  for (const body of bad) {
    const res = await p.raw('/v1/push/register', { body })
    assert.ok([400, 403].includes(res.status), JSON.stringify(body).slice(0, 80) + ' → ' + res.status)
  }
  assert.equal(p.push.store.size, 1)
})

test('register: endpoints only on allowed push-service hosts (no SSRF)', async (t) => {
  const p = await setup(t, { config: { endpointHosts: ['fcm.googleapis.com', '.push.apple.com'], insecureEndpointsForTests: false } })
  const keys = subscriptionKeys()
  const vapidKey = p.keys.current.publicKeyText
  const allowed = ['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QABC', 'https://api.push.apple.com/x']
  for (const endpoint of allowed) assert.equal((await p.raw('/v1/push/register', { body: { endpoint, keys, vapidKey } })).status, 201, endpoint)
  const refused = [
    'https://push.apple.com.evil.example/x', 'https://fcm.googleapis.com.evil/x', 'https://127.0.0.1/x', 'https://192.168.1.1/x',
    'https://localhost/x', 'https://fcm.googleapis.com:8443/x', 'http://fcm.googleapis.com/x', 'https://[::1]/x'
  ]
  for (const endpoint of refused) assert.ok([400, 403].includes((await p.raw('/v1/push/register', { body: { endpoint, keys, vapidKey } })).status), endpoint)
})

test('ping: one empty-body push with VAPID, TTL 3600 and Topic msg', async (t) => {
  const p = await setup(t)
  const reg = (await p.register('dev1')).json
  const res = await p.raw('/v1/push/ping', { body: { token: tokenFor(reg, p.clock.now()) } })
  assert.equal(res.status, 202)
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, 1)
  const r = p.svc.requests[0]
  assert.equal(r.method, 'POST')
  assert.equal(r.path, '/push/dev1')
  assert.equal(r.bytes, 0)
  assert.equal(r.headers['content-length'], '0')
  assert.equal(r.headers.ttl, '3600')
  assert.equal(r.headers.topic, 'msg')
  assert.equal(r.headers.urgency, 'high')
  assert.equal(r.headers['content-encoding'], undefined)

  // RFC 8292: vapid t=<ES256 JWT>, k=<the public key>; aud is the push service's origin.
  const m = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(r.headers.authorization)
  assert.ok(m, r.headers.authorization)
  assert.equal(m[2], p.keys.current.publicKeyText)
  const [h, c, s] = m[1].split('.')
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { typ: 'JWT', alg: 'ES256' })
  const claims = JSON.parse(Buffer.from(c, 'base64url'))
  assert.equal(claims.aud, p.svc.base)
  assert.equal(claims.sub, SUBJECT)
  const nowS = Math.floor(p.clock.now() / 1000)
  assert.ok(claims.exp > nowS && claims.exp <= nowS + 24 * 3600)
  const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: Buffer.from(m[2], 'base64url').subarray(1, 33).toString('base64url'), y: Buffer.from(m[2], 'base64url').subarray(33).toString('base64url') }, format: 'jwk' })
  assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + c), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')))
})

test('vapid: the JWT cache stays bounded however many push-service hosts there are', () => {
  const { VapidKey } = require('../../server/push/vapid')
  const key = VapidKey.generate()
  for (let i = 0; i < 1000; i++) key.authorization('https://h' + i + '.notify.windows.com/w/x', SUBJECT, Date.now())
  assert.ok(key._jwts.size <= 256, 'wildcard hosts must not grow the cache without bound: ' + key._jwts.size)
})

test('ping: a dead token is answered 410; a malformed one 400', async (t) => {
  const p = await setup(t)
  const reg = (await p.register('dev1')).json
  const now = p.clock.now()
  const other = (await p.register('dev2')).json
  const forged = tokens.mint({ id: Buffer.from(reg.id, 'base64url'), tokenKey: Buffer.from(other.tokenKey, 'base64url'), tokenId: crypto.randomBytes(8), expiresAt: now + DAY }).toString('base64url')
  const unknown = tokens.mint({ id: crypto.randomBytes(16), tokenKey: crypto.randomBytes(32), tokenId: crypto.randomBytes(8), expiresAt: now + DAY }).toString('base64url')
  const expired = tokenFor(reg, now, { ttl: -1000 })
  const tooLong = tokenFor(reg, now, { ttl: 40 * DAY })
  for (const token of [forged, unknown, expired, tooLong]) assert.equal((await p.raw('/v1/push/ping', { body: { token } })).status, 410)
  for (const token of ['', 'abc', 42, null, tokenFor(reg, now) + 'A', Buffer.alloc(45).toString('base64')]) {
    assert.equal((await p.raw('/v1/push/ping', { body: { token } })).status, 400, String(token))
  }
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, 0)
})

test('404 or 410 from the push service drops the subscription; its tokens then get 410', async (t) => {
  for (const status of [404, 410]) {
    const p = await startPush()
    try {
      const reg = (await p.register('gone')).json
      p.svc.answers.set('/push/gone', status)
      const token = tokenFor(reg, p.clock.now())
      assert.equal((await p.raw('/v1/push/ping', { body: { token } })).status, 202)
      await p.push.sender.idle()
      assert.equal(p.push.store.size, 0)
      assert.equal((await p.raw('/v1/push/ping', { body: { token } })).status, 410)
      assert.equal((await p.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })).status, 410)
    } finally {
      await p.stop()
    }
  }
})

test('401/403 from the push service mark the subscription stale; 429 backs off that host; 5xx is dropped', async (t) => {
  const p = await setup(t, { config: { coalesceMs: 0 } })
  const a = (await p.register('a')).json
  p.svc.answers.set('/push/a', 403)
  await p.raw('/v1/push/ping', { body: { token: tokenFor(a, p.clock.now()) } })
  await p.push.sender.idle()
  const st = await p.raw('/v1/push/status', { body: { id: a.id, secret: a.secret } })
  assert.equal(st.status, 410)
  assert.equal(st.json.error, 'stale-key')

  const b = (await p.register('b')).json
  p.svc.answers.set('/push/b', { status: 429, headers: { 'retry-after': '120' } })
  await p.raw('/v1/push/ping', { body: { token: tokenFor(b, p.clock.now()) } })
  await p.push.sender.idle()
  const c = (await p.register('c')).json
  const before = p.svc.requests.length
  assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(c, p.clock.now()) } })).status, 202)
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, before, 'backed off: nothing sent to that host')
  p.clock.advance(121000)
  await p.raw('/v1/push/ping', { body: { token: tokenFor(c, p.clock.now()) } })
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, before + 1)

  const d = (await p.register('d')).json
  p.svc.answers.set('/push/d', 500)
  await p.raw('/v1/push/ping', { body: { token: tokenFor(d, p.clock.now()) } })
  await p.push.sender.idle()
  assert.equal(p.push.store.size, 4, 'a 5xx keeps the subscription')
  assert.ok(p.push.metrics().counters.pushesFailed >= 1)
})

test('pings to one subscription coalesce into one push plus at most one trailing push', async (t) => {
  const p = await setup(t, { config: { coalesceMs: 300 } })
  const reg = (await p.register('busy')).json
  for (let i = 0; i < 3; i++) {
    assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(reg, p.clock.now()) } })).status, 202)
  }
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, 1)
  p.clock.advance(1000)
  await new Promise(resolve => setTimeout(resolve, 450))
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, 2, 'one trailing push')
})

test('status, unregister and revoke need the secret', async (t) => {
  const p = await setup(t)
  const reg = (await p.register('dev')).json
  const wrong = crypto.randomBytes(32).toString('base64url')
  assert.equal((await p.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })).status, 200)
  for (const route of ['status', 'unregister', 'revoke']) {
    const res = await p.raw('/v1/push/' + route, { body: { id: reg.id, secret: wrong, tokens: [tokenFor(reg, p.clock.now())] } })
    assert.equal(res.status, 403, route)
  }
  assert.equal(p.push.store.size, 1)
  assert.equal((await p.raw('/v1/push/unregister', { body: { id: reg.id, secret: reg.secret } })).status, 200)
  assert.equal(p.push.store.size, 0)
  assert.equal((await p.raw('/v1/push/unregister', { body: { id: reg.id, secret: reg.secret } })).status, 200, 'idempotent')
  assert.equal((await p.raw('/v1/push/status', { body: { id: reg.id, secret: reg.secret } })).status, 410)
})

test('revoke: only the revoked token stops; foreign tokens are counted invalid', async (t) => {
  const p = await setup(t)
  const reg = (await p.register('dev')).json
  const other = (await p.register('other')).json
  const now = p.clock.now()
  const kept = tokenFor(reg, now)
  const removed = tokenFor(reg, now)
  const res = await p.raw('/v1/push/revoke', { body: { id: reg.id, secret: reg.secret, tokens: [removed, tokenFor(other, now), 'junk'] } })
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, { revoked: 1, invalid: 2 })
  assert.equal((await p.raw('/v1/push/ping', { body: { token: removed } })).status, 410)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: kept } })).status, 202)
  assert.equal((await p.raw('/v1/push/ping', { body: { token: tokenFor(other, now) } })).status, 202, "another subscription's token is untouched")
  for (const tokensField of [[], 'x', Array(65).fill(kept)]) {
    assert.equal((await p.raw('/v1/push/revoke', { body: { id: reg.id, secret: reg.secret, tokens: tokensField } })).status, 400)
  }
})

test('CORS: only the configured origin; requests without Origin are served', async (t) => {
  const p = await setup(t)
  const pre = await p.raw('/v1/push/ping', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN)
  assert.match(pre.headers.get('access-control-allow-headers'), /content-type/)
  const evil = await p.raw('/v1/push/vapid', { method: 'GET', headers: { origin: 'https://evil.example' } })
  assert.equal(evil.status, 403)
  assert.equal(evil.headers.get('access-control-allow-origin'), null)
  const preEvil = await p.raw('/v1/push/ping', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })
  assert.equal(preEvil.status, 403)
  const ok = await p.raw('/v1/push/vapid', { method: 'GET', headers: { origin: ORIGIN } })
  assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN)
  assert.equal((await p.raw('/v1/push/vapid', { method: 'GET' })).status, 200)
  assert.equal((await p.raw('/v1/push/nope', { body: {} })).status, 404)
  assert.equal((await p.raw('/v1/push/ping', { method: 'PUT', body: {} })).status, 405)
})

test('metrics, logs and the data file carry no IP, endpoint, token, key or secret', async (t) => {
  const p = await setup(t, { dataDir: true, config: { metricsIntervalMs: 0 } })
  const reg = (await p.register('secretpath-123')).json
  const token = tokenFor(reg, p.clock.now())
  await p.raw('/v1/push/ping', { body: { token } })
  await p.raw('/v1/push/revoke', { body: { id: reg.id, secret: reg.secret, tokens: [token] } })
  await p.push.sender.idle()
  p.push.store.save()
  const text = JSON.stringify(p.push.metrics()) + p.logs.join('\n')
  for (const needle of ['secretpath', '127.0.0.1', reg.id, reg.secret, reg.tokenKey, token, Buffer.from(reg.id, 'base64url').toString('hex')]) {
    assert.ok(!text.includes(needle), 'metrics leak ' + needle)
  }
  const fs = require('fs')
  const path = require('path')
  const file = path.join(p.dataDir, 'subscriptions.json')
  const saved = fs.readFileSync(file, 'utf8')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.ok(!saved.includes(reg.secret) && !saved.includes(Buffer.from(reg.secret, 'base64url').toString('hex')), 'only the secret hash is stored')
  assert.ok(!saved.includes('p256dh') && !saved.includes('auth'), 'browser keys are not stored')
  for (const sub of JSON.parse(saved).subs) {
    assert.equal(sub.since % 3600000, 0, 'times kept to the hour')
    assert.equal(sub.lastOk % 3600000, 0)
  }
})
