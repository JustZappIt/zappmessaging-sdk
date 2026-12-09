'use strict'

/**
 * The committed protocol v3 vectors still match the code, byte for byte.
 * A failure here means a wire or derivation change: regenerate the vectors
 * (scripts/gen-v3-vectors.js) only if that change is deliberate, because
 * every other implementation reads the same file.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const vectors = require('../../test/v3-vectors.json')
const { buildVectors, identities } = require('../../test/v3-vectors-build')
const mailbox = require('../lib/v3/mailbox')
const { openHello } = require('../lib/v3/hello')
const { verifyClaim } = require('../lib/v3/claims')
const records = require('../lib/v3/records')
const wire = require('../lib/v3/wire')

test('every v3 vector recomputes from its inputs', () => {
  const rebuilt = buildVectors({ existing: vectors })
  assert.deepEqual(rebuilt, vectors)
})

test('the vectors open and verify, not only re-encode', () => {
  const { alice, bob } = identities()
  const ctx = b4a.from(vectors.kdf.dmContext, 'hex')

  const id = openHello(b4a.from(vectors.hello.sealed, 'hex'), {
    topicKey: b4a.from(vectors.topics.dm.topicKey, 'hex'),
    ctx,
    handshakeHash: b4a.from(vectors.inputs.handshakeHash, 'hex'),
    isInitiator: false
  })
  assert.ok(b4a.equals(id, alice.publicKey))

  assert.ok(records.verifyCoreBinding(vectors.coreBinding, vectors.identities.alice, ctx))

  const claims = wire.decode('claims', b4a.from(vectors.wire.claims, 'hex'))
  assert.equal(claims.length, 1)
  assert.ok(verifyClaim(claims[0], ctx))
  assert.equal(b4a.toString(claims[0].sig, 'hex'), vectors.claim.sig)

  const opened = mailbox.openEnvelope(bob, b4a.from(vectors.mailbox.box, 'hex'))
  assert.equal(opened.sender, vectors.mailbox.sender)
  assert.deepEqual(opened.payload, vectors.mailbox.payload)
  assert.ok(mailbox.verifyAuthRequest(vectors.mailbox.authRequest))
})
