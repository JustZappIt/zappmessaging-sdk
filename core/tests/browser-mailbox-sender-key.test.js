'use strict'

/**
 * SR (client): the same mailbox check on the browser path, where
 * sodium-universal is sodium-javascript with the fills. There a signature
 * also verifies under a small-order key (R = identity, S = 0), which
 * libsodium refuses; the DM it asked for then threw and the entry stayed in
 * the mailbox. See v3-mailbox-sender-key.test.js for the server side.
 */

// Test-side Node modules load before the browser resolver is installed.
const test = require('node:test')
const assert = require('node:assert/strict')
const env = require('./helpers/browser-env')

const b4a = require('b4a')
const path = require('path')
const sodium = require('../lib/browser/sodium') // what lib code gets for sodium-universal here
const hcrypto = require('hypercore-crypto')
const mb = require('../lib/v3/mailbox')
const { FakeMailboxServer } = require('./helpers/v3-mailbox-server')
const { mixedOrderSigner, smallOrderSigner, sealFrom, dmInvite } = require('./helpers/bad-sender-keys')

test('SR browser: a box from a small- or mixed-order sender is junk, acknowledged on drain', async () => {
  const fill = path.join(__dirname, '..', 'lib', 'browser', 'sodium.js')
  assert.ok(Object.keys(require.cache).filter(f => f === fill).length === 1 && !env.nativeFilesLoaded().length, 'the mailbox runs on the browser crypto')
  assert.deepEqual(env.forbiddenLoads(), [])
  const bob = hcrypto.keyPair()
  const payload = dmInvite(sodium)
  const small = sealFrom(sodium, smallOrderSigner(), bob.publicKey, payload)
  const mixed = sealFrom(sodium, mixedOrderSigner(sodium), bob.publicKey, payload)
  assert.throws(() => mb.openEnvelope(bob, small))
  assert.throws(() => mb.openEnvelope(bob, mixed))

  const server = new FakeMailboxServer()
  const to = b4a.toString(require('../lib/v3/kdf').mailboxRecipientTag(bob.publicKey), 'hex')
  for (const box of [small, mixed]) await server.post(mb.PATHS.PUT, { v: 3, to, box: b4a.toString(box, 'base64') })
  const alice = hcrypto.keyPair()
  await new mb.SealedMailbox({ identity: alice, post: (r, b) => server.post(r, b) }).deposit(b4a.toString(bob.publicKey, 'hex'), payload)

  const seen = []
  const box = new mb.SealedMailbox({ identity: bob, post: (r, b) => server.post(r, b) })
  // deliver() stands in for the messenger: it would throw on either junk sender.
  await box.drain(async (entry) => { seen.push(entry.sender); return true })
  assert.deepEqual(seen, [b4a.toString(alice.publicKey, 'hex')], 'only the real sender is delivered')
  assert.deepEqual(server.entries.get(to), [], 'and nothing is left in the mailbox')
})
