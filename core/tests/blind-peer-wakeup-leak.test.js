/**
 * The blind-peer wakeup leak (v4 plan (b), PR M1) and its fix, against the
 * deployed blind-peer 3.12.2 on real Noise streams.
 *
 * Every leak test runs twice. Against the stock constructor it must SEE the
 * leak: that proves the probe is a real probe. Against the launcher's
 * createBlindPeer (inert wakeup) it must see nothing.
 *
 * Cast: M is the identity being targeted (the referrer). Alice sends M a
 * direct chat, so her core is registered with referrer = M, the way shipped
 * phones do it (core/lib/p2p-manager.js _ensureLocalCore). The stranger and
 * the attacker know only M's public key.
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPeering = require('blind-peering')
const {
  BlindPeer, Network, fromServer, sleep, temporary, until, startBlindPeer, dial, wakeupSpeaker
} = require('./helpers/blind-peer-net')
const { createBlindPeer } = require('../../server/blind-peer-relay')
const { isInertWakeup, assertWakeupOff, inertWakeup } = require('../../server/inert-wakeup')

const ProtomuxRPC = fromServer('protomux-rpc')
const { AddCoreEncoding } = fromServer('blind-peer-encodings')
const { ForwardPushRequest } = fromServer('blind-push/encodings')

// Against stock 3.12.2 the leak shows within ~100 ms on this in-memory
// network; the fixed relay gets fifteen times that to prove it stays quiet.
const QUIET_MS = 1500

const MODES = {
  stock: (storage, opts) => new BlindPeer(storage, opts),
  fixed: createBlindPeer
}

const hex = key => b4a.toString(key, 'hex')

function client (t, network, blindPeer, name, opts = {}) {
  const keyPair = crypto.keyPair()
  const store = new Corestore(temporary(t))
  const peering = new BlindPeering(network.dht(keyPair), store, {
    keys: [blindPeer.swarm.keyPair.publicKey], pick: 1, ...opts
  })
  peering.keyPair = keyPair
  t.after(async () => { await peering.close(); await store.close() })
  return { name, keyPair, store, peering }
}

async function mirrored (blindPeer, core) {
  await until(async () => {
    await blindPeer.flush()
    const record = await blindPeer.db.getCoreRecord(core.key)
    return record && record.length === core.length && record.bytesAllocated > 0
  })
}

/**
 * A relay holding one direct chat to M: Alice's core, three blocks, referrer M.
 */
async function world (t, mode, blindPeerOpts = {}) {
  const network = new Network()
  t.after(() => network.destroy())
  const blindPeer = await startBlindPeer(t, network, MODES[mode], blindPeerOpts)
  const m = crypto.keyPair()
  const alice = client(t, network, blindPeer, 'alice')
  const toM = alice.store.get({ name: 'dm-to-m', valueEncoding: 'binary' })
  await toM.append([b4a.from('one'), b4a.from('two'), b4a.from('three')])
  await alice.peering.addCore(toM, { referrer: m.publicKey, priority: 1, announce: false })
  await mirrored(blindPeer, toM)
  const record = await blindPeer.db.getCoreRecord(toM.key)
  assert.ok(record.referrer && b4a.equals(record.referrer, m.publicKey), 'the relay stored M as referrer')
  return { network, blindPeer, m, alice, toM }
}

// M online, replicating Alice's core through the relay as the phone does.
// With speaksWakeup M also opens its own identity topic (the owner's "latest
// 32" view, which keeps the topic B0 rides on alive); shipped phones don't.
async function ownerOnline (t, w, { speaksWakeup = true } = {}) {
  const owner = wakeupSpeaker(t)
  if (speaksWakeup) {
    owner.attach(dial(t, w.network, w.blindPeer, w.m))
    owner.open(w.m.publicKey)
  }
  const phone = client(t, w.network, w.blindPeer, 'm')
  const copy = phone.store.get({ key: w.toM.key })
  await phone.peering.addCore(copy, { priority: 1, announce: false })
  await until(async () => { await copy.update({ wait: true }); return copy.length === w.toM.length })
  assert.equal(b4a.toString(await copy.get(2)), 'three', 'M is online and replicating')
  return owner
}

// Alice's own registration opened M's topic on the stock relay, and an
// active topic is offered to every new connection. Close it, so that in
// tests 2 and 3 the only thing that can reopen it is the attacker's request.
async function closeTopic (w) {
  for (const session of [...w.blindPeer.wakeup.getSessions(w.m.publicKey)]) session.destroy()
  assert.equal(w.blindPeer.wakeup.getSessions(w.m.publicKey).length, 0)
}

async function quiet (...speakers) {
  await sleep(QUIET_MS)
  for (const s of speakers) {
    assert.deepEqual(s.announcedKeys(), [], 'nothing announced')
    assert.equal(s.seen.peers, 0, 'no wakeup channel opened')
    assert.equal(s.seen.offered, 0, 'the relay offered no topic')
    assert.equal(s.wakeup.stats.wireAnnounce.rx, 0, 'no announce on the wire')
  }
}

test('the launcher constructs its blind peer with wakeup off, and refuses one without', async t => {
  const network = new Network()
  t.after(() => network.destroy())
  const fixed = await startBlindPeer(t, network, createBlindPeer, { wakeup: { stray: true } })
  assert.equal(fixed.ownsWakeup, false)
  assert.ok(isInertWakeup(fixed.wakeup), 'a caller-supplied wakeup is overridden')
  assertWakeupOff(fixed)

  const stock = await startBlindPeer(t, network, MODES.stock)
  assert.throws(() => assertWakeupOff(stock), /wakeup must be disabled/)
  assert.throws(() => assertWakeupOff({ ownsWakeup: false, wakeup: {} }), /wakeup must be disabled/)

  const stub = inertWakeup()
  assert.deepEqual(stub.getSessions(null, { discoveryKey: b4a.alloc(32) }), [])
  let cleared = 0
  const session = stub.session(b4a.alloc(32), { remoteAttached () { cleared++ } })
  assert.equal(cleared, 1, "blind-peer's 15 s handler timer is cleared at once")
  assert.equal(session.hasStream({}), true)
  assert.deepEqual(session.peers, [])
  assert.equal(session.getPeer({}), null)
})

test('1. a stranger probing M gets nothing while M is connected', async t => {
  for (const mode of ['stock', 'fixed']) {
    await t.test(mode, async t => {
      const w = await world(t, mode)
      const owner = await ownerOnline(t, w)
      const stranger = wakeupSpeaker(t)
      stranger.attach(dial(t, w.network, w.blindPeer))
      stranger.open(w.m.publicKey)

      if (mode === 'stock') {
        await until(() => stranger.announcedKeys().includes(hex(w.toM.key)))
        await until(() => owner.announcedKeys().includes(hex(w.toM.key)))
        return
      }
      await quiet(stranger, owner)
    })
  }
})

test('2. add-core with a victim referrer subscribes nothing', async t => {
  for (const mode of ['stock', 'fixed']) {
    await t.test(mode, async t => {
      const w = await world(t, mode)
      await ownerOnline(t, w, { speaksWakeup: false })
      await closeTopic(w)
      const attacker = wakeupSpeaker(t)
      attacker.acceptOffersFor(w.m.publicKey)
      const stream = dial(t, w.network, w.blindPeer)
      // The relay opens its RPC channel as soon as it connects; ours has to
      // exist by then, as in any real client, or the two cross and close.
      const rpc = new ProtomuxRPC(stream, { id: w.blindPeer.swarm.keyPair.publicKey, valueEncoding: c.none })
      attacker.attach(stream)
      const store = new Corestore(temporary(t))
      t.after(() => store.close())
      const bait = store.get({ name: 'bait' })
      await bait.append(b4a.from('x'))
      await stream.opened
      await sleep(200)
      assert.equal(attacker.seen.offered, 0, 'connecting alone offers no topic')
      const record = await rpc.request(
        'add-core',
        { key: bait.key, referrer: w.m.publicKey, priority: 0, announce: false },
        AddCoreEncoding
      )
      assert.ok(b4a.equals(record.key, bait.key), 'the registration itself is accepted')

      if (mode === 'stock') {
        await until(() => attacker.announcedKeys().includes(hex(w.toM.key)))
        assert.ok(attacker.seen.offered > 0, 'the relay opened M\'s topic on the registering stream')
        return
      }
      await quiet(attacker)
    })
  }
})

test('3. the cores batch path with a victim referrer subscribes nothing', async t => {
  for (const mode of ['stock', 'fixed']) {
    await t.test(mode, async t => {
      const w = await world(t, mode)
      await ownerOnline(t, w, { speaksWakeup: false })
      await closeTopic(w)
      const attacker = wakeupSpeaker(t)
      attacker.acceptOffersFor(w.m.publicKey)
      // blind-peering's own `wakeup` option attaches it to the connection it
      // opens, and addCore sends the muxer's `cores` message.
      const mallory = client(t, w.network, w.blindPeer, 'mallory', { wakeup: attacker.wakeup })
      const bait = mallory.store.get({ name: 'bait' })
      await bait.append(b4a.from('x'))
      await mallory.peering.addCore(bait, { referrer: w.m.publicKey, priority: 0, announce: false })
      await mirrored(w.blindPeer, bait)

      if (mode === 'stock') {
        await until(() => attacker.announcedKeys().includes(hex(w.toM.key)))
        assert.ok(attacker.seen.offered > 0, 'the relay opened M\'s topic on the registering stream')
        return
      }
      await quiet(attacker)
    })
  }
})

test('4. announceToReferrer sends nothing when a core sent to M grows', async t => {
  for (const mode of ['stock', 'fixed']) {
    await t.test(mode, async t => {
      const w = await world(t, mode)
      const owner = await ownerOnline(t, w)
      const stranger = wakeupSpeaker(t)
      stranger.attach(dial(t, w.network, w.blindPeer))
      stranger.open(w.m.publicKey)
      if (mode === 'stock') await until(() => stranger.announcedKeys().length > 0)
      else await sleep(200)
      const before = { owner: owner.seen.announced.length, stranger: stranger.seen.announced.length }

      const tracker = w.blindPeer.activeReplication.get(hex(w.toM.discoveryKey))
      assert.ok(tracker, 'the relay tracks Alice\'s core')
      let ran = 0
      const original = tracker.announceToReferrerBound
      tracker.announceToReferrerBound = (...args) => { ran++; return original(...args) }

      await w.toM.append(b4a.from('four'))
      await mirrored(w.blindPeer, w.toM)
      await until(() => ran > 0)

      if (mode === 'stock') {
        const live = s => s.seen.announced.slice(before[s === owner ? 'owner' : 'stranger'])
        await until(() => live(stranger).some(e => b4a.equals(e.key, w.toM.key) && e.length === 4))
        return
      }
      await quiet(stranger, owner)
    })
  }
})

test('5. mirroring and replication still work: M reads Alice\'s message while she is offline', async t => {
  const w = await world(t, 'fixed')
  await w.alice.peering.close()
  await sleep(100)
  const phone = client(t, w.network, w.blindPeer, 'm')
  const copy = phone.store.get({ key: w.toM.key })
  await phone.peering.addCore(copy, { priority: 1, announce: false })
  await until(async () => { await copy.update({ wait: true }); return copy.length === 3 })
  assert.deepEqual(
    [await copy.get(0), await copy.get(1), await copy.get(2)].map(String),
    ['one', 'two', 'three']
  )

  // Alice comes back and writes again; the relay pulls it and M gets it.
  await w.toM.append(b4a.from('four'))
  const alice2 = new BlindPeering(w.network.dht(w.alice.keyPair), w.alice.store, {
    keys: [w.blindPeer.swarm.keyPair.publicKey], pick: 1
  })
  alice2.keyPair = w.alice.keyPair
  t.after(() => alice2.close())
  await alice2.addCore(w.toM, { referrer: w.m.publicKey, priority: 1, announce: false })
  await mirrored(w.blindPeer, w.toM)
  await until(async () => { await copy.update({ wait: true }); return copy.length === 4 })
  assert.equal(String(await copy.get(3)), 'four')
})

test('6. a notification still forwards to the push gateway', async t => {
  const network = new Network()
  t.after(() => network.destroy())
  const gateway = crypto.keyPair()
  const forwarded = []
  network.serve(gateway, stream => {
    // protomux-rpc-client addresses a service by the server's key as RPC id.
    const rpc = new ProtomuxRPC(stream, { id: gateway.publicKey, valueEncoding: c.none })
    rpc.respond('forward-push', { requestEncoding: ForwardPushRequest, responseEncoding: c.none }, request => {
      forwarded.push(request)
    })
  })
  const blindPeer = await startBlindPeer(t, network, createBlindPeer, { pushGatewayKeys: [gateway.publicKey] })
  assertWakeupOff(blindPeer)
  const m = crypto.keyPair()
  const alice = client(t, network, blindPeer, 'alice')
  const toM = alice.store.get({ name: 'dm-to-m', valueEncoding: 'binary' })
  await toM.append([b4a.from('one'), b4a.from('two')])
  await alice.peering.addCore(toM, { referrer: m.publicKey, priority: 1, announce: false })
  await mirrored(blindPeer, toM)

  const sent = new Promise(resolve => blindPeer.once('notification-sent', resolve))
  await alice.peering.sendNotification(toM, { index: 1, appId: 'zapp-test' })
  await sent
  await until(() => forwarded.length === 1)
  assert.equal(forwarded[0].appId, 'zapp-test')
  assert.ok(forwarded[0].payload, 'the gateway received a blind-push payload')
  assert.equal(blindPeer.stats.notificationsSent, 1)
})
