'use strict'

/**
 * Deleting conversations on the browser seams (v3/deletion.js through
 * createWebMessenger): sealed IndexedDB (fake-indexeddb), the mailbox
 * through the HTTP seam, no relay (nothing goes online). After a DM and a
 * group are deleted and the browser restarts, neither database holds
 * anything of them, decrypted with the key: no state, cursor, delivery
 * record, core key, discovery key or block. Only the tombstones remain, and
 * they name the conversation in their (hashed) IndexedDB key only.
 */

// Test-side Node modules load before the browser resolver is installed.
const test = require('node:test')
const assert = require('node:assert/strict')
const { IDBFactory } = require('fake-indexeddb')
require('./helpers/browser-env')

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { FakeMailboxServer } = require('./helpers/v3-mailbox-server')
const { decryptedValues, contains } = require('./helpers/idb-test-utils')
const { createWebMessenger } = require('../browser')

const FAST = {
  delivery: { checkMs: 1500, resumeDelayMs: 800, tickMs: 200, linkLingerMs: 500 },
  catchUp: { appearMs: 1500, settleMs: 8000, gapMinMs: 50, gapMaxMs: 300 },
  rekey: { graceMs: 300, resendMinMs: 1000, resendMaxMs: 4000, retryMs: 500 }
}

/** W7's transport.request, mailbox only. */
function mailboxRequest (server) {
  return async ({ path, body }) => {
    const out = await server.post(path.slice(1), JSON.parse(body))
    return { status: 200, headers: [], body: new Uint8Array(b4a.from(JSON.stringify(out || {}))) }
  }
}

function setup (t) {
  const server = new FakeMailboxServer()
  const webs = []
  t.after(async () => { for (const w of webs) await w.close().catch(() => {}) })
  function browser ({ identity = hcrypto.keyPair(), indexedDB = new IDBFactory(), key = hcrypto.randomBytes(32) } = {}) {
    const web = createWebMessenger({
      identity,
      storage: { key, indexedDB, locks: null },
      relay: { links: () => { throw new Error('nothing goes online in this test') } },
      http: { request: mailboxRequest(server) },
      mailbox: { powBits: 1 },
      isContact: () => true, // they know each other: nothing waits as a request
      options: FAST
    })
    webs.push(web)
    return { web, identity, indexedDB, key, hex: b4a.toString(identity.publicKey, 'hex') }
  }
  return { server, browser }
}

/** Everything both sealed databases of a browser hold, decrypted with its key. */
async function plaintexts (b) {
  const kv = await decryptedValues(b.indexedDB, 'zapp-chat.kv', b.key)
  const cores = await decryptedValues(b.indexedDB, 'zapp-chat', b.key)
  return b4a.concat([...kv, ...cores])
}

test('browser: a deleted DM and group leave nothing in IndexedDB, across a restart; a re-invite waits', { timeout: 90000 }, async (t) => {
  const { browser } = setup(t)
  const a = browser()
  const b = browser()
  const c = browser()
  const am = await a.web.open()
  const bm = await b.web.open()
  const cm = await c.web.open()

  const dm = await am.startDirect(b.hex)
  await bm.drainMailbox()
  await am.drainMailbox()
  const group = await am.createGroup({ name: 'g', members: [b.hex, c.hex] })
  await bm.drainMailbox()
  await cm.drainMailbox()
  await am.drainMailbox()
  await am.send(dm, { text: 'dm message' })
  await am.send(group, { text: 'group message' })
  await bm.send(dm, { text: 'from b' })

  const keys = [...am.conversation(dm).allCores(), ...am.conversation(group).allCores()].map(x => x.key)
  assert.equal(keys.length, 5) // the DM's two, the group's three
  const needles = [dm, group, ...keys]
  const binary = keys.flatMap(k => [b4a.from(k, 'hex'), hcrypto.discoveryKey(b4a.from(k, 'hex'))])
  const before = await plaintexts(a)
  assert.ok(needles.every(n => contains(before, n)), 'control: the ids and core keys are found while the conversations exist')
  assert.ok(binary.some(n => contains(before, n)), 'control: core and discovery keys are found as bytes')

  await a.web.deleteConversation(dm)
  await a.web.deleteConversation(group)
  assert.equal(am.conversation(dm), null)
  assert.equal(am.conversation(group), null)
  for (const k of keys) assert.equal(await am.sync.store.storage.resumeCore(hcrypto.discoveryKey(b4a.from(k, 'hex'))), null)

  // The browser closes and opens again on the same IndexedDB and key.
  await a.web.close()
  const a2 = browser({ identity: a.identity, indexedDB: a.indexedDB, key: a.key })
  const am2 = await a2.web.open()
  assert.equal(am2.states.size, 0)
  for (const k of keys) assert.equal(await am2.sync.store.storage.resumeCore(hcrypto.discoveryKey(b4a.from(k, 'hex'))), null)
  await a2.web.close()

  const after = await plaintexts(a)
  for (const n of needles) assert.ok(!contains(after, n), 'IndexedDB still holds ' + n)
  for (const n of binary) assert.ok(!contains(after, n), 'IndexedDB still holds a core or discovery key')
  assert.ok(!contains(after, 'dm message') && !contains(after, 'group message') && !contains(after, 'from b'))

  // The contact starts the DM again: held as pending, across a restart, until accepted.
  const a3 = browser({ identity: a.identity, indexedDB: a.indexedDB, key: a.key })
  const am3 = await a3.web.open()
  await bm.startDirect(a.hex)
  await am3.drainMailbox()
  assert.equal(am3.conversation(dm), null)
  assert.deepEqual((await am3.pendingInvites()).map(p => [p.conversationId, p.kind, p.from]), [[dm, 'dm', b.hex]])
  await a3.web.close()
  const a4 = browser({ identity: a.identity, indexedDB: a.indexedDB, key: a.key })
  const am4 = await a4.web.open()
  assert.equal(am4.conversation(dm), null)
  await am4.acceptPending(dm)
  assert.equal(am4.conversation(dm).members.get(b.hex).current.key, bm.conversation(dm).members.get(b.hex).current.key)
  assert.ok(bm.conversation(group) && cm.conversation(group), 'the others keep the group')
})
