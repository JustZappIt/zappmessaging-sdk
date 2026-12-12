'use strict'

/**
 * v3 media against the real blind peer and its HTTPS API, in process
 * (helpers/v3-real-blind-peer.js): the server must accept exactly what the
 * media client sends, hold, proof of work and upload included, and its
 * 30-day cap must leave the recipient with an honest 'unavailable', then
 * 'expired'. The server sees only a photo's size class, never its size,
 * and photos filling their own quota never refuse a text hold.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')
const fx = require('./helpers/media-fixtures')
const media = require('../lib/v3/media')

const DAY = 24 * 60 * 60 * 1000

async function setup (t, api = {}) {
  const bp = await startRealBlindPeer(t, { api })
  const h = await createHarness()
  t.after(() => h.teardown())
  const skew = { a: 0, b: 0 }
  const peer = (opts = {}) => h.createPeer({ blindPeer: bp.transport(), ...opts })
  const a = await peer({ now: () => Date.now() + skew.a })
  const b = await peer()
  await Promise.all([a.started(), b.started()])
  const conv = await a.messenger.startDirect(b.hex)
  await b.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  await until(() => a.messenger.view(conv)?.isOnline(b.hex), { what: 'b online', timeout: 30000 })
  // b goes away, and its last claim is stale for a at once.
  const kv = b.kv
  await b.stop()
  skew.a += 31 * 1000
  await until(() => !a.messenger.view(conv).isOnline(b.hex), { what: 'b absent' })
  return { bp, h, peer, a, b, kv, conv, skew }
}

async function sendHeld (a, conv, size = 900 * 1000) {
  const bytes = fx.jpeg(1600, 1200, size)
  const sent = await a.messenger.media.send(conv, bytes, { mime: 'image/jpeg', width: 1600, height: 1200 })
  await until(async () => (await a.messenger.media.status(conv, sent.ref)).state === 'sent', { what: 'Sent', timeout: 30000 })
  const { message } = await a.messenger.media.status(conv, sent.ref)
  await until(() => a.messenger.deliveryState(message.coreKey, message.seq) === 'sent', { what: 'descriptor Sent', timeout: 30000 })
  return { bytes, sent }
}

const refOf = (m) => ({ from: m.from, ts: m.ts, media: m.body.media })

test('real server: a photo for an offline recipient is held, uploaded, fetched, acked and purged', async t => {
  const { bp, peer, a, b, kv, conv } = await setup(t)
  const { bytes, sent } = await sendHeld(a, conv)
  const holds = bp.requests.filter(r => r.route === 'v3/blind/hold' && r.request && r.request.core === sent.ref)
  assert.ok(holds.length >= 1 && holds.every(r => r.status === 200), 'the hold, with its proof of work, was accepted')
  assert.ok(holds[0].request.budget <= 1024 * 1024, 'one 1 MiB unit')
  const held = await bp.api.state.get('h', sent.ref)
  assert.deepEqual(held.tokens, [b4a.toString(tokenHash(ackToken(a.identity, b.hex, b4a.from(sent.ref, 'hex'))), 'hex')])
  assert.equal(await bp.storedBlocks(sent.ref), media.blockCount(media.paddedSize(bytes.byteLength)))

  await a.stop()
  const b2 = await peer({ dir: b.dir, identity: b.identity, kv })
  const bIn = inbox(b2.messenger)
  await until(() => bIn.some(m => m.body.media), { what: 'descriptor', timeout: 30000 })
  const ref = refOf(bIn.find(m => m.body.media))
  await until(async () => (await b2.messenger.media.status(conv, ref)).state === 'ready', { what: 'ready', timeout: 30000 })
  assert.ok(b4a.equals((await b2.messenger.media.fetch(conv, ref)).bytes, bytes))
  await until(async () => (await bp.api.state.get('h', sent.ref)) === null, { what: 'purged after the ack', timeout: 30000 })
  assert.ok(bp.requests.every(r => r.status === 200), 'every request the clients made was accepted')
  const logged = bp.lines.join('\n')
  for (const secret of [a.hex, b.hex, sent.ref, sent.mediaId]) assert.ok(!logged.includes(secret))
})

test('real server: after the 30-day cap the photo is unavailable, then expired; never shown', async t => {
  const { bp, peer, a, b, kv, conv } = await setup(t)
  const { sent } = await sendHeld(a, conv)
  await a.stop()

  // b comes back with media paused (the private route): the descriptor arrives as text.
  let allowed = false
  const later = { ms: 0 }
  const b2 = await peer({ dir: b.dir, identity: b.identity, kv, now: () => Date.now() + later.ms, media: { allowed: () => allowed } })
  const bIn = inbox(b2.messenger)
  await until(() => bIn.some(m => m.body.media), { what: 'descriptor', timeout: 30000 })
  const ref = refOf(bIn.find(m => m.body.media))
  assert.equal((await b2.messenger.media.status(conv, ref)).state, 'paused')

  // 31 days pass on the blind peer: its cap drops the media core.
  bp.clock.offset += 31 * DAY
  await bp.api.sweep()
  assert.equal(await bp.storedBlocks(sent.ref), 0)

  allowed = true
  await until(async () => (await b2.messenger.media.status(conv, ref)).state === 'unavailable', { what: 'unavailable', timeout: 30000 })
  await assert.rejects(b2.messenger.media.fetch(conv, ref), (err) => err.code === 'MEDIA_NOT_READY')
  later.ms += 31 * DAY
  assert.equal((await b2.messenger.media.status(conv, ref)).state, 'expired')
})

/** What the blind peer's own copy of a core says about its size: its signed tree. */
async function seen (bp, coreHex) {
  const core = bp.blindPeer.store.get({ key: b4a.from(coreHex, 'hex') })
  await core.ready()
  try {
    return { length: core.length, byteLength: core.byteLength }
  } finally {
    await core.close()
  }
}

test('real server: it learns a photo\'s size class, not its size; the recipient gets the exact bytes', async t => {
  const { bp, peer, a, b, kv, conv } = await setup(t)
  // Two photos 40 KB apart in one 64 KiB class, and one in the class above.
  const one = await sendHeld(a, conv, 470 * 1000)
  const two = await sendHeld(a, conv, 510 * 1000)
  const three = await sendHeld(a, conv, 530 * 1000)
  const views = [await seen(bp, one.sent.ref), await seen(bp, two.sent.ref), await seen(bp, three.sent.ref)]
  // Hypercore adds 8 bytes a block on the wire; the class is all that is left.
  const cls = n => media.paddedSize(n) + media.blockCount(media.paddedSize(n)) * 8
  assert.deepEqual(views, [
    { length: 8, byteLength: cls(470 * 1000) },
    { length: 8, byteLength: cls(510 * 1000) },
    { length: 9, byteLength: cls(530 * 1000) }
  ])
  assert.equal(views[0].byteLength, views[1].byteLength, 'two sizes, one class')
  const photos = [one, two, three].map(x => x.sent.ref)
  for (const r of bp.requests.filter(r => r.route === 'v3/blind/hold' && photos.includes(r.request.core))) {
    assert.deepEqual([r.request.v, r.request.kind, r.request.budget], [2, 'media', 1024 * 1024], 'one media unit')
  }
  assert.deepEqual(bp.api.holds.counts, { text: 1, media: 3 }, 'the photos count as media; the descriptors\' text core as text')

  await a.stop()
  const b2 = await peer({ dir: b.dir, identity: b.identity, kv })
  const bIn = inbox(b2.messenger)
  await until(() => bIn.filter(m => m.body.media).length === 3, { what: 'descriptors', timeout: 30000 })
  for (const [i, sent] of [one, two, three].entries()) {
    const ref = refOf(bIn.filter(m => m.body.media)[i])
    await until(async () => (await b2.messenger.media.status(conv, ref)).state === 'ready', { what: 'ready', timeout: 30000 })
    assert.ok(b4a.equals((await b2.messenger.media.fetch(conv, ref)).bytes, sent.bytes), 'exactly the bytes sent')
  }
})

test('real server: photos filling their quota never refuse the text that follows them', async t => {
  const { bp, a, conv } = await setup(t, { maxHeldMediaCores: 1 })
  await sendHeld(a, conv, 100 * 1000)
  // The photo quota is full: the next photo's hold is refused, and it waits, unseen.
  const bytes = fx.jpeg(1600, 1200, 100 * 1000)
  const second = await a.messenger.media.send(conv, bytes, { mime: 'image/jpeg', width: 1600, height: 1200 })
  await until(() => bp.requests.some(r => r.route === 'v3/blind/hold' && r.request.core === second.ref && r.status === 503), { what: 'refused: full', timeout: 30000 })
  assert.equal((await a.messenger.media.status(conv, second.ref)).state, 'uploading')
  // Text to the same absent member is still held.
  const message = await a.messenger.send(conv, { text: 'after the photos' })
  await until(() => a.messenger.deliveryState(message.coreKey, message.seq) === 'sent', { what: 'text Sent', timeout: 30000 })
  const counters = bp.api.metrics().counters
  assert.ok(counters['holdRefused.media-full'] >= 1)
  assert.equal(counters['holdRefused.full'] || 0, 0, 'no text hold was refused')
  assert.equal(counters['alert.mediaHeld'], 1)
  assert.deepEqual(bp.api.holds.counts, { text: 1, media: 1 })
})
