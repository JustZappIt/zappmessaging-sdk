'use strict'

/**
 * Core rotation followed from the records alone: a reader that only ever
 * knew a writer's first core follows `next-core` to the next one, as a member
 * catching up from any holder (another member, later the blind peer) would
 * while the writer is offline. No network: two Corestores replicate over a
 * local stream pair, and nothing but the cores' blocks passes between them.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const { Messenger, MemoryKV, records } = require('../lib/v3')
const { ConversationState } = require('../lib/v3/conversation-state')
const { until, inbox } = require('./helpers/v3-harness')
const { FakeMailboxServer } = require('./helpers/v3-mailbox-server')

function tmp (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-v3-chain-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a reader that knows only the first core follows next-core records to the current one', async (t) => {
  const server = new FakeMailboxServer()
  const storeA = new Corestore(tmp(t))
  const storeB = new Corestore(tmp(t))
  const alice = crypto.keyPair()
  const bob = crypto.keyPair()
  const a = new Messenger({ identity: alice, store: storeA, kv: new MemoryKV(), mailbox: server.transport() })
  const b = new Messenger({ identity: bob, store: storeB, kv: new MemoryKV(), mailbox: server.transport() })
  t.after(async () => {
    await a.close()
    await b.close()
    await storeA.close()
    await storeB.close()
  })
  await a.ready()
  await b.ready()

  const conv = await a.startDirect(b4a.toString(bob.publicKey, 'hex'))
  await b.drainMailbox() // b learns a's first core from the sealed invite
  const firstCore = b.conversation(conv).members.get(b4a.toString(alice.publicKey, 'hex')).current.key

  await a.send(conv, { n: 1 })
  await a.rotateCore(conv)
  await a.send(conv, { n: 2 })
  await a.rotateCore(conv)
  await a.send(conv, { n: 3 })

  const bIn = inbox(b)
  const s1 = storeA.replicate(true)
  const s2 = storeB.replicate(false)
  s1.pipe(s2).pipe(s1)
  t.after(() => { s1.destroy(); s2.destroy() })

  await until(() => bIn.length === 3, { what: 'all three messages across two rotations' })
  assert.deepEqual(bIn.map(m => m.body.n), [1, 2, 3])
  const member = b.conversation(conv).members.get(b4a.toString(alice.publicKey, 'hex'))
  assert.equal(member.current.key, bIn[2].coreKey)
  assert.deepEqual(member.previous.map(p => p.key), [bIn[1].coreKey, firstCore])
  assert.equal(bIn[0].coreKey, firstCore)
})

test('SR M1: a core that leaves current and previous is closed, not left replicating', async (t) => {
  const server = new FakeMailboxServer()
  const storeA = new Corestore(tmp(t))
  const storeB = new Corestore(tmp(t))
  const alice = crypto.keyPair()
  const bob = crypto.keyPair()
  const a = new Messenger({ identity: alice, store: storeA, mailbox: server.transport() })
  const b = new Messenger({ identity: bob, store: storeB, mailbox: server.transport() })
  t.after(async () => {
    await a.close()
    await b.close()
    await storeA.close()
    await storeB.close()
  })
  await a.ready()
  await b.ready()
  const conv = await a.startDirect(b4a.toString(bob.publicKey, 'hex'))
  await b.drainMailbox()
  const aliceHex = b4a.toString(alice.publicKey, 'hex')
  const firstCore = b.conversation(conv).members.get(aliceHex).current.key

  // Six rotations: the first core falls past the four previous ones.
  for (let n = 1; n <= 6; n++) {
    await a.send(conv, { n })
    await a.rotateCore(conv)
  }
  await a.send(conv, { n: 7 })

  const bIn = inbox(b)
  const s1 = storeA.replicate(true)
  const s2 = storeB.replicate(false)
  s1.pipe(s2).pipe(s1)
  t.after(() => { s1.destroy(); s2.destroy() })
  await until(() => bIn.length === 7, { what: 'all seven messages across six rotations' })

  const state = b.conversation(conv)
  assert.ok(state.dropped.includes(firstCore))
  assert.equal(b.sync.entry(firstCore), null, 'the dropped core is closed')
  const open = [...b.sync.cores.values()].filter(e => e.writer === aliceHex)
  assert.deepEqual(open.map(e => e.key).sort(), state.allCores().filter(c => c.identity === aliceHex).map(c => c.key).sort())
})

test('a next-core record pointing at a core the writer did not sign is ignored', async (t) => {
  const server = new FakeMailboxServer()
  const storeA = new Corestore(tmp(t))
  const storeB = new Corestore(tmp(t))
  const alice = crypto.keyPair()
  const bob = crypto.keyPair()
  const mallory = crypto.keyPair()
  const a = new Messenger({ identity: alice, store: storeA, mailbox: server.transport() })
  const b = new Messenger({ identity: bob, store: storeB, mailbox: server.transport() })
  t.after(async () => {
    await a.close()
    await b.close()
    await storeA.close()
    await storeB.close()
  })
  await a.ready()
  await b.ready()
  const conv = await a.startDirect(b4a.toString(bob.publicKey, 'hex'))
  await b.drainMailbox()

  // Alice's core carries a next-core binding signed by someone else.
  const state = a.conversation(conv)
  const forged = records.signCoreBinding(mallory, state.ctx, crypto.keyPair(b4a.alloc(32, 5)))
  await a.sync.append(state, { v: 3, t: 'next-core', ts: Date.now(), core: forged })
  await a.send(conv, { n: 1 })

  const bIn = inbox(b)
  const s1 = storeA.replicate(true)
  const s2 = storeB.replicate(false)
  s1.pipe(s2).pipe(s1)
  t.after(() => { s1.destroy(); s2.destroy() })
  await until(() => bIn.length === 1, { what: 'the message after the forged record' })
  const member = b.conversation(conv).members.get(b4a.toString(alice.publicKey, 'hex'))
  assert.equal(member.current.key, bIn[0].coreKey)
  assert.equal(member.previous.length, 0)
})

async function linkedPair (t, opts = {}) {
  const server = new FakeMailboxServer()
  const storeA = new Corestore(tmp(t))
  const storeB = new Corestore(tmp(t))
  const alice = crypto.keyPair()
  const bob = crypto.keyPair()
  const a = new Messenger({ identity: alice, store: storeA, mailbox: server.transport() })
  const b = new Messenger({ identity: bob, store: storeB, mailbox: server.transport(), options: opts.b })
  t.after(async () => {
    await a.close()
    await b.close()
    await storeA.close()
    await storeB.close()
  })
  await a.ready()
  await b.ready()
  const conv = await a.startDirect(b4a.toString(bob.publicKey, 'hex'))
  await b.drainMailbox()
  const link = () => {
    const s1 = storeA.replicate(true)
    const s2 = storeB.replicate(false)
    s1.pipe(s2).pipe(s1)
    t.after(() => { s1.destroy(); s2.destroy() })
  }
  return { a, b, conv, link, aliceHex: b4a.toString(alice.publicKey, 'hex') }
}

test('SR M2: a block bigger than any record is skipped unread', async (t) => {
  const { a, b, conv, link } = await linkedPair(t)
  // Written past encodeRecord's cap, as a hostile client could.
  const state = a.conversation(conv)
  await a.sync.writer(state).core.append({ v: 3, t: 'msg', id: 'big', ts: Date.now(), body: { x: 'x'.repeat(records.MAX_RECORD_BYTES) } })
  await a.send(conv, { n: 1 })
  const bIn = inbox(b)
  link()
  await until(() => bIn.length >= 1, { what: 'the message after the oversized block' })
  assert.deepEqual(bIn.map(m => m.body), [{ n: 1 }])
  assert.equal(bIn[0].seq, 1)
})

test('SR M2: a member over its byte budget stops downloading, and the app is told', async (t) => {
  const budget = 64 * 1024
  const { a, b, conv, link, aliceHex } = await linkedPair(t, { b: { memberByteBudget: budget } })
  for (let n = 0; n < 40; n++) await a.send(conv, { n, pad: 'p'.repeat(4096) })
  const over = []
  b.on('over-budget', (e) => over.push(e))
  const bIn = inbox(b)
  link()
  await until(() => over.length === 1, { what: 'the over-budget event' })
  assert.equal(over[0].conversationId, conv)
  assert.equal(over[0].member, aliceHex)
  assert.equal(over[0].budget, budget)
  assert.ok(over[0].bytes > budget)
  const key = b.conversation(conv).members.get(aliceHex).current.key
  const core = b.sync.entry(key).core
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(core.length, 40)
  // Its blocks are never requested past the budget.
  assert.ok(core.contiguousLength * 4096 <= budget, 'downloaded ' + core.contiguousLength + ' blocks')
  assert.ok(bIn.length < 40)
  assert.equal(over.length, 1)
})

test('SR M2: closed cores still count against their member\'s budget, across a restart', async (t) => {
  const { a, b, conv, link, aliceHex } = await linkedPair(t)
  for (let n = 1; n <= 6; n++) {
    await a.send(conv, { n, pad: 'p'.repeat(1000) })
    await a.rotateCore(conv)
  }
  const bIn = inbox(b)
  link()
  await until(() => bIn.length === 6, { what: 'six messages across six rotations' })
  const state = b.conversation(conv)
  // Every core alice ever wrote here, the two closed ones included.
  const written = [...a.sync.cores.values()].filter(e => e.writable).reduce((sum, e) => sum + e.core.byteLength, 0)
  assert.ok(written > 6000)
  await until(() => b.sync.bytesOf(state, aliceHex) === written && state.dropped.length === 2, { what: 'every byte counted' })
  const back = ConversationState.fromJSON(JSON.parse(JSON.stringify(state.toJSON())))
  assert.equal(back.members.get(aliceHex).spent, state.members.get(aliceHex).spent)
  assert.ok(back.members.get(aliceHex).spent > 0)
})

test('SR M2: each block is requested by one bounded range, even while a backlog downloads', async (t) => {
  const { a, b, conv, link, aliceHex } = await linkedPair(t)
  for (let n = 0; n < 1500; n++) await a.send(conv, { n })
  const entry = b.sync.entry(b.conversation(conv).members.get(aliceHex).current.key)
  const requested = []
  const download = entry.core.download.bind(entry.core)
  entry.core.download = (range) => {
    requested.push([range.start, range.end])
    return download(range)
  }
  const bIn = inbox(b)
  link()
  // More appends while the backlog is still arriving.
  let n = 1500
  while (bIn.length < 1500) {
    await a.send(conv, { n: n++ })
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  await until(() => bIn.length === n, { what: 'every message' })
  requested.sort((x, y) => x[0] - y[0])
  // Back to back: no block asked for twice, none left out.
  let next = 0
  for (const [start, end] of requested) {
    assert.equal(start, next, 'ranges ' + JSON.stringify(requested.slice(0, 8)))
    next = end
  }
  assert.equal(next, n)
})
