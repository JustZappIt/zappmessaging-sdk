'use strict'

/**
 * Closing while a peer's block is still being written. Hypercore 11.28 closes
 * a core without waiting for a block it is verifying: the write lands, then
 * reads the core's closed storage from a promise nobody handles ("RocksDB
 * session is closed", an unhandled rejection after close). messenger.close()
 * and a conversation's delete must let that write finish first.
 *
 * The write is held open deterministically: the reader's core state flushes,
 * then waits on a gate before it reports the append. The peers replicate
 * over a local stream pair, so the test drops Bob's end itself first, as the
 * messenger's sessions drop their connections.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Replicator = require('hypercore/lib/replicator')
const { Messenger, MemoryKV } = require('../lib/v3')
const { until, inbox } = require('./helpers/v3-harness')
const { FakeMailboxServer } = require('./helpers/v3-mailbox-server')

function tmp (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-v3-inflight-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Rejections nobody handled while `t` runs. */
function unhandled (t) {
  const seen = []
  const on = (err) => seen.push(err)
  process.on('unhandledRejection', on)
  t.after(() => process.off('unhandledRejection', on))
  return seen
}

const macrotasks = async (n) => { for (let i = 0; i < n; i++) await new Promise(resolve => setTimeout(resolve, 10)) }

/**
 * Alice and Bob in a DM over a local stream pair; Bob has Alice's first
 * message. Then Bob's copy of Alice's core holds the next block open between
 * its write and its append event, until `release()`; `disconnect()` drops
 * Bob's end of the stream.
 */
async function heldWrite (t) {
  const server = new FakeMailboxServer()
  const storeA = new Corestore(tmp(t))
  const storeB = new Corestore(tmp(t))
  const alice = crypto.keyPair()
  const bob = crypto.keyPair()
  const a = new Messenger({ identity: alice, store: storeA, kv: new MemoryKV(), mailbox: server.transport() })
  const b = new Messenger({ identity: bob, store: storeB, kv: new MemoryKV(), mailbox: server.transport() })
  const s1 = storeA.replicate(true)
  const s2 = storeB.replicate(false)
  t.after(async () => {
    s1.destroy()
    s2.destroy()
    await a.close()
    await b.close()
    await storeA.close()
    await storeB.close()
  })
  await a.ready()
  await b.ready()
  const conv = await a.startDirect(b4a.toString(bob.publicKey, 'hex'))
  await b.drainMailbox()
  const bIn = inbox(b)
  s1.pipe(s2).pipe(s1)
  await a.send(conv, { n: 1 })
  await until(() => bIn.length === 1, { what: 'the first message' })

  const session = b.sync.entry(bIn[0].coreKey).core
  const core = session.core
  // Hypercore reads storage after an append only while a block request is
  // pending. CoreSync's ranges stop at the known length (#26), so one is
  // pending at close only by chance (a range block when an upgrade lands);
  // a get of the next block makes it certain.
  session.get(session.length).catch(() => {})
  let entered
  const writing = new Promise(resolve => { entered = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const held = { finished: false }
  const flush = core.state.flush
  core.state.flush = async function (...args) {
    const flushed = await flush.apply(this, args)
    entered()
    await gate
    held.finished = true
    return flushed
  }
  await a.send(conv, { n: 2 })
  await writing
  return { b, storeB, conv, held, release, disconnect: () => s2.destroy() }
}

test('close while a peer\'s block is being written: the write finishes first, nothing rejects after close', { timeout: 60000 }, async (t) => {
  const seen = unhandled(t)
  const { b, storeB, held, release, disconnect } = await heldWrite(t)

  disconnect()
  // The app's shutdown order (web-messenger.js): the messenger, then the store.
  const closing = (async () => { await b.close(); await storeB.close() })()
  // Released when the store has closed, or after 300 ms if close waits for it.
  const timer = setTimeout(release, 300)
  await closing
  assert.equal(held.finished, true, 'close waited for the write')
  release()
  clearTimeout(timer)
  await macrotasks(5)

  assert.deepEqual(seen.map(String), [])
})

test('delete while a peer\'s block is being written: the purge waits for it, nothing rejects', { timeout: 60000 }, async (t) => {
  const seen = unhandled(t)
  const { b, conv, held, release, disconnect } = await heldWrite(t)

  disconnect()
  const deleting = b.deleteConversation(conv)
  const timer = setTimeout(release, 300)
  await deleting
  assert.equal(held.finished, true, 'the purge waited for the write')
  release()
  clearTimeout(timer)
  await macrotasks(5)

  assert.deepEqual(seen.map(String), [])
  assert.equal(b.conversation(conv), null)
})

test('the store closing under a write nobody waited for: hypercore skips its late read, nothing rejects', { timeout: 60000 }, async (t) => {
  const seen = unhandled(t)
  const { storeB, release, disconnect } = await heldWrite(t)

  disconnect()
  // No settleCore: as when its bound runs out, or a path closes cores without it.
  await storeB.close()
  release()
  await macrotasks(5)

  assert.deepEqual(seen.map(String), [])
})

// settleCore and the late-read guard (core-purge.js) use hypercore 11.28
// internals. If an upgrade renames them they silently do nothing and the
// crash is back, so fail here instead: check the new release's own handling
// of a close during a write (11.39.3 skips the read once destroyed).
test('the hypercore internals settleCore and the late-read guard rely on are there', async (t) => {
  const store = new Corestore(tmp(t))
  t.after(() => store.close())
  const session = store.get({ name: 'probe' })
  await session.ready()
  const { core } = session
  for (const lock of [core.replicator._rxLock, core.state.mutex]) {
    for (const fn of ['lock', 'unlock', 'idle']) assert.equal(typeof lock[fn], 'function', fn)
  }
  assert.equal(typeof core.checkIfIdle, 'function')
  assert.equal(typeof core.replicator.destroyed, 'boolean')
  assert.equal(Replicator.prototype._resolveBlocksLocally.zappGuarded, true)
})
