'use strict'

/**
 * P1 on the browser seams (M5): with modules resolved as in the web bundle
 * (sodium-javascript), createWebMessenger({ push: { enabled: true } }) builds
 * the push client on the same route-classed HTTP seam (jsonCall over W7's
 * transport.request) and the sealed KV. Its calls go out under push-register
 * and push-ping; tokens minted with the browser's crypto match the server.
 */

// Test-side Node modules load before the browser resolver is installed.
const test = require('node:test')
const assert = require('node:assert/strict')
const { IDBFactory } = require('fake-indexeddb')
const { startPush, subscriptionKeys, clock } = require('./helpers/push-fixtures')
const serverToken = require('../../server/push/token')
require('./helpers/browser-env')

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { createWebMessenger } = require('../browser')
const pushToken = require('../lib/v3/push-token')

/** W7's transport.request, forwarding the push classes to the local push sender. */
function transport (p) {
  const calls = []
  async function request ({ cls, path, method, headers, body }) {
    calls.push({ cls, path })
    assert.equal(method, 'POST')
    assert.ok(['push-register', 'push-ping'].includes(cls), 'only push classes here, got ' + cls)
    const res = await fetch(p.url + path, { method, headers, body })
    return { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()) }
  }
  return { request, calls }
}

test('browser crypto mints the same token bytes as the server', () => {
  const o = { id: b4a.alloc(16, 0x11), tokenKey: b4a.alloc(32, 0x22), tokenId: b4a.alloc(8, 0x33), expiresAt: 1800000000000 }
  assert.equal(b4a.toString(pushToken.mint(o), 'hex'), serverToken.mint(o).toString('hex'))
})

test('createWebMessenger with push: the client runs on the HTTP seam, under push-register and push-ping', async (t) => {
  const p = await startPush({ clock: clock(Date.now()) })
  t.after(() => p.stop())
  const tr = transport(p)
  const web = createWebMessenger({
    identity: hcrypto.keyPair(),
    storage: { key: hcrypto.randomBytes(32), indexedDB: new IDBFactory(), locks: null },
    relay: { links: () => { throw new Error('no relay in this test') } },
    http: { request: tr.request },
    push: { enabled: true, delay: () => 0 }
  })
  t.after(() => web.close())
  const m = await web.open()
  assert.ok(web.push, 'web.push is the client')

  const vapidKey = await web.push.vapidKey()
  await web.push.register({ endpoint: p.svc.endpoint('browser'), keys: subscriptionKeys(), vapidKey })
  assert.equal(await web.push.status(), 'ok')

  // The messenger issues through it: a token the server accepts.
  const cap = await m.push.capFor('conv', 'bob')
  assert.equal(cap.token.byteLength, pushToken.TOKEN_BYTES)
  web.push.ping({ conversationId: 'conv', member: 'me', token: cap.token })
  await web.push.scheduler.idle()
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, 1)

  // Revocation through the seam; the state lives in the sealed KV.
  await m.push.memberRemoved('conv', 'bob')
  assert.equal((await web.kv.get('v3/push-client')).revocations.length, 1)
  await web.push.flush()
  assert.equal((await p.raw('/v1/push/ping', { body: { token: Buffer.from(cap.token).toString('base64url') } })).status, 410)

  // A 410 from the server surfaces through jsonCall's HttpError as 'gone'.
  p.push.store.subs.clear()
  assert.equal(await web.push.status(), 'gone')

  assert.deepEqual([...new Set(tr.calls.map(c => c.cls))].sort(), ['push-ping', 'push-register'])
  assert.ok(tr.calls.filter(c => c.cls === 'push-ping').every(c => c.path === '/v1/push/ping'))
})

test('without push.enabled no client is made and nothing is called', async (t) => {
  const calls = []
  const web = createWebMessenger({
    identity: hcrypto.keyPair(),
    storage: { key: hcrypto.randomBytes(32), indexedDB: new IDBFactory(), locks: null },
    relay: { links: () => { throw new Error('no relay in this test') } },
    http: { request: async (req) => { calls.push(req.cls); return { status: 200, headers: [], body: new Uint8Array(0) } } }
  })
  t.after(() => web.close())
  const m = await web.open()
  assert.equal(web.push, null)
  assert.equal(await m.push.capFor('conv', 'bob'), null)
  assert.ok(!calls.some(c => String(c).startsWith('push')))
})
