'use strict'

/**
 * M8: the HTTP listener of the blind-peer API. CORS only for the configured
 * web origin, bounded bodies, every malformed request answered and none of
 * them able to take the process down, and nothing identifying logged.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const net = require('net')
const crypto = require('hypercore-crypto')
const hold = require('../lib/v3/hold')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { writerCore, signed, ackOf } = require('./helpers/blind-api-fixtures')

const ORIGIN = 'https://app.example'

async function call (bp, path, { method = 'POST', headers = {}, body } = {}) {
  const response = await fetch(bp.base + path.replace(/^\//, ''), { method, headers, body })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch (_) {}
  return { status: response.status, headers: response.headers, json }
}

function raw (bp, payload) {
  const { port } = new URL(bp.base)
  return new Promise(resolve => {
    const socket = net.connect(Number(port), '127.0.0.1', () => socket.end(payload))
    let out = ''
    socket.on('data', d => { out += d })
    socket.on('error', () => resolve(out))
    socket.on('close', () => resolve(out))
  })
}

test('CORS: the web origin only; preflight answered for the API routes alone', async t => {
  const bp = await startRealBlindPeer(t)
  const pre = await call(bp, 'v3/blind/hold', { method: 'OPTIONS', headers: { origin: ORIGIN, 'access-control-request-method': 'POST' } })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN)
  assert.equal(pre.headers.get('access-control-allow-methods'), 'POST')
  assert.equal(pre.headers.get('access-control-allow-headers'), 'content-type')

  const evil = await call(bp, 'v3/blind/hold', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } })
  assert.equal(evil.status, 403)
  assert.equal(evil.headers.get('access-control-allow-origin'), null)
  assert.equal((await call(bp, 'v3/blind/other', { method: 'OPTIONS', headers: { origin: ORIGIN } })).status, 403)

  const w = await writerCore(t, 1)
  const body = JSON.stringify(await signed(bp, w.core, { tokens: [crypto.randomBytes(32)] }))
  const refused = await call(bp, 'v3/blind/hold', { headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body })
  assert.equal(refused.status, 403)
  assert.equal(await bp.api.state.get('h', w.key), null, 'a disallowed origin changes nothing')
  const ok = await call(bp, 'v3/blind/hold', { headers: { origin: ORIGIN, 'content-type': 'application/json' }, body })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN)
  assert.ok(await bp.api.state.get('h', w.key))
})

test('routes, methods and bodies: 404, 405, 413, 400, and a refused proof of work says the bits', async t => {
  const bp = await startRealBlindPeer(t, { api: { maxBodyBytes: 4096 } })
  assert.equal((await call(bp, 'nope')).status, 404)
  assert.equal((await call(bp, 'v3/blind/hold', { method: 'GET' })).status, 405)
  assert.equal((await call(bp, 'v3/blind/hold', { body: 'x'.repeat(10000) })).status, 413)
  for (const body of ['', '{', 'null', '[]', '"s"', '42']) {
    const r = await call(bp, 'v3/blind/hold', { body })
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.equal(typeof r.json.error, 'string')
  }
  const w = await writerCore(t, 1)
  const nopow = await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, w.core, { tokens: [crypto.randomBytes(32)], pow: false })) })
  assert.equal(nopow.status, 403)
  assert.equal(nopow.json.powBits, bp.api.config.powBits)
  const forged = await signed(bp, w.core, { tokens: [crypto.randomBytes(32)] })
  forged.budget = hold.MAX_BUDGET
  assert.equal((await call(bp, 'v3/blind/hold', { body: JSON.stringify(forged) })).status, 403, 'a body changed after signing')
  assert.equal((await call(bp, 'v3/blind/ack', { body: JSON.stringify(ackOf(w.core, 0, crypto.randomBytes(32))) })).status, 403, 'ack for a core not held')
})

test('fuzz: garbage on every route and on the socket is answered, and the server keeps serving', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 1)
  const good = await signed(bp, w.core, { tokens: [crypto.randomBytes(32)] })
  const fields = Object.keys(good)
  const weird = [null, true, -1, 1e308, NaN, '', 'zz', 'ff'.repeat(5000), [], [1, 2], {}, { a: { b: {} } }, Number.MAX_SAFE_INTEGER + 2]
  let n = 0
  for (const route of ['v3/blind/hold', 'v3/blind/ack']) {
    for (const field of [...fields, 'tokenHash', 'token', 'length', '__proto__']) {
      for (const value of weird) {
        const body = { ...good, [field]: value }
        const r = await call(bp, route, { body: JSON.stringify(body) })
        // A field the hold doesn't sign leaves it valid: accepted once, then a replay.
        const extra = route === 'v3/blind/hold' && !fields.includes(field)
        assert.ok([400, 403, 413, 429].includes(r.status) || (extra && r.status === 200), route + ' ' + field + ' → ' + r.status)
        n++
      }
    }
    for (let i = 0; i < 50; i++) {
      const r = await call(bp, route, { body: crypto.randomBytes(1 + (i * 37) % 2000) })
      assert.ok(r.status === 400 || r.status === 413)
    }
  }
  assert.ok(n > 100)
  for (const payload of ['GARBAGE\r\n\r\n', 'POST /v3/blind/hold HTTP/1.1\r\ncontent-length: abc\r\n\r\n', 'POST / HTTP/1.1\r\n' + 'x: y\r\n'.repeat(100) + '\r\n', '\x00\xff\x13']) {
    await raw(bp, payload)
  }
  assert.equal(bp.api.metrics().counters['http.500'] || 0, 0, 'no request reached the 500 path')
  // Another core is served after all that.
  const fresh = await writerCore(t, 1)
  const ok = await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, fresh.core, { tokens: [crypto.randomBytes(32)] })) })
  assert.equal(ok.status, 200, 'still serving')
})

test('aggregate rate limit answers 429 with retry-after', async t => {
  const bp = await startRealBlindPeer(t, { api: { maxRequestsPerMinute: 5 } })
  const statuses = []
  for (let i = 0; i < 8; i++) statuses.push((await call(bp, 'v3/blind/hold', { body: '{}' })).status)
  assert.deepEqual(statuses.slice(0, 5), [400, 400, 400, 400, 400])
  const limited = await call(bp, 'v3/blind/hold', { body: '{}' })
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '60')
})

test('logs and metrics are aggregate only: no address, key, token or body', async t => {
  const bp = await startRealBlindPeer(t)
  const w = await writerCore(t, 1)
  const token = crypto.randomBytes(32)
  const body = await signed(bp, w.core, { tokens: [token] })
  await bp.post('v3/blind/hold', body)
  await call(bp, 'v3/blind/hold', { body: 'not json' })
  bp.api.logMetrics()
  assert.ok(bp.lines.length > 0, 'metrics were logged')
  const text = bp.lines.join('\n') + JSON.stringify(bp.api.metrics())
  for (const secret of [w.key, body.sig, body.tokens[0], '127.0.0.1', '::1', 'not json']) {
    assert.ok(!text.includes(secret), 'leaked ' + secret.slice(0, 12))
  }
})

test('SR: a flood of junk can\'t 429 known writers and recipients; new cores share a bucket charged after proof of work', async t => {
  const bp = await startRealBlindPeer(t, { api: { newCoresPerMinute: 4 } })
  const w = await writerCore(t, 1)
  const a = crypto.randomBytes(32)
  await bp.post('v3/blind/hold', await signed(bp, w.core, { tokens: [a] }))
  // One client, 1,300 junk requests in a few seconds: more than the old
  // ceiling of 1,200 a minute over every request.
  for (let i = 0; i < 26; i++) {
    await Promise.all(Array.from({ length: 50 }, () => call(bp, 'v3/blind/hold', { body: '{}' })))
  }
  // The writer's renewal and the recipient's ack still go through.
  assert.equal((await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, w.core, { tokens: [a] })) })).status, 200)
  assert.equal((await call(bp, 'v3/blind/ack', { body: JSON.stringify(ackOf(w.core, 1, a)) })).status, 200)
  // Unstamped or unsigned holds for new cores don't spend the new-core bucket...
  for (let i = 0; i < 5; i++) {
    const junk = await writerCore(t, 1)
    assert.equal((await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, junk.core, { tokens: [a], pow: false })) })).status, 403)
  }
  // ...stamped ones do (the first hold above took one), and past it they
  // wait, while known cores don't.
  const statuses = []
  for (let i = 0; i < 4; i++) {
    const fresh = await writerCore(t, 1)
    statuses.push((await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, fresh.core, { tokens: [a] })) })).status)
  }
  assert.deepEqual(statuses, [200, 200, 200, 429])
  assert.equal((await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, w.core, { tokens: [a], seq: bp.clock.now() + 1 })) })).status, 200)
})

test('SR: releases of new cores, which need no proof of work, can\'t spend the new-core bucket', async t => {
  const bp = await startRealBlindPeer(t, { api: { newCoresPerMinute: 3 } })
  // Throwaway keys are free, and so is signing a release with one.
  const releases = []
  for (let i = 0; i < 4; i++) {
    const junk = await writerCore(t, 1)
    releases.push((await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, junk.core, { tokens: [], budget: 0, pow: false })) })).status)
  }
  assert.deepEqual(releases, [200, 200, 200, 429], 'releases of new cores have a bucket of their own')
  const honest = await writerCore(t, 1)
  assert.equal((await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, honest.core, { tokens: [crypto.randomBytes(32)] })) })).status, 200)
})

test('SR: a stamped hold the full blind peer refuses can\'t be replayed to spend the new-core bucket', async t => {
  const bp = await startRealBlindPeer(t, { api: { newCoresPerMinute: 3, maxHeldCores: 1 } })
  const first = await writerCore(t, 1)
  await bp.post('v3/blind/hold', await signed(bp, first.core, { tokens: [crypto.randomBytes(32)] }))
  // Full: one proof of work, sent again and again, leaves no record.
  const other = await writerCore(t, 1)
  const body = JSON.stringify(await signed(bp, other.core, { tokens: [crypto.randomBytes(32)] }))
  for (let i = 0; i < 3; i++) assert.equal((await call(bp, 'v3/blind/hold', { body })).status, 503)
  // Once a hold is released, a new core's first hold still goes through.
  await bp.post('v3/blind/hold', await signed(bp, first.core, { tokens: [], budget: 0, pow: false, seq: bp.clock.now() + 1 }))
  const honest = await writerCore(t, 1)
  assert.equal((await call(bp, 'v3/blind/hold', { body: JSON.stringify(await signed(bp, honest.core, { tokens: [crypto.randomBytes(32)] })) })).status, 200)
})
