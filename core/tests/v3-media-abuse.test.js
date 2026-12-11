'use strict'

/**
 * v3 media under a hostile member, a flaky link and racing calls (the
 * pre-push audit of the media PR): deleting never purges a core the photo
 * doesn't own, a member's descriptors are bounded in number and in retries,
 * a dead upload link is reopened, the private route stops a send between
 * its hold and its upload, and a cancel that loses the race keeps the
 * record of the message it lost to.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { until, inbox } = require('./helpers/v3-harness')
const { JPEG, setup, goOffline, refOf, statusOf, untilState, stored, forged } = require('./helpers/media-peers')
const { MAX_ATTEMPTS } = require('../lib/v3/media-in')
const fx = require('./helpers/media-fixtures')

const tick = (ms) => new Promise(resolve => setTimeout(resolve, ms))

test('a descriptor naming a core b already holds is invalid, and deleting the chat leaves that core alone', async t => {
  const { a, b, conv } = await setup(t)
  const bytes = fx.jpeg(640, 480, 100 * 1000)
  const { core, descriptor } = await forged(a, conv, bytes)
  t.after(() => core.close())
  // b comes to hold the core some other way first (another conversation's, say).
  const held = b.store.get({ key: core.key, encryption: { key: b4a.from(descriptor.key, 'hex') } })
  await held.ready()
  b.messenger.session(conv).forEachPeer(p => held.replicate(p.conn))
  await held.download({ start: 0, end: core.length }).done()
  await held.close()
  assert.ok(await stored(b.store, descriptor.core.key))

  await a.messenger.send(conv, { media: descriptor })
  const ref = { from: a.hex, ts: Date.now(), media: descriptor }
  await untilState(b, conv, ref, 'invalid')
  assert.deepEqual(b.messenger.media.keysOf(conv), [], 'not this chat\'s to delete')
  await b.messenger.deleteConversation(conv)
  assert.ok(await stored(b.store, descriptor.core.key), 'the other core is still there')
})

test('a record naming a conversation core is never deleted or purged with the chat', async t => {
  const { a, b, conv } = await setup(t)
  const writer = a.messenger.sync.writer(a.messenger.conversation(conv))
  // As if a photo had named a's text core before b knew it as one.
  await b.messenger.media.records.put({ dir: 'in', conv: 'dm_' + 'cd'.repeat(32), core: writer.key, state: 'failed', reason: 'mismatch', opened: true })
  assert.deepEqual(b.messenger.media.keysOf('dm_' + 'cd'.repeat(32)), [])
  assert.equal(await b.messenger.media.purge(b.messenger.media.records.get(writer.key)), false)
  assert.ok(b.messenger.sync.entry(writer.key))
})

test('count: past a member\'s photos for the day, a descriptor makes no record; the person can still ask for it', async t => {
  const { a, b, conv } = await setup(t, { bOpts: { media: { maxPhotos: 2 } } })
  const bIn = inbox(b.messenger)
  for (let i = 0; i < 3; i++) {
    const { bytes, meta } = JPEG(20 * 1000)
    await a.messenger.media.send(conv, bytes, meta)
  }
  await until(() => bIn.filter(m => m.body.media).length === 3, { what: 'three descriptors' })
  const refs = bIn.filter(m => m.body.media).map(refOf)
  await untilState(b, conv, refs[0], 'ready')
  await untilState(b, conv, refs[1], 'ready')
  const third = await statusOf(b, conv, refs[2])
  assert.deepEqual([third.state, third.reason], ['over-budget', 'count'])
  assert.equal(b.messenger.media.records.map.size, 2, 'no record past the count')
  await assert.rejects(b.messenger.media.fetch(conv, refs[2]), (err) => err.code === 'MEDIA_NOT_READY')
  await b.messenger.media.download(conv, refs[2], { force: true })
  await untilState(b, conv, refs[2], 'ready')
})

test('budget: concurrent charges for one member never pass the budget together', async t => {
  const { a, b, conv } = await setup(t, { bOpts: { media: { budget: 50 } } })
  const M = b.messenger.media
  const results = await Promise.all([M.reserve(conv, a.hex, { bytes: 40 }), M.reserve(conv, a.hex, { bytes: 40 })])
  assert.deepEqual(results.sort(), [false, true])
  assert.equal(await M.reserve(conv, a.hex, { bytes: 40, force: true }), true, 'the person can go past it')
})

test('retries: bounded, woken only by the sender, and a future timestamp is clamped', async t => {
  const { a, b, conv } = await setup(t)
  const { core, descriptor } = await forged(a, conv, fx.jpeg(10, 10, 3000), {}, { serve: false })
  t.after(() => core.close())
  const ref = { from: a.hex, ts: Date.now() + 365 * 24 * 60 * 60 * 1000, media: descriptor }
  await untilState(b, conv, ref, 'unavailable')
  const M = b.messenger.media
  const rec = M.records.get(descriptor.core.key)
  assert.ok(rec.ts <= Date.now(), 'a sender can\'t date a photo past expiry')
  const queued = () => M.in.queue.includes(rec) || M.in.active.has(rec.core)

  rec.nextAt = 0
  const state = b.messenger.conversation(conv)
  M.in.onPeer(state, { identity: 'ee'.repeat(32) })
  assert.ok(!queued(), 'someone else connecting is not the sender')
  rec.attempts = MAX_ATTEMPTS
  M.in.tick()
  M.in.onPeer(state, { identity: a.hex })
  assert.ok(!queued(), 'past its attempts only the person wakes it')
  await M.download(conv, ref)
  assert.ok(queued() || rec.attempts > MAX_ATTEMPTS)
})

test('a dead upload link is reopened, not held with its slot forever', async t => {
  const { a, b, conv, skew } = await setup(t)
  await goOffline(a, b, conv, skew)
  const client = a.messenger.blind
  const connect = client.connect.bind(client)
  let target = null
  let killed = false
  client.connect = async (keyPair) => {
    const link = await connect(keyPair)
    return {
      ...link,
      addCore: async (key) => {
        if (!killed && b4a.toString(key, 'hex') === target) {
          killed = true
          link.stream.destroy() // the relay link dropped
          return
        }
        return link.addCore(key)
      }
    }
  }
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  target = sent.ref
  await untilState(a, conv, sent.ref, 'sent')
  assert.ok(killed)
  await until(() => a.messenger.media.slots.used === 0, { what: 'slots released' })
})

test('private route turned on during the hold: no link opens, and the send resumes after', async t => {
  let allowed = true
  const { h, a, b, conv, skew } = await setup(t, { aOpts: { media: { allowed: () => allowed } } })
  await goOffline(a, b, conv, skew)
  const added = []
  const client = a.messenger.blind
  const connect = client.connect.bind(client)
  client.connect = async (keyPair) => {
    const link = await connect(keyPair)
    return { ...link, addCore: (key) => { added.push(b4a.toString(key, 'hex')); return link.addCore(key) } }
  }
  const post = h.blind.post.bind(h.blind)
  h.blind.post = async (route, body) => {
    const out = await post(route, body)
    if (route === 'v3/blind/hold' && body.tokens.length) allowed = false
    return out
  }
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await until(() => !allowed, { what: 'the hold' })
  await tick(1500)
  assert.ok(!added.includes(sent.ref), 'nothing uploaded on the private route')
  assert.equal(a.messenger.media.out.links.size, 0)
  assert.equal((await statusOf(a, conv, sent.ref)).state, 'paused')
  allowed = true
  await untilState(a, conv, sent.ref, 'sent')
})

test('cancel that loses the race to the descriptor keeps the message on record', async t => {
  const { a, conv } = await setup(t)
  let open
  const gate = new Promise(resolve => { open = resolve })
  let entered = false
  const send = a.messenger.send.bind(a.messenger)
  a.messenger.send = async (id, body) => {
    if (body.media) {
      entered = true
      await gate
    }
    return send(id, body)
  }
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await until(() => entered, { what: 'the descriptor on its way' })
  const cancelling = a.messenger.media.cancel(conv, sent.ref)
  open()
  await assert.rejects(cancelling, (err) => err.code === 'MEDIA_ALREADY_SENT')
  const saved = await a.kv.get('v3/media/' + sent.ref)
  assert.ok(saved.message && saved.message.id, 'a reopened tab won\'t send it twice')
})

test('delete during a download: the chat goes, and the media core with it', async t => {
  const { a, b, conv } = await setup(t)
  const { core, descriptor } = await forged(a, conv, fx.jpeg(640, 480, 100 * 1000), {}, { serve: false })
  t.after(() => core.close())
  await a.messenger.send(conv, { media: descriptor })
  const ref = { from: a.hex, ts: Date.now(), media: descriptor }
  await untilState(b, conv, ref, 'downloading')
  await b.messenger.deleteConversation(conv)
  assert.equal(await stored(b.store, descriptor.core.key), false)
  await until(() => b.messenger.media.in.active.size === 0, { what: 'the download stopped' })
})

test('retry: a send whose core left the device stays failed', async t => {
  const { a, conv } = await setup(t)
  const { bytes, meta } = JPEG()
  const sent = await a.messenger.media.send(conv, bytes, meta)
  await untilState(a, conv, sent.ref, 'delivered')
  const rec = a.messenger.media.records.get(sent.ref)
  Object.assign(rec, { state: 'failed', reason: 'gone', ended: true })
  a.messenger.media.retry(conv, sent.ref)
  assert.deepEqual([rec.state, rec.reason], ['failed', 'gone'])
})

test('links: at most two media links at once, however many photos are on their way', async t => {
  const { a, b, conv, skew } = await setup(t)
  await goOffline(a, b, conv, skew)
  const slots = a.messenger.media.slots
  const acquire = slots.acquire.bind(slots)
  let most = 0
  slots.acquire = () => {
    const release = acquire()
    most = Math.max(most, slots.used)
    return release
  }
  const refs = []
  for (let i = 0; i < 4; i++) {
    const { bytes, meta } = JPEG(400 * 1000)
    refs.push((await a.messenger.media.send(conv, bytes, meta)).ref)
  }
  for (const ref of refs) await untilState(a, conv, ref, 'sent')
  assert.ok(most >= 1 && most <= 2, 'at most two at once (saw ' + most + ')')
})

test('prune leaves a photo whose download is running, which would write its state back', async t => {
  const { a, b, conv } = await setup(t)
  const { core, descriptor } = await forged(a, conv, fx.jpeg(640, 480, 100 * 1000), {}, { serve: false })
  t.after(() => core.close())
  const ref = { from: a.hex, ts: Date.now() - 1000, media: descriptor }
  await untilState(b, conv, ref, 'downloading')
  assert.equal(await b.messenger.media.prune({ conversationId: conv, before: Date.now() }), 0)
  await untilState(b, conv, ref, 'unavailable')
  assert.equal(await b.messenger.media.prune({ conversationId: conv, before: Date.now() }), 1)
  await tick(500)
  assert.equal((await statusOf(b, conv, ref)).state, 'removed')
})

