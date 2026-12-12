'use strict'

/**
 * v3 media end to end between messengers on a local testnet, with the fake
 * blind peer (helpers/v3-blind-peer.js): sending online and offline,
 * verification, tampered descriptors and bytes, cancel and retry, the
 * receiver's budget, expiry, the private route, pruning and deleting.
 * v3-media-blind-api.test.js runs the offline path against the real server.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const { JPEG, setup, goOffline, refOf, statusOf, untilState, mediaHolds, stored, forged } = require('./helpers/media-peers')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')
const media = require('../lib/v3/media')
const fx = require('./helpers/media-fixtures')

test('online: the descriptor goes at once, the photo comes directly, verified; the blind peer never sees it', async t => {
  const { h, a, b, conv } = await setup(t)
  const bIn = inbox(b.messenger)
  const { bytes, meta } = JPEG(300 * 1000)
  const sent = await a.messenger.media.send(conv, bytes, { ...meta, thumb: fx.thumb(), body: { text: 'look' } })
  assert.equal(sent.mediaId, media.mediaIdOf(bytes))

  await until(() => bIn.some(m => m.body.media), { what: 'descriptor' })
  const msg = bIn.find(m => m.body.media)
  assert.equal(msg.body.text, 'look')
  assert.equal(msg.body.media.held, undefined, 'nobody was absent')
  assert.equal(msg.body.media.core.key, sent.ref)
  await untilState(b, conv, refOf(msg), 'ready')
  const got = await b.messenger.media.fetch(conv, refOf(msg))
  assert.ok(b4a.equals(got.bytes, bytes))
  assert.deepEqual([got.mime, got.width, got.height, got.mediaId], ['image/jpeg', 1200, 900, sent.mediaId])

  await untilState(a, conv, sent.ref, 'delivered')
  const own = await statusOf(a, conv, refOf({ from: a.hex, ts: msg.ts, body: msg.body }))
  assert.equal(own.direction, 'out')
  assert.equal(own.state, 'delivered')
  assert.deepEqual(own.message, { id: msg.id, coreKey: msg.coreKey, seq: msg.seq })
  assert.ok(b4a.equals((await a.messenger.media.fetch(conv, sent.ref)).bytes, bytes))
  assert.equal(mediaHolds(h, sent.ref).length, 0)
  assert.ok(!h.blind.log.adds.some(x => x.core === sent.ref))
})

test('offline recipient: held and uploaded before the descriptor, fetched from the blind peer, acked, purged there', async t => {
  const { h, a, b, conv, skew } = await setup(t)
  const kv = await goOffline(a, b, conv, skew)
  const events = []
  a.messenger.on('media', e => events.push(e.state))
  const { bytes, meta } = JPEG(700 * 1000)
  const sent = await a.messenger.media.send(conv, bytes, meta)
  assert.equal((await statusOf(a, conv, sent.ref)).state, 'uploading')
  await untilState(a, conv, sent.ref, 'sent')
  assert.ok(events.indexOf('uploading') < events.indexOf('sent'))
  const holds = mediaHolds(h, sent.ref)
  assert.ok(holds.length >= 1)
  assert.deepEqual(holds[0].tokens, [b4a.toString(tokenHash(ackToken(a.identity, b.hex, b4a.from(sent.ref, 'hex'))), 'hex')])
  assert.ok(holds[0].budget <= 1024 * 1024, 'one proof-of-work unit')
  const status = await statusOf(a, conv, sent.ref)
  assert.equal(status.done, status.total)
  assert.ok(status.message, 'the descriptor went out after the upload')
  await until(() => a.messenger.deliveryState(status.message.coreKey, status.message.seq) === 'sent', { what: 'descriptor Sent', timeout: 30000 })

  await a.stop()
  const b2 = await h.createPeer({ dir: b.dir, identity: b.identity, kv })
  const acks = []
  b2.messenger.on('ack-sent', e => acks.push(e))
  const bIn = inbox(b2.messenger)
  await until(() => bIn.some(m => m.body.media), { what: 'descriptor from the blind peer', timeout: 30000 })
  const msg = bIn.find(m => m.body.media)
  assert.equal(msg.body.media.held, true)
  await untilState(b2, conv, refOf(msg), 'ready')
  assert.ok(b4a.equals((await b2.messenger.media.fetch(conv, refOf(msg))).bytes, bytes))
  await until(() => h.blind.log.acks.some(x => x.core === sent.ref), { what: 'media ack', timeout: 30000 })
  await until(() => !h.blind.records.has(sent.ref), { what: 'purged on the blind peer' })
})

test('recipient online at the send but gone before fetching: the 30 s check registers it', async t => {
  const { h, a, b, conv, skew } = await setup(t)
  // b drops before it can fetch anything: its claim still counts as online at the send.
  const kv = b.kv
  await b.stop()
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await until(async () => (await statusOf(a, conv, sent.ref)).message, { what: 'descriptor at once' })
  assert.equal((await statusOf(a, conv, sent.ref)).state, 'sending')
  skew.ms += 31 * 1000 // b's last claim goes stale for text delivery too
  await untilState(a, conv, sent.ref, 'sent')
  assert.equal(mediaHolds(h, sent.ref)[0].tokens.length, 1)
  const { message } = await statusOf(a, conv, sent.ref)
  await until(() => a.messenger.deliveryState(message.coreKey, message.seq) === 'sent', { what: 'descriptor Sent', timeout: 30000 })

  await a.stop()
  const b2 = await h.createPeer({ dir: b.dir, identity: b.identity, kv })
  const bIn = inbox(b2.messenger)
  await until(() => bIn.some(m => m.body.media), { what: 'descriptor', timeout: 30000 })
  const msg = bIn.find(m => m.body.media)
  assert.equal(msg.body.media.held, undefined)
  await untilState(b2, conv, refOf(msg), 'ready')
})

test('tampered bytes: a core whose bytes are not the mediaId\'s is never shown, and is deleted', async t => {
  const { a, b, conv } = await setup(t)
  const bIn = inbox(b.messenger)
  const real = fx.jpeg(640, 480, 150 * 1000)
  const other = fx.jpeg(640, 480, 150 * 1000) // same size and header, other bytes
  const { core, descriptor } = await forged(a, conv, other, {}, { id: media.mediaIdOf(real) })
  t.after(() => core.close())
  await a.messenger.send(conv, { media: descriptor })
  await until(() => bIn.some(m => m.body.media), { what: 'descriptor' })
  const ref = refOf(bIn.find(m => m.body.media))
  await untilState(b, conv, ref, 'failed')
  assert.equal((await statusOf(b, conv, ref)).reason, 'mismatch')
  await assert.rejects(b.messenger.media.fetch(conv, ref), (err) => err.code === 'MEDIA_NOT_READY')
  assert.equal(await stored(b.store, descriptor.core.key), false, 'its blocks were deleted')
})

test('padding: the media core shows only a size class; the receiver gets the exact bytes; the budget counts the padded bytes', async t => {
  const { a, b, conv } = await setup(t)
  const bIn = inbox(b.messenger)
  const { bytes, meta } = JPEG(200 * 1000 + 7)
  const sent = await a.messenger.media.send(conv, bytes, meta)
  const own = a.messenger.media.out.cores.get(sent.ref)
  assert.equal(own.byteLength, 4 * 64 * 1024, 'zeros up to the next 64 KiB')
  assert.equal(own.length, 4)

  await until(() => bIn.some(m => m.body.media), { what: 'descriptor' })
  const msg = bIn.find(m => m.body.media)
  assert.deepEqual([msg.body.media.v, msg.body.media.size, msg.body.media.stored], [2, bytes.byteLength, 4 * 64 * 1024])
  await untilState(b, conv, refOf(msg), 'ready')
  const got = await b.messenger.media.fetch(conv, refOf(msg))
  assert.ok(b4a.equals(got.bytes, bytes), 'the padding is stripped')
  assert.equal(got.mediaId, media.mediaIdOf(got.bytes))
  const status = await statusOf(b, conv, refOf(msg))
  assert.deepEqual([status.size, status.done, status.total], [bytes.byteLength, 4, 4])
  assert.equal((await b.kv.get('v3/media-spent/' + conv))[a.hex].bytes, 4 * 64 * 1024, 'charged what was downloaded')
  // a's own copy reads back stripped too.
  await untilState(a, conv, sent.ref, 'delivered')
  assert.ok(b4a.equals((await a.messenger.media.fetch(conv, sent.ref)).bytes, bytes))
})

test('own photo: a read in flight survives the sending core being closed, and leaves no core open', async t => {
  const { a, conv } = await setup(t)
  const { bytes, meta } = JPEG(600 * 1000)
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await untilState(a, conv, sent.ref, 'delivered')
  const out = a.messenger.media.out
  // The core sending used is closed after delivery, on pause and on prune:
  // a read that started just before must still get the photo.
  for (let ticks = 0; ticks < 12; ticks++) {
    await out._open(a.messenger.media.records.get(sent.ref)) // open, as while sending
    const read = a.messenger.media.fetch(conv, sent.ref)
    for (let i = 0; i < ticks; i++) await null
    const close = ticks % 2 ? out.pause() : out.closeOne(sent.ref)
    assert.ok(b4a.equals((await read).bytes, bytes), 'read ' + ticks)
    await close
  }
  assert.ok(b4a.equals((await a.messenger.media.fetch(conv, sent.ref)).bytes, bytes))
  assert.equal(out.cores.has(sent.ref), false, 'a read keeps no core open')
})

test('tampered padding: bytes in the padding, or a signed size that moves where it starts, never reach the page', async t => {
  const { a, b, conv } = await setup(t)
  const bIn = inbox(b.messenger)
  const bytes = fx.jpeg(640, 480, 150 * 1000)
  // Something other than zeros after the real bytes (a covert channel, say).
  const dirty = await forged(a, conv, bytes, {}, {
    padding: real => {
      const out = media.pad(real)
      out[out.byteLength - 1] = 1
      return out
    }
  })
  t.after(() => dirty.core.close())
  // The sender signed a size one byte past the real bytes: a zero of the padding would be kept.
  const longer = await forged(a, conv, bytes, { size: bytes.byteLength + 1 })
  t.after(() => longer.core.close())
  await a.messenger.send(conv, { media: dirty.descriptor })
  await a.messenger.send(conv, { media: longer.descriptor })
  await until(() => bIn.filter(m => m.body.media).length === 2, { what: 'descriptors' })
  // The descriptor's block count, but a last block far past its step: refused
  // from the signed tree's byte size, before one block is fetched.
  const bloated = await forged(a, conv, bytes, {}, {
    padding: real => {
      const blocks = media.toBlocks(media.pad(real))
      blocks[blocks.length - 1] = b4a.concat([blocks[blocks.length - 1], b4a.alloc(8 * media.PAD_STEP)])
      return blocks
    }
  })
  t.after(() => bloated.core.close())
  let uploaded = 0
  bloated.core.on('upload', () => uploaded++)
  await a.messenger.send(conv, { media: bloated.descriptor })
  await until(() => bIn.filter(m => m.body.media).length === 3, { what: 'descriptors' })
  const bloatedRef = refOf(bIn.filter(m => m.body.media)[2])
  await untilState(b, conv, bloatedRef, 'failed')
  assert.deepEqual([(await statusOf(b, conv, bloatedRef)).reason, (await statusOf(b, conv, bloatedRef)).done, uploaded], ['mismatch', 0, 0])
  for (const msg of bIn.filter(m => m.body.media).slice(0, 2)) {
    const ref = refOf(msg)
    await untilState(b, conv, ref, 'failed')
    assert.equal((await statusOf(b, conv, ref)).reason, 'mismatch')
    await assert.rejects(b.messenger.media.fetch(conv, ref), (err) => err.code === 'MEDIA_NOT_READY')
    assert.equal(await stored(b.store, msg.body.media.core.key), false, 'its blocks were deleted')
  }

  // Changed after signing: the binding covers both sizes, so it is invalid before anything is fetched.
  const fair = await forged(a, conv, bytes, {}, { serve: false })
  t.after(() => fair.core.close())
  for (const over of [{ size: bytes.byteLength - 1 }, { stored: fair.descriptor.stored + media.PAD_STEP }, { v: 1 }]) {
    const ref = { from: a.hex, ts: Date.now(), media: { ...fair.descriptor, ...over } }
    assert.equal((await statusOf(b, conv, ref)).state, 'invalid', JSON.stringify(over))
  }
  assert.equal(b.messenger.media.records.get(fair.descriptor.core.key), null)
})

test('tampered descriptors: a wrong size fetches nothing; a forged binding or a text core is refused', async t => {
  const { a, b, conv } = await setup(t)
  const bIn = inbox(b.messenger)
  const mediaEvents = []
  b.messenger.on('media', e => mediaEvents.push(e))

  // Declares less than its core holds: refused from the signed tree, before any block.
  const bytes = fx.jpeg(640, 480, 200 * 1000)
  const small = await forged(a, conv, bytes, { size: 100 * 1000 })
  t.after(() => small.core.close())
  let uploaded = 0
  small.core.on('upload', () => uploaded++)
  await a.messenger.send(conv, { media: small.descriptor })
  await until(() => bIn.some(m => m.body.media), { what: 'descriptor' })
  const ref = refOf(bIn.find(m => m.body.media))
  await untilState(b, conv, ref, 'failed')
  assert.equal((await statusOf(b, conv, ref)).done, 0)
  assert.equal(uploaded, 0, 'not one block was fetched')

  // Signed by a, but claimed as c's: invalid, and no record is made.
  const c = hcrypto.keyPair()
  const claimed = { from: b4a.toString(c.publicKey, 'hex'), ts: Date.now(), media: small.descriptor }
  assert.equal((await statusOf(b, conv, claimed)).state, 'invalid')

  // a's own writer core, named as a photo: b knows it as a text core.
  const writer = a.messenger.sync.writer(a.messenger.conversation(conv))
  const id = media.mediaIdOf(bytes)
  const textCore = {
    ...small.descriptor, id, size: bytes.byteLength, stored: media.paddedSize(bytes.byteLength), core: media.signMediaBinding(a.identity, conv, { id, size: bytes.byteLength, stored: media.paddedSize(bytes.byteLength) }, writer.core.keyPair)
  }
  await a.messenger.send(conv, { media: textCore })
  await until(() => mediaEvents.some(e => e.state === 'invalid' && e.ref === writer.key), { what: 'refused' })
  assert.equal(b.messenger.media.records.get(writer.key), null)
  assert.ok(b.messenger.sync.entry(writer.key), 'the text core is untouched')
})

test('cancel: before the descriptor goes out, nobody sees it, the hold is released and the core deleted', async t => {
  const { h, a, b, conv, skew } = await setup(t)
  const kv = await goOffline(a, b, conv, skew)
  // Hold the blind peer's answer until the cancel is in.
  let open
  const gate = new Promise(resolve => { open = resolve })
  let asked = false
  const post = h.blind.post.bind(h.blind)
  h.blind.post = async (route, body) => {
    if (route === 'v3/blind/hold' && body.tokens.length) {
      asked = true
      await gate
    }
    return post(route, body)
  }
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await until(() => asked, { what: 'hold asked' })
  const cancelled = a.messenger.media.cancel(conv, sent.ref)
  open()
  await cancelled
  assert.equal((await statusOf(a, conv, sent.ref)).state, 'unknown')
  await until(() => mediaHolds(h, sent.ref).some(x => x.tokens.length === 0), { what: 'release' })
  assert.equal(await stored(a.store, sent.ref), false)
  await assert.rejects(a.messenger.media.cancel(conv, sent.ref), (err) => err.code === 'NOT_FOUND')

  await a.stop()
  const b2 = await h.createPeer({ dir: b.dir, identity: b.identity, kv })
  await b2.messenger.catchUp()
  await new Promise(resolve => setTimeout(resolve, 2000))
  assert.equal(b2.messenger.media.records.map.size, 0, 'no descriptor ever went out')
})

test('retry: a refused hold fails the send; retry sends it', async t => {
  const { h, a, b, conv, skew } = await setup(t)
  await goOffline(a, b, conv, skew)
  let refuse = true
  const post = h.blind.post.bind(h.blind)
  h.blind.post = async (route, body) => {
    if (refuse && route === 'v3/blind/hold') throw Object.assign(new Error('full'), { status: 403 })
    return post(route, body)
  }
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await untilState(a, conv, sent.ref, 'failed')
  assert.equal((await statusOf(a, conv, sent.ref)).reason, 'refused')
  assert.equal((await statusOf(a, conv, sent.ref)).message, null)
  await assert.rejects(a.messenger.media.cancel(conv, 'ff'.repeat(32)), (err) => err.code === 'NOT_FOUND')
  refuse = false
  a.messenger.media.retry(conv, sent.ref)
  await untilState(a, conv, sent.ref, 'sent')
})

test('budget: past a member\'s media budget photos wait; the person can still ask for one', async t => {
  const { a, b, conv } = await setup(t, { bOpts: { media: { budget: 300 * 1000 } } })
  const bIn = inbox(b.messenger)
  const first = JPEG(200 * 1000)
  const second = JPEG(200 * 1000)
  await a.messenger.media.send(conv, first.bytes, first.meta)
  await until(() => bIn.filter(m => m.body.media).length === 1, { what: 'first' })
  await untilState(b, conv, refOf(bIn[0]), 'ready')
  await a.messenger.media.send(conv, second.bytes, second.meta)
  await until(() => bIn.filter(m => m.body.media).length === 2, { what: 'second' })
  const ref = refOf(bIn.filter(m => m.body.media)[1])
  await untilState(b, conv, ref, 'over-budget')
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal((await statusOf(b, conv, ref)).state, 'over-budget', 'it stays')
  await b.messenger.media.download(conv, ref, { force: true })
  await untilState(b, conv, ref, 'ready')
  assert.ok(b4a.equals((await b.messenger.media.fetch(conv, ref)).bytes, second.bytes))
})

test('unavailable, then expired: nobody serves it, and the retention window passes', async t => {
  const { a, b, conv } = await setup(t, { bOpts: { media: { retentionMs: 6000 } } })
  const { bytes } = JPEG()
  const { core, descriptor } = await forged(a, conv, bytes, {}, { serve: false })
  t.after(() => core.close()) // a never serves it, and the blind peer never had it
  const ts = Date.now()
  const ref = { from: a.hex, ts, media: descriptor }
  await untilState(b, conv, ref, 'unavailable')
  assert.equal((await statusOf(b, conv, ref)).reason, 'not-found')
  await untilState(b, conv, ref, 'expired', { timeout: 10000 })
  // Already past the window when first seen: expired without a try.
  const old = await forged(a, conv, fx.jpeg(10, 10, 3000), {}, { serve: false })
  t.after(() => old.core.close())
  assert.equal((await statusOf(b, conv, { from: a.hex, ts: ts - 7000, media: old.descriptor })).state, 'expired')
  assert.ok(!b.messenger.media.in.active.has(old.descriptor.core.key), 'no download was started')
  assert.equal(b.messenger.media.records.get(old.descriptor.core.key).opened, false)
})

test('private route: media is unavailable, nothing is fetched or sent, and it resumes after', async t => {
  let allowed = false
  const { a, b, conv } = await setup(t, { bOpts: { media: { allowed: () => allowed } } })
  assert.deepEqual(b.messenger.media.available(), { available: false, reason: 'private-route' })
  await assert.rejects(b.messenger.media.send(conv, fx.jpeg(), { mime: 'image/jpeg', width: 640, height: 480 }), (err) => err.code === 'MEDIA_UNAVAILABLE')
  const route = []
  b.messenger.on('media-route', e => route.push(e))

  const bIn = inbox(b.messenger)
  const { bytes, meta } = JPEG()
  await a.messenger.media.send(conv, bytes, meta)
  await until(() => bIn.some(m => m.body.media), { what: 'the descriptor still arrives as text' })
  const ref = refOf(bIn.find(m => m.body.media))
  const paused = await statusOf(b, conv, ref)
  assert.deepEqual([paused.state, paused.reason], ['paused', 'private-route'])
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(b.messenger.media.records.get(ref.media.core.key).opened, false, 'the core was never opened')

  allowed = true
  await until(() => route.some(e => e.available), { what: 'media-route' })
  await untilState(b, conv, ref, 'ready')
})

test('prune and delete: photos leave the device, and the conversation takes its media with it', async t => {
  const { a, b, conv } = await setup(t)
  const bIn = inbox(b.messenger)
  const one = JPEG()
  const two = JPEG()
  const s1 = await a.messenger.media.send(conv, one.bytes, one.meta)
  const s2 = await a.messenger.media.send(conv, two.bytes, two.meta)
  await until(() => bIn.filter(m => m.body.media).length === 2, { what: 'both' })
  const [r1, r2] = bIn.filter(m => m.body.media).map(refOf)
  await untilState(b, conv, r1, 'ready')
  await untilState(b, conv, r2, 'ready')
  await untilState(a, conv, s1.ref, 'delivered')
  await untilState(a, conv, s2.ref, 'delivered')

  // prune: the older one goes.
  const removed = await b.messenger.media.prune({ conversationId: conv, before: r2.ts })
  assert.equal(removed, r1.ts < r2.ts ? 1 : 0)
  if (r1.ts < r2.ts) {
    assert.equal((await statusOf(b, conv, r1)).state, 'removed')
    await assert.rejects(b.messenger.media.fetch(conv, r1), (err) => err.code === 'MEDIA_GONE')
    assert.equal(await stored(b.store, s1.ref), false)
  }
  assert.ok(await stored(b.store, s2.ref))

  // delete: every media core of the conversation is purged, on both sides.
  await b.messenger.deleteConversation(conv)
  assert.equal(await stored(b.store, s2.ref), false)
  assert.equal(b.messenger.media.keysOf(conv).length, 0)
  assert.equal((await statusOf(b, conv, s2.ref)).state, 'unknown')
  assert.equal((await statusOf(b, conv, r2)).state, 'unknown')
  await a.messenger.deleteConversation(conv)
  assert.equal(await stored(a.store, s1.ref), false)
  assert.equal(await stored(a.store, s2.ref), false)
})

test('delete while held: the media core\'s hold is released', async t => {
  const { h, a, b, conv, skew } = await setup(t)
  await goOffline(a, b, conv, skew)
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await untilState(a, conv, sent.ref, 'sent')
  await a.messenger.deleteConversation(conv)
  await until(() => mediaHolds(h, sent.ref).some(x => x.tokens.length === 0), { what: 'release' })
  assert.ok(!h.blind.records.has(sent.ref))
  assert.equal(await stored(a.store, sent.ref), false)
})

test('group: once one member is absent the photo is held for everyone, so a member online at the send who fetches late still gets it', async t => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  let bAwake = false // b's tab sleeps: online in the view, fetching nothing
  const owner = await h.createPeer()
  const b = await h.createPeer({ media: { allowed: () => bAwake } })
  const c = await h.createPeer()
  await Promise.all([owner.started(), b.started(), c.started()])
  const conv = await owner.messenger.createGroup({ name: 'photos', members: [b.hex, c.hex] })
  for (const p of [b, c]) await p.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  await until(() => [b, c].every(p => owner.messenger.view(conv)?.isOnline(p.hex)), { what: 'all online', timeout: 30000 })
  const cKv = c.kv
  await c.stop()
  // c's last claim goes stale (30 s); b keeps claiming.
  await until(() => !owner.messenger.view(conv).isOnline(c.hex) && owner.messenger.view(conv).isOnline(b.hex), { what: 'c absent, b online', timeout: 45000 })

  const bIn = inbox(b.messenger)
  const { bytes, meta } = JPEG()
  const sent = await owner.messenger.media.send(conv, bytes, meta)
  await untilState(owner, conv, sent.ref, 'sent')
  const token = (r) => b4a.toString(tokenHash(ackToken(owner.identity, r.hex, b4a.from(sent.ref, 'hex'))), 'hex')
  assert.deepEqual([...mediaHolds(h, sent.ref)[0].tokens].sort(), [token(b), token(c)].sort())
  await until(() => bIn.some(m => m.body.media), { what: 'b gets the descriptor' })

  // c comes back first, fetches it from the blind peer and acks it: b's token keeps it there.
  const c2 = await h.createPeer({ dir: c.dir, identity: c.identity, kv: cKv })
  const cIn = inbox(c2.messenger)
  await c2.messenger.catchUp()
  await until(() => cIn.some(m => m.body.media), { what: 'c gets the descriptor', timeout: 30000 })
  await untilState(c2, conv, refOf(cIn.find(m => m.body.media)), 'ready')
  assert.ok(b4a.equals((await c2.messenger.media.fetch(conv, refOf(cIn.find(m => m.body.media)))).bytes, bytes))
  await until(() => h.blind.log.acks.some(x => x.core === sent.ref), { what: 'c acks', timeout: 30000 })
  assert.ok(h.blind.records.has(sent.ref), 'still held for b')

  bAwake = true
  await untilState(b, conv, refOf(bIn.find(m => m.body.media)), 'ready')
  assert.ok(b4a.equals((await b.messenger.media.fetch(conv, refOf(bIn.find(m => m.body.media)))).bytes, bytes))
  await until(() => !h.blind.records.has(sent.ref), { what: 'purged once both acked', timeout: 30000 })
})
