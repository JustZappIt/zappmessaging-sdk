'use strict'

/**
 * Protocol v3 end to end on the browser seams, in Node (M5):
 * - modules resolve as in a browser bundle (browser-env.js): sodium-javascript
 *   with the fills, IdbStorage for rocksdb-native, hyperdht's browser stub,
 *   no UDP, no native addon;
 * - storage is IndexedDB (fake-indexeddb), sealed, one factory per "browser";
 * - each session reaches the DHT through its own WebSocket to a local relay
 *   built from the zapp-dht-relay fork (a child process, browser-net.js);
 * - the mailbox is reached through the HTTP seam, as W7's route-classed
 *   transport.request would carry it.
 * No live server is contacted.
 */

// Test-side Node modules load before the browser resolver is installed.
const test = require('node:test')
const assert = require('node:assert/strict')
const WebSocket = require('ws')
const { IDBFactory } = require('fake-indexeddb')
const env = require('./helpers/browser-env')

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const net = require('./helpers/browser-net')
const { FakeMailboxServer } = require('./helpers/v3-mailbox-server')
const { createWebMessenger, RelayLinks, RelaySwarm, ROUTE_CLASSES, LINK_ROUTE_CLASSES, v3 } = require('../browser')

/** Resolve when `fn()` is truthy; reject after `timeout` ms. */
async function until (fn, { timeout = 20000, interval = 50, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, interval))
  }
  throw new Error('timed out waiting for ' + what)
}

function inbox (messenger) {
  const messages = []
  messenger.on('message', (m) => messages.push(m))
  return messages
}

const FAST = {
  delivery: { checkMs: 1500, resumeDelayMs: 800, tickMs: 200, linkLingerMs: 500 },
  catchUp: { appearMs: 1500, settleMs: 8000, gapMinMs: 50, gapMaxMs: 300 },
  rekey: { graceMs: 300, resendMinMs: 1000, resendMaxMs: 4000, retryMs: 500 },
  ackDelay: () => 50 + Math.floor(Math.random() * 200)
}

/**
 * W7's transport.request: route classes checked, JSON over bytes. Mailbox
 * classes go to the in-process mailbox; hold and ack over real HTTP to the
 * blind peer's API (the child process), when there is one.
 */
function fakeTransport (server, blindHttp = null) {
  const calls = []
  async function request ({ cls, path, method, headers, body }) {
    calls.push({ cls, path })
    assert.equal(method, 'POST')
    assert.equal(headers['content-type'], 'application/json')
    const route = path.slice(1)
    assert.ok(ROUTE_CLASSES[route] === cls || LINK_ROUTE_CLASSES[route] === cls, 'route ' + route + ' under its own class')
    if (cls === 'hold' || cls === 'ack') {
      const res = await fetch(blindHttp + path, { method, headers, body })
      return { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()) }
    }
    try {
      const out = await server.post(route, JSON.parse(body))
      return { status: 200, headers: [], body: new Uint8Array(b4a.from(JSON.stringify(out || {}))) }
    } catch (err) {
      return { status: 403, headers: [], body: new Uint8Array(b4a.from(JSON.stringify({ error: err.message }))) }
    }
  }
  return { request, calls }
}

async function setup (t, { blindPeer = false } = {}) {
  const relay = await net.start({ blindPeer })
  const server = new FakeMailboxServer()
  const transport = fakeTransport(server, relay.blindPeer && relay.blindPeer.http)
  const webs = []
  t.after(async () => {
    for (const w of webs) await w.close().catch(() => {})
    await relay.stop()
  })

  /** A browser: its own IndexedDB, identity and storage key. */
  function browser ({ identity = hcrypto.keyPair(), indexedDB = new IDBFactory(), key = hcrypto.randomBytes(32), max = 4, now, stamp } = {}) {
    const sockets = []
    const links = () => new RelayLinks({
      open: () => {
        const ws = new WebSocket(relay.url)
        sockets.push(ws)
        return ws
      }
    })
    const progress = []
    const web = createWebMessenger({
      identity,
      storage: { key, indexedDB, locks: null },
      relay: { links },
      http: { request: transport.request },
      blindPeer: relay.blindPeer ? { publicKey: b4a.from(relay.blindPeer.publicKey, 'hex'), stamp } : null,
      // Deposits are stamped by default (M7); the fake mailbox doesn't
      // check, so the timed tests here don't pay for real work.
      mailbox: { powBits: 1 },
      sessions: { max },
      isContact: () => true, // they know each other: nothing waits as a request
      now,
      options: FAST
    })
    webs.push(web)
    return {
      web,
      identity,
      indexedDB,
      key,
      sockets,
      progress,
      hex: b4a.toString(identity.publicKey, 'hex'),
      async open () {
        await web.open({ onprogress: (p) => progress.push(p) })
        return web.messenger
      }
    }
  }

  return { relay, server, transport, browser }
}

async function dmPair (env_, { a: aOpts, b: bOpts } = {}) {
  const a = env_.browser(aOpts)
  const b = env_.browser(bOpts)
  const am = await a.open()
  const bm = await b.open()
  const conv = await am.startDirect(b.hex)
  await am.online.open(conv)
  await bm.drainMailbox()
  await bm.online.open(conv)
  await am.drainMailbox()
  await until(() => am.session(conv)?.peers.has(b.hex) && bm.session(conv)?.peers.has(a.hex), { what: 'DM over the relay', timeout: 30000 })
  return { a, b, am, bm, conv }
}

test('browser seams: a DM over the relay, IndexedDB and the HTTP seam, both ways', async (t) => {
  const e = await setup(t)
  const { a, b, am, bm, conv } = await dmPair(e)
  const aIn = inbox(am)
  const bIn = inbox(bm)

  await am.send(conv, { text: 'hello from a browser' })
  await bm.send(conv, { text: 'and back' })
  await until(() => aIn.length === 1 && bIn.length === 1, { what: 'messages', timeout: 20000 })
  assert.deepEqual(bIn[0].body, { text: 'hello from a browser' })
  assert.deepEqual(aIn[0].body, { text: 'and back' })

  // The session's swarm is the relay one, on a per-session key, not the identity.
  const session = am.session(conv)
  assert.ok(session.day.swarm instanceof RelaySwarm)
  const peer = session.peers.get(b.hex)
  assert.ok(!b4a.equals(peer.conn.publicKey, a.identity.publicKey))
  assert.equal(b4a.toString(peer.conn.remotePublicKey, 'hex'), bm.session(conv).sessionKey)

  // Every mailbox call went through the seam, each under its class.
  const classes = new Set(e.transport.calls.map(c => c.cls))
  assert.deepEqual([...classes].sort(), ['mailbox-deposit', 'mailbox-read'])

  // A group link's reads go under their own class, so W7 can send them apart.
  const club = await am.createGroup({ name: 'club' })
  const link = await am.links.create(club)
  await bm.links.request(link.token)
  const mark = e.transport.calls.length
  await am.links._readAllNow()
  assert.equal((await am.links.requests(club)).length, 1)
  assert.deepEqual(e.transport.calls.slice(mark).map(c => c.cls + ' ' + c.path), ['mailbox-link-read /v3/list', 'mailbox-link-read /v3/ack'])

  // Storage opened with progress, both databases.
  assert.ok(a.progress.some(p => p.stage === 'cores' && p.phase === 'done'))
  assert.ok(a.progress.some(p => p.stage === 'state' && p.phase === 'done'))
  assert.ok(a.progress.some(p => p.stage === 'messenger' && p.phase === 'done'))

  // Nothing Bare- or Node-only, and no native addon, was loaded on the browser path.
  assert.deepEqual(env.forbiddenLoads(), [])
  assert.deepEqual(env.nativeFilesLoaded(), [])
})

test('browser seams: a dropped relay link resumes, and the chat carries on', async (t) => {
  const e = await setup(t)
  const { b, am, bm, conv } = await dmPair(e)
  const bIn = inbox(bm)
  await am.send(conv, { n: 1 })
  await until(() => bIn.length === 1, { what: 'first message' })

  const swarm = am.session(conv).day.swarm
  assert.equal(swarm.links, 1)
  assert.ok((await e.relay.drop()) >= 2, 'both sessions had a relay link')
  // Each side's link source reconnects, a new swarm rejoins with the same session key, peers meet again.
  await until(() => swarm.links === 2, { what: 'a new link', timeout: 20000 })
  await until(() => am.session(conv).peers.has(b.hex) && bm.session(conv).peers.has(am.self), { what: 'peers again', timeout: 40000 })
  await am.send(conv, { n: 2 })
  await until(() => bIn.length === 2, { what: 'message after the resume', timeout: 20000 })
  assert.deepEqual(bIn.map(m => m.body.n), [1, 2])
})

test('browser seams: at the day switch a session moves to a new relay connection with a fresh key (F7)', async (t) => {
  const e = await setup(t)
  const identityA = hcrypto.keyPair()
  const identityB = hcrypto.keyPair()
  // Shift both clocks so this conversation's switch comes 4 s from now.
  const secret = v3.kdf.dmSecret(identityA, identityB.publicKey)
  const real = Date.now()
  const delta = v3.topics.nextSwitchAt(secret, real) - real - 4000
  const now = () => Date.now() + delta
  const { a, b, am, bm, conv } = await dmPair(e, { a: { identity: identityA, now }, b: { identity: identityB, now } })
  const before = { key: am.session(conv).sessionKey, topic: am.session(conv).day.topic, socket: a.sockets.at(-1) }
  const days = []
  am.on('session-day', (d) => days.push(d))

  await until(() => days.length === 1, { what: 'the switch', timeout: 15000 })
  await until(() => am.session(conv).peers.has(b.hex) && bm.session(conv).peers.has(a.hex), { what: 'peers on the new day', timeout: 40000 })
  assert.notEqual(am.session(conv).sessionKey, before.key)
  assert.ok(!b4a.equals(am.session(conv).day.topic, before.topic))
  // The old day's WebSocket is closed; the new day runs on a new one.
  assert.notEqual(a.sockets.at(-1), before.socket)
  assert.equal(before.socket.readyState, WebSocket.CLOSED)
  assert.equal(a.sockets.filter(s => s.readyState === WebSocket.OPEN).length, 1)

  const bIn = inbox(bm)
  await am.send(conv, { after: 'switch' })
  await until(() => bIn.length === 1, { what: 'a message on the new day', timeout: 20000 })
})

test('browser seams: to an offline recipient through the blind peer, over the relay and HTTP', async (t) => {
  const e = await setup(t, { blindPeer: true })
  const stamps = []
  // The hold's proof of work (M8's stampHold in the app) is passed through.
  const a = e.browser({ stamp: async (req) => { stamps.push(req); return { nonce: 0 } } })
  const b = e.browser()
  const am = await a.open()
  const bm = await b.open()
  const bIn = inbox(bm)
  // First contact through the mailbox; neither side ever comes online.
  const conv = await am.startDirect(b.hex)
  await bm.drainMailbox()
  await am.drainMailbox()

  // B is absent from every view, so A registers at once: a hold over HTTP,
  // then a link through the relay that the blind peer pulls the core over.
  const sent = await am.send(conv, { text: 'while you were away' })
  await until(() => am.deliveryState(sent.coreKey, sent.seq) !== 'sending', { what: 'Sent (held by the blind peer)', timeout: 30000 })
  let stats = (await e.relay.stats()).blind
  assert.ok(stats.holds >= 1 && stats.adds >= 1)
  assert.ok(stamps.length >= 1 && stamps[0].core === sent.coreKey && stamps[0].budget > 0, 'each hold is stamped')
  assert.ok(Number.isSafeInteger(stamps[0].ts), 'for its own ts (the stamp period)')

  // B catches up from the blind peer over its own relay link (the messenger
  // may already have started one), then acks over HTTP.
  await bm.catchUp([conv])
  await until(() => bIn.length === 1, { what: 'caught up', timeout: 30000 })
  assert.deepEqual(bIn[0].body, { text: 'while you were away' })
  assert.deepEqual(am.online.list(), [])
  assert.deepEqual(bm.online.list(), [], 'never online: it came from the blind peer')
  await until(async () => (await e.relay.stats()).blind.acks >= 1, { what: 'the ack', timeout: 20000 })
  await until(async () => (await e.relay.stats()).blind.records === 0, { what: 'acked by every recipient: purged', timeout: 20000 })
  stats = (await e.relay.stats()).blind
  assert.deepEqual(stats.refused, [])
  assert.equal(stats.stubs, 1)

  const classes = new Set(e.transport.calls.map(c => c.cls))
  for (const cls of ['hold', 'ack', 'mailbox-deposit', 'mailbox-read']) assert.ok(classes.has(cls), cls)
  // Each blind-peer link had its own relay WebSocket: A's upload and B's catch-up.
  assert.ok(stats.links >= 2)
  assert.deepEqual(env.forbiddenLoads(), [])
})

test('browser seams: only active conversations are online, within the cap', async (t) => {
  const e = await setup(t)
  const a = e.browser({ max: 1 })
  const b = e.browser()
  const c = e.browser()
  const am = await a.open()
  await b.open()
  await c.open()

  // Nothing is online until the app asks.
  const ab = await am.startDirect(b.hex)
  const ac = await am.startDirect(c.hex)
  assert.equal(am.session(ab), null)
  assert.equal(am.session(ac), null)
  assert.deepEqual(am.online.list(), [])

  assert.deepEqual(await am.online.open(ab), [])
  assert.ok(am.session(ab))
  // A second one over the cap of 1 takes the least recent offline.
  assert.deepEqual(await am.online.open(ac), [ab])
  assert.equal(am.session(ab), null)
  assert.ok(am.session(ac))
  assert.deepEqual(am.online.list(), [ac])
  // One relay WebSocket per online session: the closed session's link is gone.
  await until(() => a.sockets.filter(s => s.readyState === WebSocket.OPEN).length === 1, { what: 'one open link' })

  // An offline conversation still sends: the message is stored, and waits.
  const sent = await am.send(ab, { text: 'queued while offline' })
  assert.equal(am.deliveryState(sent.coreKey, sent.seq), 'sending')

  assert.equal(await am.online.close(ac), true)
  assert.equal(am.session(ac), null)
  assert.deepEqual(am.online.list(), [])
})

test('browser seams: state and messages survive a restart from IndexedDB', async (t) => {
  const e = await setup(t)
  const { a, b, am, bm, conv } = await dmPair(e)
  const bIn = inbox(bm)
  await am.send(conv, { n: 1 })
  await until(() => bIn.length === 1, { what: 'first message' })
  const coreLength = bm.conversation(conv).members.get(a.hex).current.key

  // B's browser closes; A writes meanwhile.
  await b.web.close()
  await am.send(conv, { n: 2 })

  // B reopens on the same IndexedDB with the same key: the conversation is there.
  const b2 = e.browser({ identity: b.identity, indexedDB: b.indexedDB, key: b.key })
  const bm2 = await b2.open()
  assert.ok(bm2.conversation(conv), 'conversation restored from the sealed KV')
  assert.equal(bm2.conversation(conv).members.get(a.hex).current.key, coreLength)
  const b2In = inbox(bm2)
  await bm2.online.open(conv)
  await until(() => b2In.some(m => m.body.n === 2), { what: 'the message sent while closed', timeout: 40000 })

  // A wrong key doesn't open it.
  const wrong = e.browser({ identity: b.identity, indexedDB: b.indexedDB, key: hcrypto.randomBytes(32) })
  await b2.web.close()
  await assert.rejects(wrong.open(), /does not open with this key/)
})

test('the browser entry exports the seams and the v3 module', () => {
  const browser = require('../browser')
  for (const name of ['createWebMessenger', 'relaySwarmFactory', 'RelayLinks', 'relayBlindPeer', 'corePost', 'IdbStorage', 'IdbKV', 'retention']) {
    assert.ok(browser[name], name)
  }
  assert.equal(browser.v3.Messenger, v3.Messenger)
  assert.equal(typeof browser.v3.OnlineSet, 'function')
})

test('the web seams carry the stamp bits: each server\'s own bits, and a raise reaches the default deposit stamp (SR H5)', async () => {
  const web = createWebMessenger({
    identity: hcrypto.keyPair(),
    storage: { key: hcrypto.randomBytes(32), indexedDB: new IDBFactory(), locks: null },
    relay: { links: () => { throw new Error('no relay in this test') } },
    http: { request: async () => ({ status: 200, headers: [], body: new Uint8Array(b4a.from('{}')) }) },
    blindPeer: { publicKey: hcrypto.randomBytes(32), stamp: async () => ({}), powBits: 5 },
    mailbox: { powBits: 1 },
    options: FAST
  })
  const m = await web.open()
  try {
    assert.equal(m.mailbox.powBits.base, 1)
    assert.equal(m.blind._bits.base, 5)
    const box = hcrypto.randomBytes(64)
    const to = b4a.toString(hcrypto.randomBytes(32), 'hex')
    assert.equal((await m.mailbox.stamp(box, to)).bits, 1)
    assert.equal((await m.mailbox.stamp(box, to, { bits: 3 })).bits, 3)
  } finally {
    await web.close()
  }
})

test('close() ends HTTP calls still waiting for their route (Nym down, no answer yet), so it never hangs', async () => {
  // W7 holds a hold or ack that may not go direct until Nym is back; this one never answers.
  const holds = []
  async function request ({ cls, body }, { signal } = {}) {
    if (cls !== 'hold') return { status: 200, headers: [], body: new Uint8Array(b4a.from('{}')) }
    holds.push(JSON.parse(body))
    return new Promise((resolve, reject) => {
      if (signal) signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }
  const web = createWebMessenger({
    identity: hcrypto.keyPair(),
    storage: { key: hcrypto.randomBytes(32), indexedDB: new IDBFactory(), locks: null },
    relay: { links: () => { throw new Error('no relay in this test') } },
    http: { request },
    blindPeer: { publicKey: hcrypto.randomBytes(32) },
    options: FAST
  })
  const m = await web.open()
  const conv = await m.startDirect(b4a.toString(hcrypto.keyPair().publicKey, 'hex'))
  await new Promise(resolve => setTimeout(resolve, FAST.delivery.resumeDelayMs + 200))
  await m.send(conv, { text: 'to someone offline' })
  await until(() => holds.length > 0, { what: 'the hold, queued' })
  let timer
  const hung = new Promise(resolve => { timer = setTimeout(() => resolve('hung'), 5000) })
  assert.equal(await Promise.race([web.close().then(() => 'closed'), hung]), 'closed')
  clearTimeout(timer)
})
