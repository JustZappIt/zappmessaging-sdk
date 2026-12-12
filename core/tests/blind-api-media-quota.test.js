'use strict'

/**
 * The blind peer's photo quota (owner decision 2026-12-12, from the SDK #34
 * audit): media holds (v2 holds of kind 'media') count against a quota of
 * their own, with their own new-core buckets, so photos filling it never
 * refuse or delay a text hold. Each quota raises one aggregate alert at
 * heldAlertPercent, and the metrics show both counts. Under storage pressure
 * held photos go before held text.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { until } = require('./helpers/blind-peer-net')
const { writerCore, signed, upload, blocksHeld } = require('./helpers/blind-api-fixtures')
const { HoldService } = require('../../server/blind-api/holds')
const { Metrics } = require('../../server/blind-api/metrics')

const token = () => crypto.randomBytes(32)
const KB = 1000
const DAY = 24 * 60 * 60 * 1000

async function holdNew (bp, t, kind, opts = {}) {
  const w = await writerCore(t, 1)
  const body = await signed(bp, w.core, { tokens: [token()], kind, ...opts })
  return { w, body, result: await bp.post('v3/blind/hold', body).then(() => 200, e => e.status) }
}

const release = (bp, w, kind, seq) => signed(bp, w.core, { tokens: [], budget: 0, pow: false, kind, seq })

test('photos filling their quota never refuse a text hold; each quota alerts once at half, and re-arms', async t => {
  const bp = await startRealBlindPeer(t, { api: { maxHeldCores: 2, maxHeldMediaCores: 2, heldAlertPercent: 50 } })
  const counters = () => bp.api.metrics().counters
  const gauges = () => bp.api.metrics().gauges

  const m1 = await holdNew(bp, t, 'media')
  assert.equal(m1.result, 200)
  assert.equal(counters()['alert.mediaHeld'], 1, 'at half')
  const m2 = await holdNew(bp, t, 'media')
  assert.equal(m2.result, 200)
  assert.equal(counters()['alert.mediaHeld'], 1, 'once, not on every hold past half')
  assert.equal((await holdNew(bp, t, 'media')).result, 503, 'the photo quota is full')
  assert.equal(counters()['holdRefused.media-full'], 1)
  assert.equal(counters()['holdRefused.full'] || 0, 0, 'not counted as text')

  // Text still has all of its own quota.
  const t1 = await holdNew(bp, t, 'text')
  const t2 = await holdNew(bp, t, 'text')
  assert.deepEqual([t1.result, t2.result], [200, 200])
  assert.equal(counters()['alert.textHeld'], 1)
  assert.equal((await holdNew(bp, t, 'text')).result, 503)
  assert.equal(counters()['holdRefused.full'], 1)
  assert.equal(counters()['holdRefused.media-full'], 1)

  const g = gauges()
  assert.deepEqual([g.heldCores, g.heldText, g.heldMedia, g.heldTextPercent, g.heldMediaPercent], [4, 2, 2, 100, 100])

  // A full photo quota still renews the photos it holds.
  await bp.post('v3/blind/hold', await signed(bp, m1.w.core, { tokens: [token()], kind: 'media', seq: bp.clock.now() + 1 }))

  // Releases free places; below nine tenths of half the alert re-arms and fires again.
  await bp.post('v3/blind/hold', await release(bp, m1.w, 'media', bp.clock.now() + 2))
  assert.equal(gauges().heldMedia, 1)
  await bp.post('v3/blind/hold', await release(bp, m2.w, 'media', bp.clock.now() + 2))
  assert.equal(gauges().heldMedia, 0)
  assert.equal((await holdNew(bp, t, 'media')).result, 200)
  assert.equal(counters()['alert.mediaHeld'], 2)

  // One aggregate line per alert, naming no core.
  const alerts = bp.lines.filter(l => l.startsWith('blind api alert:'))
  assert.deepEqual(alerts, [
    'blind api alert: media holds at 50% of their quota (1 of 2)',
    'blind api alert: text holds at 50% of their quota (1 of 2)',
    'blind api alert: media holds at 50% of their quota (1 of 2)'
  ])
  for (const key of [m1.w.key, m2.w.key, t1.w.key]) assert.ok(!bp.lines.join('\n').includes(key))
})

test('a core\'s kind is fixed at its first hold; a media hold can\'t declare more than one unit', async t => {
  const bp = await startRealBlindPeer(t)
  const asText = await holdNew(bp, t, 'text')
  const asMedia = await holdNew(bp, t, 'media')
  assert.deepEqual([asText.result, asMedia.result], [200, 200])
  const seq = bp.clock.now() + 1
  await assert.rejects(bp.post('v3/blind/hold', await signed(bp, asText.w.core, { tokens: [token()], kind: 'media', seq })), e => e.status === 403 && /kind changed/.test(e.message))
  await assert.rejects(bp.post('v3/blind/hold', await signed(bp, asMedia.w.core, { tokens: [token()], kind: 'text', seq })), e => e.status === 403 && /kind changed/.test(e.message))
  assert.equal(bp.api.metrics().counters['holdRefused.kind-changed'], 2)
  assert.equal((await bp.api.state.get('h', asMedia.w.key)).kind, 'media')

  // Over one unit: refused on its signed bytes, so no client can sign one either.
  const w = await writerCore(t, 1)
  const body = await signed(bp, w.core, { tokens: [token()], kind: 'text', budget: 2 * 1024 * 1024 })
  await assert.rejects(bp.post('v3/blind/hold', { ...body, v: 2, kind: 'media' }), e => e.status === 403)
})

test('photos have their own new-core bucket: a burst of first photo holds never delays a first text hold', async t => {
  const bp = await startRealBlindPeer(t, { api: { newCoresPerMinute: 2 } })
  const media = []
  for (let i = 0; i < 3; i++) media.push((await holdNew(bp, t, 'media')).result)
  assert.deepEqual(media, [200, 200, 429])
  assert.equal((await holdNew(bp, t, 'text')).result, 200)
  // And releases of new cores, the same way.
  const releases = []
  for (let i = 0; i < 3; i++) {
    const w = await writerCore(t, 1)
    releases.push(await bp.post('v3/blind/hold', await release(bp, w, 'media')).then(() => 200, e => e.status))
  }
  assert.deepEqual(releases, [200, 200, 429])
  const w = await writerCore(t, 1)
  assert.ok(await bp.post('v3/blind/hold', await release(bp, w, 'text')))
})

test('restart: kinds and both counts come back from the stored holds', async t => {
  const bp = await startRealBlindPeer(t)
  await holdNew(bp, t, 'media')
  await holdNew(bp, t, 'media')
  await holdNew(bp, t, 'text')
  const again = new HoldService({ state: bp.api.state, peer: bp.api.peer, held: new Map(), mutex: null, growth: null, config: bp.api.config, metrics: new Metrics(), now: () => bp.clock.now() })
  await again.load()
  assert.deepEqual(again.counts, { text: 1, media: 2 })
  assert.deepEqual([...again.held.values()].map(e => e.kind).sort(), ['media', 'media', 'text'])
})

test('storage pressure: held photos are evicted before held text', async t => {
  const bp = await startRealBlindPeer(t)
  // Text first, so blind-peer's own order (least recently active first) would take it first.
  const text = await writerCore(t, 3, 100 * KB)
  await bp.post('v3/blind/hold', await signed(bp, text.core, { tokens: [token()] }))
  await upload(bp, text.core)
  await until(async () => (await blocksHeld(bp.blindPeer, text.core.key)).held.length === 3)
  const photo = await writerCore(t, 3, 100 * KB)
  await bp.post('v3/blind/hold', await signed(bp, photo.core, { tokens: [token()], kind: 'media' }))
  await upload(bp, photo.core)
  await until(async () => (await blocksHeld(bp.blindPeer, photo.core.key)).held.length === 3)

  // A day later neither is a recent writer, so only the held order decides.
  bp.clock.offset += 2 * DAY
  await bp.blindPeer.flush()
  bp.blindPeer.maxBytes = bp.blindPeer.db.digest.bytesAllocated - 50 * KB
  await until(async () => {
    await bp.blindPeer.flush()
    return bp.api.metrics().counters.evictedHeld > 0
  }, 15000)
  await until(async () => (await bp.api.state.get('h', photo.key)) === null)
  assert.equal(bp.api.metrics().counters.evictedHeld, 1)
  assert.ok(await bp.api.state.get('h', text.key), 'the text hold is kept')
  assert.deepEqual((await blocksHeld(bp.blindPeer, text.core.key)).held, [0, 1, 2])
  assert.deepEqual(bp.api.holds.counts, { text: 1, media: 0 })
})
