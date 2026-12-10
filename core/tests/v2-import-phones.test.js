'use strict'

/**
 * M10b against local v2 phones built from the shipped phone code (plan l,
 * scenarios 2, 3, 4 and 14, on a local testnet; v2-phone-net.js): the
 * session in the browser's module set, its relay links tagged by route as
 * W7 tags them, its mailbox calls over fetch to the real v2 mailbox.
 *
 * What is shown: queued and live messages come in; the phones name their
 * cores and M9 is asked to read them; nothing is announced or listened for,
 * and no phone ever gets a frame from the session; a link to someone else's
 * group gets the creator's admission, then the group's phones; the user's
 * own link is dropped by their phone; the old app taking the admission
 * first is healed by the request's daily resend; without Nym, nothing moves.
 */

// Test-side Node modules load before the browser resolver is installed.
const test = require('node:test')
const assert = require('node:assert/strict')
const WebSocket = require('ws')
const phoneNet = require('./helpers/v2-phone-net')
const { MemoryKV } = require('../lib/v3/memory-kv')
const benv = require('./helpers/browser-env')

const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { RelayLinks, ImportSession } = require('../browser')
const { fakeRecovery, clocks, until, hex, DAY } = require('./helpers/import-fakes')
const { PONG } = require('../lib/v2-import/receiver')

const SEED = { me: 1, ana: 2, cy: 3, ben: 4 }
const seeded = (n) => crypto.keyPair(b4a.alloc(32, n))

/** The web side: one session with W7-shaped links and calls. */
function web (t, net, { identity = seeded(SEED.me), kv = new MemoryKV(), c = clocks(Date.now()), route = { link: 'nym', call: 'nym' }, options = {} } = {}) {
  const calls = []
  const opened = []
  const links = () => {
    const source = new RelayLinks({
      open: () => {
        const ws = new WebSocket(net.url)
        opened.push(ws)
        return ws
      },
      backoffMs: [50, 100, 200]
    })
    // W7's RelaySocket carries the route it travels on; tag ours the same way.
    const use = source.use.bind(source)
    source.use = (hook) => use((socket) => { socket.route = route.link; return hook(socket) })
    return source
  }
  const request = async ({ cls, path, method, headers, body }, { signal } = {}) => {
    calls.push({ cls, path })
    const res = await fetch(net.mailbox + path, { method, headers, body, signal })
    return { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()), route: route.call }
  }
  const imported = []
  const recovery = fakeRecovery()
  const s = new ImportSession({
    identity,
    kv,
    relay: { links },
    http: { request },
    recovery,
    importer: async (target, records, meta) => { imported.push({ target, records, meta }) },
    now: c.now,
    monotonic: c.monotonic,
    options: { tickMs: 100, drainMs: 300, fastDrainMs: 150, recoverDelayMs: 50, refusedRetryMs: 500, ...options }
  })
  t.after(() => s.close())
  return { s, calls, opened, imported, recovery, kv, c, route, identity, self: hex(identity.publicKey) }
}

async function network (t) {
  const net = await phoneNet.start()
  t.after(() => net.stop())
  return net
}

const texts = (w) => w.imported.flatMap(i => i.records.map(r => r.content))

/** Every byte the session wrote to `name`'s phone is a whole pong (and there may be none). */
async function onlyPongs (net, name, from, { atLeast = 0 } = {}) {
  const { bytes } = await net.call('wire', { name, from })
  assert.ok(bytes.length >= atLeast * 10, 'at least ' + atLeast + ' pongs')
  const pong = b4a.toString(b4a.from(PONG), 'hex')
  assert.equal(bytes.length % pong.length, 0, 'whole frames')
  for (let i = 0; i < bytes.length; i += pong.length) assert.equal(bytes.slice(i, i + pong.length), pong, 'a pong, and nothing else')
}

test('H3: a contact\'s phone comes online; queued and live messages and its core come in; nothing goes back; 7 days, never again', { timeout: 120000 }, async t => {
  const net = await network(t)
  const me = hex(seeded(SEED.me).publicKey)
  const { publicKey: ana } = await net.call('phone', { name: 'ana', seed: SEED.ana })
  const dm = await net.call('create', { name: 'ana', type: 'direct', participants: [me], displayName: 'Mo' })
  for (const content of ['are you there?', 'call me']) await net.call('send', { name: 'ana', conversationId: dm.conversationId, content })

  const w = web(t, net, { options: { limitMs: 20000 } })
  await w.s.start({ contacts: [ana] })
  await until(() => texts(w).length === 2, { timeout: 30000, what: 'the queued messages' })
  assert.deepEqual(texts(w), ['are you there?', 'call me'])
  for (const i of w.imported) {
    assert.deepEqual(i.target, { type: 'direct', contact: ana })
    assert.deepEqual(i.meta, { origin: 'session', via: 'live', peer: ana })
  }

  // Live, while the session runs.
  await net.call('send', { name: 'ana', conversationId: dm.conversationId, content: 'oh hi' })
  await until(() => texts(w).includes('oh hi'), { timeout: 15000, what: 'the live message' })

  // Ana's phone named its DM core; M9 is asked to read it as Ana's side.
  const { key } = await net.call('coreKey', { name: 'ana', conversationId: dm.conversationId })
  await until(() => w.recovery.runs.length, { timeout: 15000, what: 'the M9 run' })
  assert.deepEqual(w.recovery.runs[0], [{ contact: ana, keys: [key], mine: false, group: null }])

  // Lookups only, and not one frame to the phone: no receipt, no ack, no invite.
  const relayed = await net.call('relayed')
  assert.equal(relayed.announces, 0)
  assert.equal(relayed.listens, 0)
  assert.equal(relayed.unannounces, 0)
  assert.ok(relayed.lookups.includes(dm.topic), 'the DM topic was looked up')
  assert.ok(relayed.lookups.every(topic => topic === dm.topic), 'and nothing else')
  assert.ok(relayed.connects.length > 0 && relayed.connects.every(k => k === ana), 'it dialled only the contact')
  // The phone's heartbeat pings: each gets a pong, and that is all that comes back.
  await net.call('heartbeat', { name: 'ana' })
  await until(async () => (await net.call('wire', { name: 'ana', from: me })).bytes.length >= 10, { timeout: 10000, what: 'a pong' })
  assert.deepEqual((await net.call('received', { name: 'ana', from: me })).frames, [])
  await onlyPongs(net, 'ana', me, { atLeast: 1 })
  assert.equal((await net.call('pending', { name: 'ana', conversationId: dm.conversationId })).pending, 3, 'the phone still holds them for the real app')
  assert.ok(w.calls.every(c => c.cls === 'v2-import'))

  // The window ends (compressed to 20 s), the phone is let go, and it never starts again.
  w.c.pass(20000)
  await until(() => w.s._snapshot().state === 'ended', { timeout: 10000, what: 'the end' })
  assert.equal(w.s._snapshot().endReason, 'limit')
  await until(async () => !(await net.call('connected', { name: 'ana', peer: me })).connected, { timeout: 15000, what: 'the phone to drop the session' })
  const again = web(t, net, { kv: w.kv, c: w.c })
  await assert.rejects(again.s.start({ contacts: [ana] }), e => e.code === 'ENDED')
  assert.equal(again.opened.length, 0, 'no relay link was opened')
  assert.equal(again.calls.length, 0, 'no call was made')
})

test('H5: a link to someone else\'s group; the creator admits; the group\'s phones; the own link is dropped', { timeout: 120000 }, async t => {
  const net = await network(t)
  const me = hex(seeded(SEED.me).publicKey)
  const { publicKey: cy } = await net.call('phone', { name: 'cy', seed: SEED.cy })
  const { publicKey: ben } = await net.call('phone', { name: 'ben', seed: SEED.ben })
  const group = await net.call('create', { name: 'cy', type: 'group', participants: [ben], displayName: 'Hikers' })
  const { link } = await net.call('link', { name: 'cy', conversationId: group.conversationId })
  await net.call('send', { name: 'cy', conversationId: group.conversationId, content: 'Saturday, 8am' })

  const w = web(t, net)
  await w.s.start({ name: 'Mo' })
  const added = await w.s.addLink(link)
  assert.equal(added.status, 'requested')
  await until(() => w.calls.some(c => c.path === '/put'), { timeout: 15000, what: 'the deposit' })

  // Cy's phone drains its link mailbox (it does on every own drain) and admits.
  await until(async () => (await net.call('drainOwner', { name: 'cy' })).handled > 0, { timeout: 15000, what: 'the request' })
  assert.ok((await net.call('participants', { name: 'cy', conversationId: group.conversationId })).participants.includes(me))
  await until(() => w.s._snapshot().links[0].status === 'joined', { timeout: 30000, what: 'the admission' })
  const status = w.s._snapshot()
  assert.deepEqual(status.groups, [{ topic: group.topic, name: 'Hikers', members: 2 }])
  assert.ok(!JSON.stringify(status).includes(group.groupId))

  // On the group topic: Cy's queued message, and Cy's core for M9.
  await until(() => texts(w).includes('Saturday, 8am'), { timeout: 30000, what: 'the group message' })
  const from = w.imported.find(i => i.records.some(r => r.content === 'Saturday, 8am'))
  assert.equal(from.target.type, 'group')
  assert.equal(from.target.topic, group.topic)
  assert.deepEqual(from.meta, { origin: 'session', via: 'live', peer: cy })
  const { key } = await net.call('coreKey', { name: 'cy', conversationId: group.conversationId })
  await until(() => w.recovery.runs.flat().some(n => n.keys.includes(key)), { timeout: 15000, what: 'Cy\'s group core' })
  assert.ok(w.recovery.runs.flat().filter(n => n.keys.includes(key)).every(n => n.group === group.groupId && n.mine === false))

  // Nothing the session did reached a phone as a frame, and nothing was announced.
  assert.deepEqual((await net.call('received', { name: 'cy', from: me })).frames, [])
  assert.deepEqual((await net.call('received', { name: 'ben', from: me })).frames, [])
  await onlyPongs(net, 'cy', me)
  await onlyPongs(net, 'ben', me)
  const relayed = await net.call('relayed')
  assert.equal(relayed.announces + relayed.listens + relayed.unannounces, 0)
  assert.ok(relayed.lookups.every(topic => topic === group.topic), 'only the group topic was looked up')
  assert.ok(relayed.connects.every(k => k === cy || k === ben), 'it dialled only members')

  // The user's own group link: their phone drops the request; the session keeps waiting.
  const mine = await net.call('phone', { name: 'old', seed: SEED.me })
  assert.equal(mine.publicKey, me)
  const own = await net.call('create', { name: 'old', type: 'group', participants: [ben], displayName: 'Mine' })
  const ownLink = (await net.call('link', { name: 'old', conversationId: own.conversationId })).link
  await w.s.addLink(ownLink)
  await until(() => w.calls.filter(c => c.path === '/put').length === 2, { timeout: 15000, what: 'the second deposit' })
  await until(async () => (await net.call('drainOwner', { name: 'old' })).handled > 0, { timeout: 15000, what: 'the own request' })
  await new Promise(resolve => setTimeout(resolve, 800))
  assert.equal(w.s._snapshot().links[1].status, 'requested', 'no answer comes for the own link')
})

test('the old app takes the admission first: the request\'s resend heals it once the app is closed', { timeout: 120000 }, async t => {
  const net = await network(t)
  const me = hex(seeded(SEED.me).publicKey)
  await net.call('phone', { name: 'cy', seed: SEED.cy })
  const { publicKey: ben } = await net.call('phone', { name: 'ben', seed: SEED.ben })
  const group = await net.call('create', { name: 'cy', type: 'group', participants: [ben], displayName: 'Hikers' })
  const { link } = await net.call('link', { name: 'cy', conversationId: group.conversationId })
  // The old app (same identity) is running and drains the mailbox first.
  await net.call('phone', { name: 'old', seed: SEED.me })

  const w = web(t, net, { options: { drainMs: 2000, fastDrainMs: 2000 } })
  await w.s.start()
  await w.s.addLink(link)
  await until(() => w.calls.some(c => c.path === '/put'), { timeout: 15000, what: 'the deposit' })
  await until(async () => (await net.call('drainOwner', { name: 'cy' })).handled > 0, { timeout: 15000, what: 'the request' })
  await net.call('drainOwn', { name: 'old' })
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.equal(w.s._snapshot().links[0].status, 'requested', 'the old app took it')

  // The app closes; a day later the session asks again (as phones do), and
  // the creator's phone re-sends the invite to a member asking again.
  await net.call('close', { name: 'old' })
  w.c.wall += DAY
  await until(() => w.calls.filter(c => c.path === '/put').length === 2, { timeout: 15000, what: 'the resend' })
  await until(async () => (await net.call('drainOwner', { name: 'cy' })).handled > 0, { timeout: 15000, what: 'the second request' })
  await until(() => w.s._snapshot().links[0].status === 'joined', { timeout: 30000, what: 'the admission' })
  assert.ok((await net.call('participants', { name: 'cy', conversationId: group.conversationId })).participants.includes(me))
})

test('Nym down: no link is used and no call answered off Nym; the session waits, then runs on Nym', { timeout: 120000 }, async t => {
  const net = await network(t)
  const me = hex(seeded(SEED.me).publicKey)
  const { publicKey: ana } = await net.call('phone', { name: 'ana', seed: SEED.ana })
  const dm = await net.call('create', { name: 'ana', type: 'direct', participants: [me] })
  await net.call('send', { name: 'ana', conversationId: dm.conversationId, content: 'waiting for you' })

  // Links that came up some other way: refused before the relay client
  // sees them, so nothing reaches the DHT and the session waits.
  const w = web(t, net, { route: { link: 'direct', call: 'nym' } })
  await w.s.start({ contacts: [ana] })
  await until(() => w.s._snapshot().route.refused >= 1, { timeout: 15000, what: 'a refused link' })
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.equal(w.s._snapshot().state, 'waiting')
  assert.equal((await net.call('relayed')).lookups.length, 0, 'nothing reached the DHT')
  assert.equal(texts(w).length, 0)

  // Nym back: the link source reconnects and the session runs over it.
  w.route.link = 'nym'
  await until(() => texts(w).includes('waiting for you'), { timeout: 30000, what: 'the message over Nym' })
  assert.equal(w.s._snapshot().state, 'running')
  await w.s.close()

  // A call that came back off Nym: the network stops; the window doesn't end.
  const off = web(t, net, { kv: w.kv, c: w.c, route: { link: 'nym', call: 'direct' } })
  await off.s.start()
  await until(() => off.s._snapshot().error === 'misrouted', { timeout: 15000, what: 'the misroute' })
  assert.equal(off.s._snapshot().state, 'paused')
  assert.equal(off.s._snapshot().endedAt, null)
  assert.equal(off.calls.length, 1, 'one call, and none after it')
})

test('the session ran in the browser\'s module set', () => {
  assert.deepEqual(benv.forbiddenLoads(), [])
})
