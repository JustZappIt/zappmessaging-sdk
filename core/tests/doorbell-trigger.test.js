/**
 * Test 7 of the M1 leak fix: the ntfy doorbell can ring without wakeup.
 *
 * server/doorbell-trigger.js is the fallback trigger, ready but disabled. It
 * runs here against a real blind peer built the way the launcher builds it
 * (wakeup off). The last test runs the trigger against the live doorbell's
 * own code once O1 has put a redacted snapshot of it in the repo; until then
 * it is skipped and says so.
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPeering = require('blind-peering')
const { Network, sleep, temporary, until, startBlindPeer } = require('./helpers/blind-peer-net')
const { createBlindPeer } = require('../../server/blind-peer-relay')
const { attachDoorbellTrigger } = require('../../server/doorbell-trigger')

const DEBOUNCE_MS = 150
const LIVE_ADAPTER = path.join(__dirname, '../../server/deploy/live-snapshot/doorbell-adapter.js')

function client (t, network, blindPeer) {
  const keyPair = crypto.keyPair()
  const store = new Corestore(temporary(t))
  const peering = new BlindPeering(network.dht(keyPair), store, { keys: [blindPeer.swarm.keyPair.publicKey], pick: 1 })
  peering.keyPair = keyPair
  t.after(async () => { await peering.close(); await store.close() })
  return { store, peering }
}

async function mirrored (blindPeer, core) {
  await until(async () => {
    await blindPeer.flush()
    const record = await blindPeer.db.getCoreRecord(core.key)
    return record && record.length === core.length
  })
}

async function relay (t) {
  const network = new Network()
  t.after(() => network.destroy())
  const blindPeer = await startBlindPeer(t, network, createBlindPeer)
  return { network, blindPeer }
}

test('disabled unless enabled is exactly true', async t => {
  const { blindPeer } = await relay(t)
  const before = blindPeer.listenerCount('core-activity')
  for (const opts of [{}, { enabled: 'true', ring: () => {} }, { enabled: 1, ring: () => {} }]) {
    const handle = attachDoorbellTrigger(blindPeer, opts)
    assert.equal(handle.enabled, false)
    await handle.close()
  }
  assert.equal(blindPeer.listenerCount('core-activity'), before)
  assert.throws(() => attachDoorbellTrigger(blindPeer, { enabled: true }), /ring/)
})

test('7. a direct chat rings its recipient on new blocks only; a group core never rings', async t => {
  const { network, blindPeer } = await relay(t)
  const rings = []
  const listeners = blindPeer.listenerCount('core-activity')
  const trigger = attachDoorbellTrigger(blindPeer, { enabled: true, debounceMs: DEBOUNCE_MS, ring: r => rings.push(r) })
  t.after(() => trigger.close())
  const m = crypto.keyPair()
  const mHex = b4a.toString(m.publicKey, 'hex')

  const alice = client(t, network, blindPeer)
  const toM = alice.store.get({ name: 'dm-to-m' })
  const group = alice.store.get({ name: 'group' })
  await toM.append(b4a.from('one'))
  await group.append(b4a.from('g1'))
  await alice.peering.addCore(toM, { referrer: m.publicKey, priority: 1, announce: false })
  await alice.peering.addCore(group, { priority: 1, announce: false })
  await mirrored(blindPeer, toM)
  await mirrored(blindPeer, group)
  await until(() => rings.length === 1)
  assert.deepEqual(rings, [mHex], 'the first message rings M once')

  // Three quick messages: one ring at once, one trailing ring for the rest.
  await sleep(DEBOUNCE_MS * 2)
  for (const text of ['two', 'three', 'four']) {
    await toM.append(b4a.from(text))
    await mirrored(blindPeer, toM)
  }
  await group.append(b4a.from('g2'))
  await mirrored(blindPeer, group)
  await sleep(DEBOUNCE_MS * 3)
  assert.ok(rings.length >= 2 && rings.length <= 3, 'bursts collapse: got ' + rings.length)
  assert.ok(rings.every(r => r === mHex), 'only M is rung; the group core has no referrer')
  const settled = rings.length

  // M fetching from the relay is an upload on the relay side: no new ring.
  const phone = client(t, network, blindPeer)
  const copy = phone.store.get({ key: toM.key })
  await phone.peering.addCore(copy, { priority: 1, announce: false })
  await until(async () => { await copy.update({ wait: true }); return copy.length === 4 })
  await copy.get(3)
  await sleep(DEBOUNCE_MS * 3)
  assert.equal(rings.length, settled, 'reading does not ring')

  await trigger.close()
  await toM.append(b4a.from('five'))
  await mirrored(blindPeer, toM)
  await sleep(DEBOUNCE_MS * 2)
  assert.equal(rings.length, settled, 'nothing after close')
  assert.equal(blindPeer.listenerCount('core-activity'), listeners, 'close removes only its own listener')
})

test('a failing ring is logged and does not break the relay', async t => {
  const { network, blindPeer } = await relay(t)
  const lines = []
  const trigger = attachDoorbellTrigger(blindPeer, {
    enabled: true,
    debounceMs: DEBOUNCE_MS,
    ring: async () => { throw new Error('ntfy down') },
    log: line => lines.push(line)
  })
  t.after(() => trigger.close())
  const alice = client(t, network, blindPeer)
  const toM = alice.store.get({ name: 'dm' })
  await toM.append(b4a.from('one'))
  await alice.peering.addCore(toM, { referrer: crypto.keyPair().publicKey, priority: 1, announce: false })
  await mirrored(blindPeer, toM)
  await until(() => lines.length === 1)
  assert.equal(lines[0], 'doorbell ring failed')
  await toM.append(b4a.from('two'))
  await mirrored(blindPeer, toM)
})

// After O1: doorbell-adapter.js exports createRing(blindPeer) -> { ring, rung },
// wiring the live doorbell's own send path to a capture transport.
test('7 (live). the trigger drives the live doorbell\'s own send path', {
  skip: !fs.existsSync(LIVE_ADAPTER) && 'pending O1: no server/deploy/live-snapshot/doorbell-adapter.js yet'
}, async t => {
  const { network, blindPeer } = await relay(t)
  const { createRing } = require(LIVE_ADAPTER)
  const live = await createRing(blindPeer)
  const trigger = attachDoorbellTrigger(blindPeer, { enabled: true, debounceMs: DEBOUNCE_MS, ring: live.ring })
  t.after(() => trigger.close())
  const m = crypto.keyPair()
  const alice = client(t, network, blindPeer)
  const toM = alice.store.get({ name: 'dm' })
  await toM.append(b4a.from('one'))
  await alice.peering.addCore(toM, { referrer: m.publicKey, priority: 1, announce: false })
  await mirrored(blindPeer, toM)
  await until(() => live.rung().includes(b4a.toString(m.publicKey, 'hex')))
})
