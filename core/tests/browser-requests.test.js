'use strict'

/**
 * The web default for first contact (SR M3, W12): through createWebMessenger
 * an invite from someone the app's `isContact` doesn't know waits as a
 * request; a contact's opens at once. Without `isContact`, everyone waits.
 */

// Test-side Node modules load before the browser resolver is installed.
const test = require('node:test')
const assert = require('node:assert/strict')
const { IDBFactory } = require('fake-indexeddb')
require('./helpers/browser-env')

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { FakeMailboxServer } = require('./helpers/v3-mailbox-server')
const { createWebMessenger } = require('../browser')

function setup (t) {
  const server = new FakeMailboxServer()
  const webs = []
  t.after(async () => { for (const w of webs) await w.close().catch(() => {}) })
  const request = async ({ path, body }) => {
    const out = await server.post(path.slice(1), JSON.parse(body))
    return { status: 200, headers: [], body: new Uint8Array(b4a.from(JSON.stringify(out || {}))) }
  }
  function browser (extra = {}) {
    const identity = hcrypto.keyPair()
    const web = createWebMessenger({
      identity,
      storage: { key: hcrypto.randomBytes(32), indexedDB: new IDBFactory(), locks: null },
      relay: { links: () => { throw new Error('nothing goes online in this test') } },
      http: { request },
      mailbox: { powBits: 1 },
      ...extra
    })
    webs.push(web)
    return { web, hex: b4a.toString(identity.publicKey, 'hex') }
  }
  return { browser }
}

test('browser: a contact\'s first message opens a chat; a stranger\'s waits as a request', { timeout: 60000 }, async (t) => {
  const { browser } = setup(t)
  const contacts = new Set()
  const a = browser({ isContact: async (hex) => contacts.has(hex) })
  const b = browser({ isContact: () => true })
  const c = browser({ isContact: () => true })
  const am = await a.web.open()
  contacts.add(b.hex)
  const fromB = await (await b.web.open()).startDirect(a.hex)
  const fromC = await (await c.web.open()).startDirect(a.hex)
  await am.drainMailbox()
  assert.ok(am.conversation(fromB), 'the contact\'s chat opened')
  assert.equal(am.conversation(fromC), null, 'the stranger\'s did not')
  assert.deepEqual((await am.pendingInvites()).map(p => [p.conversationId, p.reason, p.from]), [[fromC, 'request', c.hex]])
  await am.acceptPending(fromC)
  assert.ok(am.conversation(fromC))
})

test('browser: without isContact every new conversation is a request', { timeout: 60000 }, async (t) => {
  const { browser } = setup(t)
  const a = browser()
  const b = browser({ isContact: () => true })
  const am = await a.web.open()
  const conv = await (await b.web.open()).startDirect(a.hex)
  await am.drainMailbox()
  assert.equal(am.conversation(conv), null)
  assert.equal((await am.pendingInvites()).length, 1)
})
