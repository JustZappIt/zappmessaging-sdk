'use strict'

/**
 * Unit tests for the browser seams (M5), each on its own: the crypto fill
 * against sodium-native, the HTTP seam's route classes, the relay link
 * source's reconnect, silence and early-frame handling (fake sockets and
 * timers), the online set, the storage progress and the sealed KV.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const nodePath = require('path')
const b4a = require('b4a')
const native = require('sodium-native')
const fill = require('../lib/browser/sodium')
const { corePost, jsonCall, ROUTE_CLASSES, LINK_ROUTE_CLASSES } = require('../lib/browser/http')
const { RelayLinks } = require('../lib/browser/relay-links')
const { OnlineSet } = require('../lib/v3/online')
const { IdbKV } = require('../lib/browser/idb-kv')
const IdbStorage = require('../lib/idb-storage')
const stubPath = require('../lib/browser/stubs/path')
const stubFs = require('../lib/browser/stubs/fs')
const { newFactory, testKey, rawBytes } = require('./helpers/idb-test-utils')

// ── crypto ─────────────────────────────────────────────────────────────────

function nativeNoclamp (n, p) {
  const q = b4a.alloc(32)
  native.crypto_scalarmult_ed25519_noclamp(q, n, p)
  return q
}

function fillNoclamp (n, p) {
  const q = b4a.alloc(32)
  fill.crypto_scalarmult_ed25519_noclamp(q, n, p)
  return q
}

test('crypto fill: crypto_scalarmult_ed25519_noclamp matches sodium-native', () => {
  for (let i = 0; i < 64; i++) {
    const pk = b4a.alloc(32)
    const sk = b4a.alloc(64)
    native.crypto_sign_keypair(pk, sk)
    const n = b4a.alloc(32)
    native.randombytes_buf(n)
    if (i === 0) n.fill(0xff) // top bit set: cleared, not clamped
    assert.deepEqual(fillNoclamp(n, pk), nativeNoclamp(n, pk))
  }
  assert.equal(fill.crypto_scalarmult_ed25519_BYTES, native.crypto_scalarmult_ed25519_BYTES)
  assert.equal(fill.crypto_scalarmult_ed25519_SCALARBYTES, native.crypto_scalarmult_ed25519_SCALARBYTES)
})

test('crypto fill: noclamp refuses what libsodium refuses', () => {
  const pk = b4a.alloc(32)
  native.crypto_sign_keypair(pk, b4a.alloc(64))
  const zero = b4a.alloc(32)
  const identity = b4a.alloc(32)
  identity[0] = 1 // the neutral element: small order
  const n = b4a.alloc(32)
  native.randombytes_buf(n)
  // A mixed-order point (a good point plus one of order 8): not small order,
  // but off the prime-order subgroup. A non-canonical encoding (y = p + 2).
  // Scalars that reduce to zero: L, and 2^255 (only the bit that is cleared).
  const { ed25519 } = require('@noble/curves/ed25519.js')
  const order8 = ed25519.Point.fromHex('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a')
  const mixed = b4a.from(ed25519.Point.fromBytes(pk).add(order8).toBytes())
  const le = (x) => { const out = b4a.alloc(32); for (let i = 0; i < 32; i++, x >>= 8n) out[i] = Number(x & 0xffn); return out }
  const nonCanonical = le(2n ** 255n - 19n + 2n)
  const top = b4a.alloc(32)
  top[31] = 0x80
  const cases = [[zero, pk], [n, identity], [n, b4a.alloc(32, 0xff)], [n, mixed], [n, nonCanonical], [le(ed25519.Point.Fn.ORDER), pk], [top, pk]]
  for (const [scalar, point] of cases) {
    assert.throws(() => nativeNoclamp(scalar, point))
    assert.throws(() => fillNoclamp(scalar, point))
  }
})

test('crypto fill: Ed25519 DH agrees both ways on the fill, as noise-curve-ed uses it', () => {
  // noise-curve-ed's DH, which every relayed connection runs on the fill.
  const a = b4a.alloc(32)
  const as = b4a.alloc(64)
  const b = b4a.alloc(32)
  const bs = b4a.alloc(64)
  fill.crypto_sign_keypair(a, as)
  fill.crypto_sign_keypair(b, bs)
  // DH both ways (Ed25519 scalars from the secret keys, as noise-curve-ed derives them).
  const scalar = (sk) => {
    const h = b4a.alloc(64)
    fill.crypto_hash_sha512(h, sk.subarray(0, 32))
    h[0] &= 248; h[31] &= 127; h[31] |= 64
    return h.subarray(0, 32)
  }
  assert.deepEqual(fillNoclamp(scalar(as), b), fillNoclamp(scalar(bs), a))
})

test('crypto fill: randombytes_uniform is in range and not biased', () => {
  assert.equal(fill.randombytes_uniform(0), 0)
  assert.equal(fill.randombytes_uniform(1), 0)
  for (const bound of [2, 3, 7, 600000, 0xffffffff]) {
    for (let i = 0; i < 200; i++) {
      const r = fill.randombytes_uniform(bound)
      assert.ok(Number.isInteger(r) && r >= 0 && r < bound)
    }
  }
  const counts = new Array(10).fill(0)
  const N = 20000
  for (let i = 0; i < N; i++) counts[fill.randombytes_uniform(10)]++
  // Chi-square with 9 degrees of freedom: 27.9 is the 0.1 % tail.
  const chi = counts.reduce((acc, c) => acc + (c - N / 10) ** 2 / (N / 10), 0)
  assert.ok(chi < 27.9, 'chi-square ' + chi)
  assert.throws(() => fill.randombytes_uniform(-1), RangeError)
  assert.throws(() => fill.randombytes_uniform(2 ** 32), RangeError)
  assert.doesNotThrow(() => fill.requireRandom())
})

test('crypto fill: sodium-javascript covers every other function the browser path calls', () => {
  // The calls the v3 core, IdbStorage and the Holepunch stack make (M5 survey).
  const used = [
    'crypto_sign_keypair', 'crypto_sign_seed_keypair', 'crypto_sign_detached', 'crypto_sign_verify_detached',
    'crypto_sign_ed25519_pk_to_curve25519', 'crypto_sign_ed25519_sk_to_curve25519', 'crypto_box_seal',
    'crypto_box_seal_open', 'crypto_generichash', 'crypto_generichash_batch', 'crypto_scalarmult',
    'crypto_aead_chacha20poly1305_ietf_encrypt', 'crypto_aead_chacha20poly1305_ietf_decrypt',
    'crypto_stream_xor', 'crypto_secretstream_xchacha20poly1305_init_push', 'crypto_hash_sha512',
    'crypto_hash_sha256', 'randombytes_buf', 'sodium_memzero', 'crypto_kx_keypair'
  ]
  for (const name of used) assert.equal(typeof fill[name], 'function', name)
})

// ── HTTP seam ──────────────────────────────────────────────────────────────

function fakeRequest (reply) {
  const calls = []
  const request = async (req) => {
    calls.push(req)
    return reply(req)
  }
  return { request, calls }
}

const json = (obj) => new Uint8Array(b4a.from(JSON.stringify(obj)))

test('http seam: each core route goes under its own class, as JSON', async () => {
  const { request, calls } = fakeRequest(() => ({ status: 200, headers: [], body: json({ ok: true }) }))
  const post = corePost(request)
  for (const route of Object.keys(ROUTE_CLASSES)) assert.deepEqual(await post(route, { a: 1 }), { ok: true })
  assert.deepEqual(calls.map(c => [c.path, c.cls]), [
    ['/v3/blind/hold', 'hold'], ['/v3/blind/ack', 'ack'], ['/v3/put', 'mailbox-deposit'], ['/v3/list', 'mailbox-read'], ['/v3/ack', 'mailbox-read']
  ])
  for (const c of calls) {
    assert.equal(c.method, 'POST')
    assert.deepEqual(JSON.parse(c.body), { a: 1 })
  }
  await assert.rejects(post('v3/elsewhere', {}), /no route class/)

  // A group link's reads: the same paths under their own class, and nothing else.
  calls.length = 0
  const linkPost = corePost(request, { classes: LINK_ROUTE_CLASSES })
  for (const route of ['v3/list', 'v3/ack']) await linkPost(route, {})
  assert.deepEqual(calls.map(c => [c.path, c.cls]), [['/v3/list', 'mailbox-link-read'], ['/v3/ack', 'mailbox-link-read']])
  await assert.rejects(linkPost('v3/put', {}), /no route class/)
})

test('http seam: a refusal keeps its status, an empty answer is {}', async () => {
  const { request } = fakeRequest((req) => req.path === '/v3/blind/hold'
    ? { status: 403, headers: [], body: json({ error: 'stale' }) }
    : { status: 204, headers: [], body: new Uint8Array(0) })
  const post = corePost(request)
  await assert.rejects(post('v3/blind/hold', {}), (err) => err.status === 403 && /stale/.test(err.message))
  assert.deepEqual(await post('v3/put', {}), {})
  const call = jsonCall(request)
  await assert.rejects(call('not-a-class', '/x', {}), /unknown route class/)
  assert.deepEqual(await call('history-listing', '/v1/history', {}), {})
})

test('http seam: a refusal stops the core retrying, a 429 or a network error does not', async () => {
  const { BlindPeerClient } = require('../lib/v3/blind-peer-client')
  const reply = { 403: 'stale', 429: 'slow down', 500: 'oops' }
  const { request } = fakeRequest((req) => ({ status: Number(req.path.split('/').pop()), headers: [], body: json({ error: reply[req.path.split('/').pop()] }) }))
  const call = jsonCall(request)
  const errorOf = (status) => call('hold', '/x/' + status, {}).then(() => null, (err) => err)
  assert.equal(BlindPeerClient.refused(await errorOf(403)), true)
  assert.equal(BlindPeerClient.refused(await errorOf(429)), false)
  assert.equal(BlindPeerClient.refused(await errorOf(500)), false)
  assert.equal(BlindPeerClient.refused(new Error('network')), false)
})

// ── relay link source ──────────────────────────────────────────────────────

class FakeTimers {
  constructor () {
    this.now = 0
    this.list = []
    this.setTimeout = (fn, ms) => {
      const t = { at: this.now + ms, fn }
      this.list.push(t)
      return t
    }
    this.clearTimeout = (t) => { this.list = this.list.filter(x => x !== t) }
  }

  async advance (ms) {
    const end = this.now + ms
    for (;;) {
      this.list.sort((a, b) => a.at - b.at)
      const next = this.list[0]
      if (!next || next.at > end) break
      this.list.shift()
      this.now = next.at
      next.fn()
      await flush()
    }
    this.now = end
    await flush()
  }
}

async function flush () {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

class FakeSocket {
  constructor ({ openNow = false } = {}) {
    this.readyState = openNow ? 1 : 0
    this.listeners = {}
    this.sent = []
    this.binaryType = 'blob'
  }

  addEventListener (type, fn) { (this.listeners[type] ||= new Set()).add(fn) }
  removeEventListener (type, fn) { this.listeners[type]?.delete(fn) }
  emit (type, event = {}) { for (const fn of [...(this.listeners[type] || [])]) fn(event) }
  send (data) { this.sent.push(data) }
  open () { this.readyState = 1; this.emit('open') }
  close () {
    if (this.readyState >= 2) return
    this.readyState = 3
    this.emit('close')
  }
}

function linkSetup (opts = {}) {
  const timers = new FakeTimers()
  const sockets = []
  const links = new RelayLinks({
    open: () => {
      const s = new FakeSocket()
      sockets.push(s)
      return s
    },
    timers,
    random: () => 0,
    silenceMs: 45000,
    ...opts
  })
  const seen = []
  links.use((socket) => {
    const entry = { socket, frames: [], cleaned: false }
    socket.addEventListener('message', (e) => entry.frames.push(e.data))
    seen.push(entry)
    return () => { entry.cleaned = true }
  })
  return { timers, sockets, links, seen }
}

test('relay links: a hook gets each link open; frames sent with the open event are not lost', async () => {
  const { sockets, links, seen } = linkSetup()
  links.start()
  await flush()
  assert.equal(sockets.length, 1)
  // The open and the relay's first frame arrive in one task (as Node's ws does).
  sockets[0].open()
  sockets[0].emit('message', { data: 'first' })
  await flush()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].socket.readyState, 1)
  assert.equal(seen[0].socket.binaryType, 'arraybuffer')
  assert.deepEqual(seen[0].frames, ['first'])
  seen[0].socket.send('hi')
  assert.deepEqual(sockets[0].sent, ['hi'])
  links.stop()
})

test('relay links: a lost link reconnects with back-off, and its cleanup runs', async () => {
  const { timers, sockets, links, seen } = linkSetup()
  links.start()
  await flush()
  sockets[0].open()
  await flush()
  sockets[0].close()
  await flush()
  assert.equal(seen[0].cleaned, true)
  assert.equal(links.state, 'retrying')
  assert.equal(links.lost, 1)
  await timers.advance(799) // 1 s −20 %, with random() = 0
  assert.equal(sockets.length, 1)
  await timers.advance(1)
  assert.equal(sockets.length, 2)
  // A failed open backs off further: 2 s −20 %.
  sockets[1].close()
  await flush()
  await timers.advance(1599)
  assert.equal(sockets.length, 2)
  await timers.advance(1)
  assert.equal(sockets.length, 3)
  sockets[2].open()
  await flush()
  assert.equal(seen.length, 2)
  links.stop()
  assert.equal(seen[1].cleaned, true)
  await timers.advance(60000)
  assert.equal(sockets.length, 3, 'stopped: no reconnect')
})

test('relay links: silence drops the link; any frame keeps it', async () => {
  const { timers, sockets, links, seen } = linkSetup()
  links.start()
  await flush()
  sockets[0].open()
  await flush()
  await timers.advance(40000)
  sockets[0].emit('message', { data: 'ping' })
  await timers.advance(40000)
  assert.equal(seen[0].cleaned, false, 'a frame 40 s ago keeps it')
  await timers.advance(5001)
  assert.equal(seen[0].cleaned, true)
  assert.equal(sockets[0].readyState, 3)
  links.stop()
})

test('relay links: the client closing its socket counts as a lost link; open times out', async () => {
  const { timers, sockets, links, seen } = linkSetup({ openTimeoutMs: 25000 })
  links.start()
  await flush()
  sockets[0].open()
  await flush()
  const closed = []
  seen[0].socket.addEventListener('close', () => closed.push(true))
  seen[0].socket.close()
  await flush()
  assert.equal(seen[0].cleaned, true)
  assert.deepEqual(closed, [true])
  await timers.advance(1000)
  assert.equal(sockets.length, 2)
  // Never opens: given up after 25 s, then retried.
  await timers.advance(25000)
  assert.equal(sockets[1].readyState, 3)
  await timers.advance(2000)
  assert.equal(sockets.length, 3)
  // reconnect(delay) drops the link and comes back after the delay.
  sockets[2].open()
  await flush()
  links.reconnect(5000)
  await timers.advance(4999)
  assert.equal(sockets.length, 3)
  await timers.advance(1)
  assert.equal(sockets.length, 4)
  links.stop()
})

// ── online set ─────────────────────────────────────────────────────────────

function fakeMessenger () {
  const m = {
    closed: false,
    states: new Map(),
    sessions: new Map(),
    log: [],
    _state (id) {
      if (!m.states.has(id)) throw new Error('v3: unknown conversation ' + id)
      return m.states.get(id)
    },
    session (id) { return m.sessions.get(id) || null },
    async _startSession (state) { m.log.push('start ' + state.id); m.sessions.set(state.id, {}) },
    async _closeSession (id) { m.log.push('close ' + id); m.sessions.delete(id) }
  }
  for (const id of ['a', 'b', 'c']) m.states.set(id, { id, removed: false })
  return m
}

test('online set: within the cap, least recently opened goes first', async () => {
  const m = fakeMessenger()
  const online = new OnlineSet(m, { activeOnly: true, max: 2 })
  assert.equal(online.allows('a'), false)
  assert.deepEqual(await online.open('a'), [])
  assert.deepEqual(await online.open('b'), [])
  assert.deepEqual(await online.open('a'), []) // a is now the most recent
  assert.deepEqual(await online.open('c'), ['b'])
  assert.deepEqual(online.list(), ['a', 'c'])
  assert.deepEqual(m.log, ['start a', 'start b', 'close b', 'start c'])
  assert.equal(await online.close('a'), true)
  assert.equal(await online.close('a'), false)
  m.states.get('b').removed = true
  assert.deepEqual(await online.open('b'), [])
  assert.equal(online.has('b'), false, 'a conversation we were removed from stays offline')
  await assert.rejects(online.open('zz'), /unknown conversation/)
  assert.throws(() => new OnlineSet(m, { activeOnly: true, max: 0 }))
})

test('online set: off by default (Bare and Node keep every session)', async () => {
  const m = fakeMessenger()
  const online = new OnlineSet(m)
  assert.equal(online.allows('a'), true)
  assert.deepEqual(await online.open('a'), [])
  assert.deepEqual(m.log, [])
})

// ── storage ────────────────────────────────────────────────────────────────

test('idb storage: open reports progress while it decrypts the index', async () => {
  const indexedDB = newFactory()
  const key = testKey(3)
  let db = new IdbStorage('progress', { key, indexedDB })
  const batch = db.write()
  for (let i = 0; i < 5000; i++) batch.tryPut(b4a.from('k' + i), b4a.from('v' + i))
  await batch.flush()
  batch.destroy()
  await db.close()

  const events = []
  db = new IdbStorage('progress', { key, indexedDB, onprogress: (p) => events.push(p) })
  await db.ready()
  await db.close()
  assert.deepEqual(events[0], { phase: 'decrypt', done: 0, total: 5000 })
  assert.deepEqual(events[1], { phase: 'decrypt', done: 4096, total: 5000 })
  assert.deepEqual(events.at(-1), { phase: 'done', done: 5000, total: 5000 })

  // A throwing callback doesn't fail the open.
  db = new IdbStorage('progress', { key, indexedDB, onprogress: () => { throw new Error('ui gone') } })
  await db.ready()
  await db.close()
})

test('idb kv: the messenger state persists, sealed', async () => {
  const indexedDB = newFactory()
  const key = testKey(4)
  let kv = new IdbKV('chat.kv', { key, indexedDB, locks: null })
  assert.equal(await kv.get('v3/conversations'), null)
  await kv.put('v3/conversations', ['dm-secret-id'])
  await kv.put('v3/conv/x', { name: 'plain name' })
  await kv.del('v3/conv/x')
  await kv.close()

  kv = new IdbKV('chat.kv', { key, indexedDB, locks: null })
  assert.deepEqual(await kv.get('v3/conversations'), ['dm-secret-id'])
  assert.equal(await kv.get('v3/conv/x'), null)
  await kv.close()
  const raw = await rawBytes(indexedDB, 'chat.kv')
  assert.ok(!raw.includes(b4a.from('dm-secret-id')), 'values are sealed')
  assert.ok(!raw.includes(b4a.from('v3/conversations')), 'keys are sealed')
})

// ── stubs ──────────────────────────────────────────────────────────────────

test('path and fs stubs behave as hypercore-storage needs', async () => {
  for (const args of [['idb:zapp-chat', '..'], ['.', 'db'], ['idb:x', 'RECOVERING'], ['/a/b', '../c'], ['a', '..', '..', 'b']]) {
    assert.equal(stubPath.join(...args), nodePath.posix.join(...args), args.join(','))
  }
  for (const p of ['idb:x/db', '/a/b/c', 'a', '/']) assert.equal(stubPath.dirname(p), nodePath.posix.dirname(p), p)
  await assert.rejects(stubFs.promises.stat('idb:x/RECOVERING'), (err) => err.code === 'ENOENT')
  assert.equal(stubFs.existsSync('x'), false)
  assert.deepEqual(stubFs.readdirSync('x'), [])
})

// ── blind-peer add-core RPC ─────────────────────────────────────────────────

test('blind-peer wire: the add-core encodings match blind-peer-encodings, byte for byte', (t) => {
  const cenc = require('compact-encoding')
  const wire = require('../lib/browser/blind-peer-wire')
  let upstream
  try {
    upstream = require(require.resolve('blind-peer-encodings', { paths: [nodePath.join(__dirname, '..', '..', 'server')] }))
  } catch (_) {
    return t.skip('server/node_modules not installed (cd server && npm ci)')
  }
  const k = () => { const b = b4a.alloc(32); native.randombytes_buf(b); return b }
  const requests = [
    { key: k(), referrer: null, priority: 0, announce: false },
    { key: k(), referrer: k(), priority: 3, announce: true }
  ]
  for (const m of requests) {
    const ours = cenc.encode(wire.AddCoreEncoding.requestEncoding, m)
    assert.deepEqual(ours, cenc.encode(upstream.AddCoreEncoding.requestEncoding, m))
    assert.deepEqual(cenc.decode(wire.AddCoreEncoding.requestEncoding, ours), cenc.decode(upstream.AddCoreEncoding.requestEncoding, ours))
  }
  const records = [
    { key: k(), length: 3, bytesAllocated: 4096, updated: 1796861564627, active: 1796861564627, priority: 1, announce: false, referrer: null, blocksCleared: 0, bytesCleared: 0 },
    { key: k(), length: 0, bytesAllocated: 0, updated: 1, active: 2, priority: 0, announce: true, referrer: k(), blocksCleared: 5, bytesCleared: 900 }
  ]
  for (const m of records) {
    const ours = cenc.encode(wire.AddCoreEncoding.responseEncoding, m)
    assert.deepEqual(ours, cenc.encode(upstream.AddCoreEncoding.responseEncoding, m))
    assert.deepEqual(cenc.decode(wire.AddCoreEncoding.responseEncoding, ours), m)
  }
})

test('blind-peer link: a refused add-core rejects with the reason (it is not dropped silently)', async (t) => {
  const NoiseSecretStream = require('@hyperswarm/secret-stream')
  const cenc = require('compact-encoding')
  const ProtomuxRPC = require('protomux-rpc')
  const { addCore, refusal } = require('../lib/browser/blind-peer-link')
  const { FakeBlindPeer } = require('./helpers/v3-blind-peer')
  const bp = new FakeBlindPeer()
  t.after(() => bp.close())
  const client = new NoiseSecretStream(true, null, { keyPair: require('hypercore-crypto').keyPair() })
  const server = new NoiseSecretStream(false, null, { keyPair: bp.keyPair })
  client.rawStream.pipe(server.rawStream).pipe(client.rawStream)
  t.after(() => { client.destroy(); server.destroy() })
  await Promise.all([client.opened, server.opened])
  bp.serve(server) // as the DHT hands it over: after the handshake
  const rpc = new ProtomuxRPC(client, { id: bp.keyPair.publicKey, valueEncoding: cenc.none })

  const key = b4a.alloc(32, 7)
  await assert.rejects(addCore(rpc, client, key), (err) => err.refused === 'no-hold' && /add-core refused: no-hold/.test(err.message))
  assert.equal(bp.log.refused[0].reason, 'no hold')
  assert.equal(refusal(Object.assign(new Error('REQUEST_ERROR'), { cause: new Error('add-core refused: host-cap') })), 'host-cap')
  assert.equal(refusal(new Error('CHANNEL_CLOSED')), null)
  client.destroy()
  await assert.rejects(addCore(rpc, client, key), /link closed/)
})
