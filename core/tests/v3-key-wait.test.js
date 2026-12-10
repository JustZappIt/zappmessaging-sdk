'use strict'

/**
 * "Waiting for the group key" (SR M4, plan W13), on a local testnet: a
 * member that reads the owner's removal record for its current epoch drains
 * its mailbox at once, queues its sends (never writing them under the old
 * secret, which the removed member holds), reports the wait and its
 * timeout, and sends the queue under the new secret once the re-key lands,
 * across a restart too. Deleting the chat drops the queue; the queue is bounded.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox, FAST } = require('./helpers/v3-harness')
const kdf = require('../lib/v3/kdf')
const mb = require('../lib/v3/mailbox')
const { KEY_WAIT_PREFIX, KEY_WAIT_TIMEOUT_MS, MAX_QUEUED } = require('../lib/v3/key-wait')

const OPTIONS = { ...FAST, keyWait: { drainMinMs: 200, drainMaxMs: 1000, timeoutMs: 1500 } }
const tagOf = (peer) => b4a.toString(kdf.mailboxRecipientTag(peer.identity.publicKey), 'hex')
const epochOf = (peer, conv) => peer.messenger.conversation(conv).epoch

/** The owner's mailbox transport: deposits to `blocked` tags fail while `gate.on`. */
function flakyMailbox (server, blocked) {
  const gate = { on: false }
  return {
    gate,
    transport: {
      post: async (route, body) => {
        if (gate.on && route === mb.PATHS.PUT && blocked.includes(body.to)) throw new Error('mailbox unreachable')
        return server.post(route, body)
      }
    }
  }
}

async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'kw', members: members.map(m => m.hex) })
  for (const m of members) await m.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  const all = [owner, ...members]
  await until(() => all.every(p => all.every(q => p.messenger.conversation(conv).members.get(q.hex)?.current)), { what: 'every core known' })
  return conv
}

/** A group where the owner's re-key to `a` can't be deposited until `gate.on` is cleared. */
async function setup (h) {
  const a = await h.createPeer({ options: OPTIONS })
  const m = await h.createPeer()
  const flaky = flakyMailbox(h.server, [tagOf(a)])
  const owner = await h.createPeer({ mailbox: flaky.transport })
  const conv = await formGroup(owner, [a, m])
  return { owner, a, m, conv, gate: flaky.gate }
}

/**
 * The harness, closing every messenger before any store: a block still
 * replicating into a store that already closed rejects after the test
 * ("RocksDB session is closed", the known teardown flake).
 */
async function harness (t) {
  const h = await createHarness()
  const peers = []
  const create = h.createPeer
  h.createPeer = async (opts) => {
    const peer = await create(opts)
    peers.push(peer)
    return peer
  }
  t.after(async () => {
    for (const p of peers) await p.messenger.close().catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 300)) // a block mid-verify finishes
    await h.teardown()
  })
  return h
}

const oldCoreOf = (peer, conv) => {
  const key = peer.messenger.conversation(conv).members.get(peer.hex).current.key
  return { key, length: peer.messenger.sync.entry(key).core.length }
}

test('key wait: after reading a removal, the mailbox is drained at once and the member moves to the new key by itself', { timeout: 60000 }, async (t) => {
  const h = await harness(t)
  const a = await h.createPeer({ options: OPTIONS })
  const m = await h.createPeer()
  const owner = await h.createPeer()
  const conv = await formGroup(owner, [a, m])
  const lists = []
  const post = h.server.post.bind(h.server)
  h.server.post = async (route, body) => {
    if (route === mb.PATHS.LIST) lists.push(Date.now())
    return post(route, body)
  }
  await owner.messenger.removeFromGroup(conv, m.hex)
  // a never calls drainMailbox itself here.
  await until(() => epochOf(a, conv) === 1, { what: 'a re-keyed without being told to drain' })
  assert.ok(lists.length >= 1)
  await until(() => a.messenger.keyStatus(conv) === null, { what: 'the wait ended' })
})

test('key wait: sends are queued, never written under the old secret, and go out under the new one', { timeout: 90000 }, async (t) => {
  assert.equal(KEY_WAIT_TIMEOUT_MS, 2 * 60 * 1000)
  const h = await harness(t)
  const { owner, a, m, conv, gate } = await setup(h)
  const events = []
  a.messenger.on('key-wait', (e) => events.push(e))
  const sent = []
  a.messenger.on('queued-sent', (e) => sent.push(e))
  const ownerIn = inbox(owner.messenger)
  const mIn = inbox(m.messenger)

  gate.on = true
  const removing = owner.messenger.removeFromGroup(conv, m.hex)
  await until(() => a.messenger.keyStatus(conv), { what: 'a read the removal' })
  await removing
  assert.equal(epochOf(a, conv), 0)
  const old = oldCoreOf(a, conv)

  const r = await a.messenger.send(conv, { text: 'while waiting' })
  assert.equal(r.queued, true)
  assert.equal(r.coreKey, undefined)
  assert.equal(a.messenger.sync.entry(old.key).core.length, old.length, 'nothing appended under the old epoch')
  assert.deepEqual(a.messenger.keyStatus(conv).queued, [r.id])
  assert.equal(a.messenger.keyStatus(conv).timedOut, false)

  // The timeout: the status says so; still nothing written, nothing dropped.
  await until(() => events.some(e => e.status === 'timed-out'), { what: 'timed out', timeout: 10000 })
  assert.equal(a.messenger.keyStatus(conv).timedOut, true)
  assert.deepEqual(a.messenger.keyStatus(conv).queued, [r.id])
  assert.equal(a.messenger.sync.entry(old.key).core.length, old.length)

  // The owner's resend gets through; a picks it up on its own.
  gate.on = false
  await until(() => sent.length === 1, { what: 'the queued message sent', timeout: 30000 })
  assert.equal(sent[0].id, r.id)
  assert.equal(a.messenger.conversation(conv).coreEpoch(sent[0].coreKey), 1, 'under the new secret')
  assert.equal(a.messenger.sync.entry(old.key).core.length, old.length)
  assert.equal(a.messenger.keyStatus(conv), null)
  assert.equal(await a.kv.get(KEY_WAIT_PREFIX + conv), null)
  assert.deepEqual(events.map(e => e.status), ['waiting', 'timed-out', 'ready'])

  await owner.messenger.drainMailbox()
  await until(() => ownerIn.some(x => x.id === r.id), { what: 'the owner gets it' })
  assert.ok(!mIn.some(x => x.id === r.id), 'the removed member never reads it')
  // Later sends go straight out.
  const next = await a.messenger.send(conv, { text: 'after' })
  assert.equal(a.messenger.conversation(conv).coreEpoch(next.coreKey), 1)
})

test('key wait: the queue survives a restart and is sent once the key arrives', { timeout: 90000 }, async (t) => {
  const h = await harness(t)
  const { owner, a, m, conv, gate } = await setup(h)
  gate.on = true
  const removing = owner.messenger.removeFromGroup(conv, m.hex)
  await until(() => a.messenger.keyStatus(conv), { what: 'a read the removal' })
  await removing
  const r = await a.messenger.send(conv, { text: 'before the restart' })
  assert.equal(r.queued, true)
  await a.stop()

  const a2 = await h.createPeer({ dir: a.dir, identity: a.identity, kv: a.kv, options: OPTIONS })
  assert.deepEqual(a2.messenger.keyStatus(conv).queued, [r.id])
  const sent = []
  a2.messenger.on('queued-sent', (e) => sent.push(e))
  gate.on = false
  await until(() => sent.length === 1, { what: 'sent after the restart', timeout: 30000 })
  assert.equal(a2.messenger.conversation(conv).coreEpoch(sent[0].coreKey), 1)
})

test('key wait: deleting the chat while waiting drops the queue and reports it', { timeout: 90000 }, async (t) => {
  const h = await harness(t)
  const { owner, a, m, conv, gate } = await setup(h)
  const events = []
  a.messenger.on('key-wait', (e) => events.push(e))
  gate.on = true
  const removing = owner.messenger.removeFromGroup(conv, m.hex)
  await until(() => a.messenger.keyStatus(conv), { what: 'a read the removal' })
  await removing
  const r = await a.messenger.send(conv, { text: 'never sent' })
  await a.messenger.deleteConversation(conv)
  assert.deepEqual(events.map(e => e.status), ['waiting', 'dropped'])
  assert.deepEqual(events[1].queued, [r.id])
  assert.equal(a.messenger.keyStatus(conv), null)
  assert.equal(await a.kv.get(KEY_WAIT_PREFIX + conv), null)
})

test('key wait: the queue is bounded', { timeout: 90000 }, async (t) => {
  const h = await harness(t)
  const { owner, a, m, conv, gate } = await setup(h)
  gate.on = true
  const removing = owner.messenger.removeFromGroup(conv, m.hex)
  await until(() => a.messenger.keyStatus(conv), { what: 'a read the removal' })
  await removing
  for (let i = 0; i < MAX_QUEUED; i++) assert.equal((await a.messenger.send(conv, { n: i })).queued, true)
  await assert.rejects(a.messenger.send(conv, { n: 'one too many' }), /waiting for the group key/)
  assert.equal(a.messenger.keyStatus(conv).queued.length, MAX_QUEUED)
})

test('key wait: a send made while the wait is still being saved is queued, not written under the old secret', { timeout: 90000 }, async (t) => {
  const h = await harness(t)
  const { owner, a, m, conv, gate } = await setup(h)
  // Hold the wait's first save open, as a slow IndexedDB transaction would.
  let release
  const saving = new Promise(resolve => { release = resolve })
  let started = false
  const put = a.kv.put.bind(a.kv)
  a.kv.put = async (key, value) => {
    if (key === KEY_WAIT_PREFIX + conv && !started) {
      started = true
      await saving
    }
    return put(key, value)
  }
  gate.on = true
  const removing = owner.messenger.removeFromGroup(conv, m.hex)
  await until(() => started, { what: 'a began saving the wait' })
  const old = oldCoreOf(a, conv)
  const r = await a.messenger.send(conv, { text: 'during the save' })
  assert.equal(r.queued, true)
  assert.equal(a.messenger.sync.entry(old.key).core.length, old.length, 'nothing appended under the old epoch')
  release()
  await removing
  assert.deepEqual(a.messenger.keyStatus(conv).queued, [r.id])
})

test('key wait: the queue goes out when the key arrives even if our join to the owner can\'t be deposited', { timeout: 90000 }, async (t) => {
  const h = await harness(t)
  const m = await h.createPeer()
  const owner = await h.createPeer()
  const flaky = flakyMailbox(h.server, [tagOf(owner)])
  const a = await h.createPeer({ options: OPTIONS, mailbox: flaky.transport })
  const conv = await formGroup(owner, [a, m])
  const sent = []
  a.messenger.on('queued-sent', (e) => sent.push(e))

  flaky.gate.on = true // a's group-join after the re-key fails
  owner.messenger.removeFromGroup(conv, m.hex).catch(() => {})
  await until(() => a.messenger.keyStatus(conv), { what: 'a read the removal' })
  const r = await a.messenger.send(conv, { text: 'queued' })
  if (r.queued) {
    await until(() => sent.length === 1, { what: 'the queue sent under the new key', timeout: 30000 })
    assert.equal(a.messenger.conversation(conv).coreEpoch(sent[0].coreKey), 1)
  }
  await until(() => a.messenger.keyStatus(conv) === null, { what: 'the wait ended', timeout: 30000 })
  assert.equal(a.messenger.conversation(conv).joinPending, true, 'the join is still to be sent')
})
