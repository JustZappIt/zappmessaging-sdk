'use strict'

/**
 * The blind peer's v3 API, client and server checks (plan b2 points 6-9,
 * plan l scenario 6 and T-15): derived ack tokens, the manifest-carrying
 * signed hold with `ts`, forged holds and acks refused, replay after a purge
 * refused, addCore only after a hold, and the jittered ack queue.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const Hypercore = require('hypercore')
const b4a = require('b4a')
const c = require('compact-encoding')
const messages = require('hypercore/lib/messages')
const Verifier = require('hypercore/lib/verifier')
const hold = require('../lib/v3/hold')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')
const { AckQueue, MAX_DELAY_MS, MAX_ATTEMPTS } = require('../lib/v3/ack-queue')
const { BlindPeerClient } = require('../lib/v3/blind-peer-client')
const { MemoryKV } = require('../lib/v3/memory-kv')
const { FakeBlindPeer } = require('./helpers/v3-blind-peer')

const NOW = Date.UTC(2026, 11, 9, 12)
const writer = crypto.keyPair(b4a.alloc(32, 1))
const alice = crypto.keyPair(b4a.alloc(32, 2))
const bob = crypto.keyPair(b4a.alloc(32, 3))
const hex = (b) => b4a.toString(b, 'hex')
const coreKey = Hypercore.key(writer.publicKey, { version: 1 })

function signed (overrides = {}) {
  return hold.signHold(writer, { seq: NOW, ts: NOW, start: 0, budget: hold.BUDGET_UNIT, tokens: [tokenHash(ackToken(alice, hex(bob.publicKey), coreKey))], ...overrides })
}

test('ack tokens: both ends derive the same token, bound to the core and the pair', () => {
  const t1 = ackToken(alice, hex(bob.publicKey), coreKey)
  assert.ok(b4a.equals(t1, ackToken(bob, hex(alice.publicKey), coreKey)))
  assert.ok(!b4a.equals(t1, ackToken(alice, hex(bob.publicKey), b4a.alloc(32, 9))), 'another core, another token')
  assert.ok(!b4a.equals(t1, ackToken(alice, hex(writer.publicKey), coreKey)), 'another pair, another token')
  assert.ok(!b4a.equals(tokenHash(t1), t1))
})

test('hold: a valid hold verifies, carrying its manifest', () => {
  const body = signed()
  const parsed = hold.verifyHold(body, { now: NOW })
  assert.equal(parsed.core, hex(coreKey))
  assert.equal(parsed.signer, hex(writer.publicKey))
  assert.equal(body.manifest, b4a.toString(hold.manifestFor(writer.publicKey), 'base64'))
})

test('hold: forged, tampered or unsupported holds are refused', () => {
  const body = signed()
  const now = { now: NOW }
  // Signed by someone else's key under the writer's manifest.
  const other = crypto.keyPair()
  const forged = hold.signHold(other, { seq: NOW, ts: NOW, start: 0, budget: hold.BUDGET_UNIT, tokens: [] })
  assert.throws(() => hold.verifyHold({ ...forged, core: body.core, manifest: body.manifest }, now), /signature/)
  // Another manifest for the same core key.
  assert.throws(() => hold.verifyHold({ ...body, manifest: forged.manifest }, now), /hash to the core/)
  // Tampered fields.
  for (const field of ['seq', 'ts', 'start', 'budget']) {
    assert.throws(() => hold.verifyHold({ ...body, [field]: body[field] + 1 }, now), /signature/, field)
  }
  assert.throws(() => hold.verifyHold({ ...body, tokens: [] }, now), /signature/)
  assert.throws(() => hold.verifyHold({ ...body, tokens: [body.tokens[0], body.tokens[0]] }, now), /duplicate/)
  assert.throws(() => hold.verifyHold({ ...body, budget: hold.MAX_BUDGET + 1 }, now), /budget/)
  // A manifest that isn't quorum 1 with one ed25519 signer.
  const two = Verifier.createManifest({ version: 1, quorum: 2, signers: [{ publicKey: writer.publicKey }, { publicKey: other.publicKey }] })
  const twoKey = Hypercore.key(two)
  assert.throws(() => hold.verifyHold({ ...body, core: hex(twoKey), manifest: b4a.toString(c.encode(messages.manifest, two), 'base64') }, now), /quorum 1/)
  // ts: more than 10 minutes old, or from the future.
  assert.throws(() => hold.verifyHold(body, { now: NOW + hold.HOLD_MAX_AGE_MS + 1 }), /stale/)
  assert.throws(() => hold.verifyHold(body, { now: NOW - 3 * 60 * 1000 }), /stale/)
  // seq must beat the last one.
  assert.throws(() => hold.verifyHold(body, { now: NOW, lastSeq: NOW }), /replayed/)
  assert.ok(hold.verifyHold(body, { now: NOW, lastSeq: NOW - 1 }))
})

test('hold kinds: text stays v1 byte for byte; a media hold is v2, signed with its kind, within one unit', () => {
  const now = { now: NOW }
  const text = signed()
  assert.equal(text.v, 1)
  assert.equal('kind' in text, false)
  assert.deepEqual(signed({ kind: 'text' }), text, 'the default kind is text, as v1')
  assert.equal(hold.verifyHold(text, now).kind, 'text')

  const photo = signed({ kind: 'media' })
  assert.equal(photo.v, 2)
  assert.equal(photo.kind, 'media')
  assert.equal(hold.verifyHold(photo, now).kind, 'media')
  assert.notEqual(photo.sig, text.sig, 'the kind is signed')
  // The kind can't be changed or dropped without the writer's key.
  assert.throws(() => hold.verifyHold({ ...photo, kind: 'text' }, now), /signature/)
  assert.throws(() => hold.verifyHold({ ...photo, v: 1, kind: undefined }, now), /signature/)
  assert.throws(() => hold.verifyHold({ ...text, v: 2, kind: 'media' }, now), /signature/)
  assert.throws(() => hold.verifyHold({ ...photo, kind: 'video' }, now), /bad kind/)
  assert.throws(() => hold.verifyHold({ ...text, kind: 'text' }, now), /bad kind/, 'v1 carries no kind')
  assert.throws(() => hold.verifyHold({ ...text, v: 3 }, now), /unsupported version/)
  assert.throws(() => signed({ kind: 'video' }), /bad kind/)
  // A photo is one 1 MiB unit: a media hold can't declare more.
  assert.throws(() => signed({ kind: 'media', budget: 2 * hold.BUDGET_UNIT }), /budget/)
  assert.ok(hold.verifyHold(signed({ kind: 'media', budget: 0, tokens: [] }), now), 'a media release')
})

test('T-15: an old signed hold after a purge is refused, by its seq and by its ts', async (t) => {
  let now = NOW
  const bp = new FakeBlindPeer({ now: () => now })
  t.after(() => bp.close())
  const client = new BlindPeerClient(bp.transport())
  const first = signed()
  await client.hold(first)
  // The writer releases the core; the blind peer purges it, keeping a stub.
  await client.hold(signed({ seq: NOW + 1, ts: NOW + 1, tokens: [] }))
  assert.ok(!bp.records.has(first.core))
  assert.equal(bp.stubs.get(first.core), NOW + 1)
  // Replaying the first hold within 10 minutes: refused by seq.
  await assert.rejects(client.hold(first), (err) => err.status === 403 && /replayed/.test(err.message))
  // Replaying it later: refused by ts, whatever the stub says.
  now = NOW + hold.HOLD_MAX_AGE_MS + 1
  bp.stubs.clear()
  await assert.rejects(client.hold(first), /stale/)
  assert.ok(!bp.records.has(first.core))
})

test('acks: only a held token is accepted; addCore only after a hold', async (t) => {
  const bp = new FakeBlindPeer({ now: () => NOW })
  t.after(() => bp.close())
  const client = new BlindPeerClient(bp.transport())
  const link = await client.connect(crypto.keyPair())
  t.after(() => link.close())
  await assert.rejects(link.addCore(coreKey), /no valid hold/)

  await client.hold(signed())
  await link.addCore(coreKey)
  const good = ackToken(bob, hex(alice.publicKey), coreKey)
  await assert.rejects(client.ack(hold.ackBody(coreKey, 1, ackToken(bob, hex(writer.publicKey), coreKey))), /not held/)
  await assert.rejects(client.ack(hold.ackBody(coreKey, 1, crypto.randomBytes(32))), /not held/)
  await assert.rejects(client.ack(hold.ackBody(b4a.alloc(32, 5), 1, good)), /not held/, 'a token is bound to its core')
  await client.ack(hold.ackBody(coreKey, 1, good))
  assert.equal(bp.log.acks.length, 1)
  assert.ok(BlindPeerClient.refused(Object.assign(new Error('x'), { status: 403 })))
  assert.ok(!BlindPeerClient.refused(new Error('network')))
  assert.ok(!BlindPeerClient.refused(Object.assign(new Error('slow down'), { status: 429 })), 'a rate limit is retried')
})

function fakeTimers () {
  const t = { now: 0, list: [] }
  t.setTimeout = (fn, ms) => { const h = { at: t.now + ms, fn }; t.list.push(h); return h }
  t.clearTimeout = (h) => { t.list = t.list.filter(x => x !== h) }
  t.advance = async (ms) => {
    const end = t.now + ms
    for (;;) {
      t.list.sort((a, b) => a.at - b.at)
      const next = t.list[0]
      if (!next || next.at > end) break
      t.list.shift()
      t.now = next.at
      next.fn()
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    }
    t.now = end
  }
  return t
}

test('ack queue: one ack per core, each after its own random delay in [0, 10 min), never batched', async () => {
  const timers = fakeTimers()
  const sent = []
  const client = { ack: async (body) => { sent.push({ ...body, at: timers.now }) } }
  const delays = [540000, 12000, 300000]
  const queue = new AckQueue({ client, kv: new MemoryKV(), now: () => timers.now, timers, delay: () => delays.shift() })
  await queue.ready()
  const cores = [b4a.alloc(32, 1), b4a.alloc(32, 2), b4a.alloc(32, 3)]
  for (const core of cores) await queue.enqueue(core, 1, crypto.randomBytes(32))
  // A newer length for the same core replaces the queued one.
  await queue.enqueue(cores[0], 4, crypto.randomBytes(32))
  await timers.advance(MAX_DELAY_MS)
  assert.deepEqual(sent.map(s => [s.core, s.length, s.at]), [
    [hex(cores[1]), 1, 12000],
    [hex(cores[2]), 1, 300000],
    [hex(cores[0]), 4, 540000]
  ])
  assert.equal(queue.pending().length, 0)
})

test('ack queue: the default delays spread over [0, 10 min)', () => {
  const queue = new AckQueue({ client: {}, kv: new MemoryKV() })
  const samples = Array.from({ length: 400 }, () => queue.delay())
  assert.ok(samples.every(d => d >= 0 && d < MAX_DELAY_MS))
  const buckets = new Set(samples.map(d => Math.floor(d / 60000)))
  assert.ok(buckets.size >= 9, 'spread across the window, got ' + buckets.size + ' minute buckets')
})

test('ack queue: a network failure is retried after a fresh delay; a refusal or MAX_ATTEMPTS drops it; it survives a restart', async () => {
  const timers = fakeTimers()
  const kv = new MemoryKV()
  let mode = 'down'
  const calls = []
  const client = {
    ack: async (body) => {
      calls.push(timers.now)
      if (mode === 'down') throw new Error('network')
      if (mode === 'refuse') throw Object.assign(new Error('not held'), { status: 403 })
    }
  }
  const queue = new AckQueue({ client, kv, now: () => timers.now, timers, delay: () => 1000 })
  await queue.enqueue(b4a.alloc(32, 1), 1, crypto.randomBytes(32))
  await timers.advance(2500)
  assert.equal(calls.length, 2)
  queue.close()

  // Restart: the queued ack is still there and goes out.
  const again = new AckQueue({ client, kv, now: () => timers.now, timers, delay: () => 1000 })
  await again.ready()
  assert.equal(again.pending().length, 1)
  mode = 'refuse'
  await timers.advance(5000)
  assert.equal(again.pending().length, 0, 'refused: dropped')

  mode = 'down'
  await again.enqueue(b4a.alloc(32, 2), 1, crypto.randomBytes(32))
  await timers.advance(1000 * (MAX_ATTEMPTS + 2))
  assert.equal(again.pending().length, 0, 'gave up after MAX_ATTEMPTS')
})

test('hold start: the first block a pending recipient lacks, back to an earlier block when a lagging recipient is registered later', async () => {
  const { Delivery } = require('../lib/v3/delivery')
  const posted = []
  const client = { hold: async (body) => { posted.push(body) } }
  const messenger = { self: hex(alice.publicKey), identity: alice, emit: () => {} }
  const delivery = new Delivery({ messenger, client, kv: new MemoryKV(), now: () => NOW, timers: { setTimeout, clearTimeout, setInterval, clearInterval } })
  delivery._upload = async () => {}
  const entry = { core: { keyPair: writer, byteLength: 100 } }
  const carol = crypto.keyPair(b4a.alloc(32, 4))
  const b = hex(bob.publicKey)
  const cHex = hex(carol.publicKey)
  const rec = { conv: 'c', core: hex(coreKey), length: 5, known: { [b]: 4, [cHex]: 1 }, pending: [b], registered: false, start: 0, lastSeq: 0, failures: 0, dirty: true }
  await delivery._syncHold(rec, {}, entry)
  assert.equal(posted[0].start, 4)
  rec.pending.push(cHex) // carol was online but behind, and is registered later
  rec.dirty = true
  await delivery._syncHold(rec, {}, entry)
  assert.equal(posted[1].start, 1, 'the blind peer must fetch what carol lacks')
})

test('a held core that grows past its declared budget gets a new hold with a larger one', async () => {
  const { Delivery } = require('../lib/v3/delivery')
  const posted = []
  const client = { hold: async (body) => { posted.push(body) }, heldLength: () => 0 }
  const self = hex(alice.publicKey)
  const b = hex(bob.publicKey)
  const entry = { key: hex(coreKey), core: { keyPair: writer, byteLength: 100 } }
  const state = { id: 'c', members: new Map([[self, { current: { key: hex(coreKey) } }]]) }
  const messenger = {
    self,
    identity: alice,
    emit: () => {},
    states: new Map([['c', state]]),
    views: new Map(),
    sessions: new Map(),
    sync: { entry: () => entry }
  }
  const delivery = new Delivery({ messenger, client, kv: new MemoryKV(), now: () => NOW, timers: { setTimeout, clearTimeout, setInterval, clearInterval } })
  delivery._upload = async () => {}
  const rec = { conv: 'c', core: hex(coreKey), length: 5, need: { [b]: 5 }, known: {}, sticky: [], pending: [b], registered: false, start: 0, lastSeq: 0, sent: 0, delivered: 0, checks: [], failures: 0, dirty: true }
  await delivery._evaluate(rec)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].budget, hold.BUDGET_UNIT)
  await delivery._evaluate(rec)
  assert.equal(posted.length, 1, 'nothing changed')
  entry.core.byteLength = hold.BUDGET_UNIT + 1
  await delivery._evaluate(rec)
  assert.equal(posted.length, 2)
  assert.equal(posted[1].budget, 2 * hold.BUDGET_UNIT)
})

test('a text hold is renewed in a new stamp period only while it has blocks to upload, and not after giving up', async () => {
  const { Delivery } = require('../lib/v3/delivery')
  // A period edge relative to now; the clock is injected.
  const edge = (hold.holdPeriod(Date.now()) + 1) * hold.HOLD_PERIOD_MS
  let now = edge - 60 * 1000
  let held = 0
  const posted = []
  const client = { hold: async (body) => { posted.push(body) }, heldLength: () => held }
  const self = hex(alice.publicKey)
  const b = hex(bob.publicKey)
  const entry = { key: hex(coreKey), core: { keyPair: writer, byteLength: 100 } }
  const state = { id: 'c', members: new Map([[self, { current: { key: hex(coreKey) } }]]) }
  const messenger = { self, identity: alice, emit: () => {}, states: new Map([['c', state]]), views: new Map(), sessions: new Map(), sync: { entry: () => entry } }
  const delivery = new Delivery({ messenger, client, kv: new MemoryKV(), now: () => now, timers: { setTimeout, clearTimeout, setInterval, clearInterval } })
  delivery._upload = async () => {}
  const rec = { conv: 'c', core: hex(coreKey), length: 2, need: { [b]: 2 }, known: {}, sticky: [], pending: [b], registered: false, start: 0, lastSeq: 0, sent: 0, delivered: 0, checks: [], failures: 0, dirty: true }
  await delivery._evaluate(rec)
  held = 2 // the blind peer has every block, under this period's stamp
  await delivery._evaluate(rec)
  assert.equal(posted.length, 1)

  // Next period: those blocks keep their 30 days without a renewal, and
  // renewing after they aged out would bring them back.
  now = edge + 1000
  await delivery._evaluate(rec)
  assert.equal(posted.length, 1, 'nothing left to upload: no renewal')
  rec.length = 3 // a new message
  rec.need[b] = 3
  await delivery._evaluate(rec)
  assert.equal(posted.length, 2, 'a block to upload: renewed, freshly stamped')
  assert.equal(rec.period, hold.holdPeriod(edge))

  // Refusals made us give up on it: a later period doesn't revive it.
  now += hold.HOLD_PERIOD_MS
  rec.length = 4
  rec.need[b] = 4
  rec.failures = 10
  await delivery._evaluate(rec)
  assert.equal(posted.length, 2)
})

test('a photo still uploading in a new stamp period renews its media hold, freshly stamped, once', async () => {
  const { MediaUploads } = require('../lib/v3/media-out')
  // A period edge relative to now; the uploader's clock is injected.
  const edge = (hold.holdPeriod(Date.now()) + 1) * hold.HOLD_PERIOD_MS
  let now = edge - 60 * 1000
  const posted = []
  const stamped = []
  const client = new BlindPeerClient({
    publicKey: b4a.alloc(32, 7),
    post: async (path, body) => { posted.push(body); return { ok: true } },
    connect: async () => { throw new Error('not here') },
    stamp: async (req) => { stamped.push(req); return { v: 2 } }
  })
  const b = hex(bob.publicKey)
  const m = { now: () => now, closed: false, blind: client, identity: alice, sessions: new Map(), states: new Map([['c', { isMember: () => true }]]), _sessionOf: () => {}, emit: () => {} }
  const M = { m, allowed: () => true, retentionMs: 30 * 24 * 60 * 60 * 1000, tickMs: 5000, checkMs: 30000, records: { put: async () => {} }, changed: () => {} }
  const uploads = new MediaUploads(M)
  uploads._upload = async () => {}
  uploads.cores.set(hex(coreKey), { keyPair: writer, byteLength: 100, key: coreKey, peers: [] })
  const rec = { core: hex(coreKey), conv: 'c', state: 'uploading', message: null, recipients: [b], known: {}, pending: [b], blocks: 2, registered: false, dirty: true, lastSeq: 0, held: 0, checkAt: 0, failures: 0, retryAt: 0, createdAt: now }

  await uploads._evaluate(rec)
  await uploads._evaluate(rec)
  assert.equal(posted.length, 1, 'once in a period')
  assert.deepEqual([posted[0].kind, rec.period], ['media', hold.holdPeriod(edge) - 1])
  now = edge + 1000
  await uploads._evaluate(rec)
  assert.equal(posted.length, 2, 'renewed in the new period')
  assert.equal(hold.holdPeriod(stamped[1].ts), hold.holdPeriod(edge), 'stamped for the hold\'s own ts')
  assert.equal(stamped[1].ts, posted[1].ts)
  assert.equal(rec.period, hold.holdPeriod(edge))
  await uploads._evaluate(rec)
  assert.equal(posted.length, 2)
})

/**
 * A photo uploader over mocks, its clock injected (`clock.now`): `fail(body)`
 * returns the error a hold gets, or null; the blind peer holds `blocks.held`.
 */
function photoUploader (clock, fail) {
  const { MediaUploads } = require('../lib/v3/media-out')
  const posted = []
  const blocks = { held: 0 }
  const client = {
    hold: async (body) => { posted.push(body); const err = fail(body); if (err) throw err },
    heldLength: () => blocks.held
  }
  const m = { now: () => clock.now, closed: false, blind: client, identity: alice, sessions: new Map(), states: new Map([['c', { isMember: () => true }]]), _sessionOf: () => {}, emit: () => {}, send: async () => ({ id: 'm1', coreKey: 'k', seq: 1 }) }
  const M = { m, allowed: () => true, retentionMs: 30 * 24 * 60 * 60 * 1000, tickMs: 5000, checkMs: 30000, records: { put: async () => {} }, changed: () => {}, settle: async () => {} }
  const uploads = new MediaUploads(M)
  uploads._upload = async () => {} // blocks arrive over a link already open: `blocks.held`
  uploads.cores.set(hex(coreKey), { keyPair: writer, byteLength: 100, key: coreKey, peers: [], close: async () => {} })
  return { uploads, posted, blocks }
}

const carol = crypto.keyPair(b4a.alloc(32, 4))
const tokenOf = (r) => hex(tokenHash(ackToken(alice, r, coreKey)))
const status = (code) => Object.assign(new Error('hold ' + code), { status: code })

test('a photo whose re-hold adding late recipients fails is not sent: retried with backoff, sent once they are held', async () => {
  const clock = { now: (hold.holdPeriod(Date.now()) + 0.5) * hold.HOLD_PERIOD_MS }
  let error = status(503)
  const { uploads, posted, blocks } = photoUploader(clock, () => error)
  const b = hex(bob.publicKey)
  const c = hex(carol.publicKey)
  blocks.held = 2
  // Held for b and uploaded; the descriptor is out and its 30 s check is due: c never fetched it.
  const rec = { core: hex(coreKey), conv: 'c', state: 'sending', message: { id: 'm1', coreKey: 'k', seq: 1 }, recipients: [b, c], known: {}, pending: [b], blocks: 2, registered: true, period: hold.holdPeriod(clock.now), dirty: false, lastSeq: clock.now - 1, held: 2, checkAt: clock.now, failures: 0, retryAt: 0, createdAt: clock.now - 30000 }

  await uploads._evaluate(rec)
  assert.equal(posted.length, 1)
  assert.deepEqual([...posted[0].tokens].sort(), [tokenOf(b), tokenOf(c)].sort(), 'the re-hold lists c')
  assert.equal(rec.state, 'sending', 'not sent while c is not held')
  assert.ok(uploads._active(rec), 'still evaluated, so retried')
  await uploads._evaluate(rec)
  assert.equal(posted.length, 1, 'backing off')

  error = status(429) // busy, not a refusal
  clock.now = rec.retryAt
  await uploads._evaluate(rec)
  assert.equal(posted.length, 2)
  assert.equal(rec.state, 'sending')

  error = null
  clock.now = rec.retryAt
  await uploads._evaluate(rec)
  assert.equal(posted.length, 3)
  assert.deepEqual([...posted[2].tokens].sort(), [tokenOf(b), tokenOf(c)].sort())
  assert.equal(rec.state, 'sent')
})

test('a photo whose re-hold keeps failing ends failed, honestly: unreachable after the failure cap, refused at once; retry() holds it', async () => {
  const clock = { now: (hold.holdPeriod(Date.now()) + 0.5) * hold.HOLD_PERIOD_MS }
  let error = status(503)
  const { uploads, posted, blocks } = photoUploader(clock, () => error)
  const b = hex(bob.publicKey)
  const c = hex(carol.publicKey)
  blocks.held = 2
  const late = () => ({ core: hex(coreKey), conv: 'c', state: 'sending', message: { id: 'm1', coreKey: 'k', seq: 1 }, recipients: [b, c], known: {}, pending: [b], blocks: 2, registered: true, period: hold.holdPeriod(clock.now), dirty: false, lastSeq: clock.now - 1, held: 2, checkAt: clock.now, failures: 0, retryAt: 0, createdAt: clock.now - 30000 })

  const rec = late()
  for (let i = 1; i < 6; i++) {
    await uploads._evaluate(rec)
    assert.deepEqual([posted.length, rec.state], [i, 'sending'])
    clock.now = rec.retryAt
  }
  await uploads._evaluate(rec)
  assert.deepEqual([posted.length, rec.state, rec.reason], [6, 'failed', 'unreachable'])
  await uploads._evaluate(rec)
  assert.equal(posted.length, 6, 'gave up')

  error = null
  uploads.retry(rec)
  await uploads._busy.get(rec.core)
  assert.equal(posted.length, 7)
  assert.deepEqual([...posted[6].tokens].sort(), [tokenOf(b), tokenOf(c)].sort())
  assert.equal(rec.state, 'sent')

  error = status(403)
  const refused = late()
  uploads.cores.set(hex(coreKey), { keyPair: writer, byteLength: 100, key: coreKey, peers: [], close: async () => {} }) // 'sent' closed it
  await uploads._evaluate(refused)
  assert.deepEqual([refused.state, refused.reason], ['failed', 'refused'])
})

test('a photo whose renewal fails at a period edge once its blocks are all held is sent on the old stamp, which outlasts it', async () => {
  const edge = (hold.holdPeriod(Date.now()) + 1) * hold.HOLD_PERIOD_MS
  const clock = { now: edge - 60 * 1000 }
  let error = null
  const { uploads, posted, blocks } = photoUploader(clock, () => error)
  const b = hex(bob.publicKey)
  const rec = { core: hex(coreKey), conv: 'c', state: 'uploading', message: null, recipients: [b], known: {}, pending: [b], blocks: 2, registered: false, dirty: true, lastSeq: 0, held: 0, checkAt: 0, failures: 0, retryAt: 0, createdAt: clock.now }
  await uploads._evaluate(rec)
  assert.deepEqual([posted.length, rec.period, rec.state], [1, hold.holdPeriod(edge) - 1, 'uploading'])

  // Past the edge the renewal fails, while the open link brings the rest.
  clock.now = edge + 1000
  error = status(503)
  blocks.held = 2
  await uploads._evaluate(rec)
  assert.equal(posted.length, 2)
  assert.ok(rec.message, 'the blind peer has it all: the descriptor goes out')
  assert.equal(rec.period, hold.holdPeriod(edge) - 1)
  // The old stamp keeps the core until its period after next, past this
  // photo's own retention: nothing is left to upload, so no renewal is owed.
  assert.ok((rec.period + 2) * hold.HOLD_PERIOD_MS >= rec.createdAt + uploads.M.retentionMs)
  assert.equal(rec.state, 'sent')
  assert.equal(uploads._active(rec), false)
})

test('ack queue: acks that fell due while the tab was closed are spread again, not sent together on reopen', async () => {
  const timers = fakeTimers()
  const sent = []
  const client = { ack: async (body) => { sent.push({ core: body.core, at: timers.now }) } }
  const kv = new MemoryKV()
  const first = new AckQueue({ client, kv, now: () => timers.now, timers, delay: () => 1000 })
  for (let i = 1; i <= 3; i++) await first.enqueue(b4a.alloc(32, i), 1, crypto.randomBytes(32))
  first.close()
  timers.list = []
  timers.now += 60 * 60 * 1000 // reopened an hour later

  const delays = [500000, 20000, 250000]
  const again = new AckQueue({ client, kv, now: () => timers.now, timers, delay: () => delays.shift() })
  await again.ready()
  await timers.advance(MAX_DELAY_MS)
  assert.equal(sent.length, 3)
  const opened = timers.now - MAX_DELAY_MS
  assert.deepEqual(sent.map(s => s.at - opened).sort((a, b) => a - b), [20000, 250000, 500000])
})

test('a hold that can\'t reach the blind peer is retried with backoff, not on every tick', async () => {
  const { Delivery } = require('../lib/v3/delivery')
  let now = NOW
  let calls = 0
  const client = { hold: async () => { calls++; throw new Error('network down') }, heldLength: () => 0 }
  const messenger = { self: hex(alice.publicKey), identity: alice, emit: () => {} }
  const delivery = new Delivery({ messenger, client, kv: new MemoryKV(), now: () => now, timers: { setTimeout, clearTimeout, setInterval, clearInterval } })
  const entry = { core: { keyPair: writer, byteLength: 100 } }
  const rec = { conv: 'c', core: hex(coreKey), length: 1, known: {}, pending: [hex(bob.publicKey)], registered: false, start: 0, lastSeq: 0, failures: 0, dirty: true }
  // An hour of 5 s ticks.
  for (let i = 0; i < 720; i++) {
    await delivery._syncHold(rec, {}, entry)
    now += 5000
  }
  assert.ok(calls >= 10 && calls <= 25, 'tried ' + calls + ' times')
  assert.equal(rec.dirty, true, 'still wants to hold')
})
