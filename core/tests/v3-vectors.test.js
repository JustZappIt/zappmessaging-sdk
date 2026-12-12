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
const hold = require('../lib/v3/hold')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')
const { hasNeighbour } = require('../lib/v3/claims')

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

test('the M4b vectors verify: neighbours, ack token, hold, ack, re-key invite', () => {
  const { alice, bob } = identities()
  const claims = wire.decode('claims', b4a.from(vectors.wire.claims, 'hex'))
  const bobIndex = vectors.roster.order.indexOf(vectors.identities.bob)
  assert.ok(hasNeighbour(claims[0].neighbours, bobIndex))
  assert.ok(!hasNeighbour(claims[0].neighbours, 1 - bobIndex))

  // Both ends derive the same token; the hold lists only its hash.
  const coreKey = b4a.from(vectors.ackToken.coreKey, 'hex')
  const fromAlice = ackToken(alice, vectors.identities.bob, coreKey)
  assert.equal(b4a.toString(fromAlice, 'hex'), vectors.ackToken.token)
  assert.ok(b4a.equals(ackToken(bob, vectors.identities.alice, coreKey), fromAlice))
  assert.equal(b4a.toString(tokenHash(fromAlice), 'hex'), vectors.ackToken.tokenHash)

  const parsed = hold.verifyHold(vectors.hold.body, { now: vectors.inputs.now })
  assert.equal(parsed.core, vectors.ackToken.coreKey)
  assert.deepEqual(parsed.tokens, [vectors.ackToken.tokenHash])
  assert.equal(hold.verifyAck(vectors.hold.ack).tokenHash, vectors.ackToken.tokenHash)

  const opened = mailbox.openEnvelope(bob, b4a.from(vectors.rekey.box, 'hex'))
  assert.deepEqual(opened.payload, vectors.rekey.invite)
  const groupCtx = b4a.from(vectors.rekey.groupContext, 'hex')
  assert.ok(records.verifyCoreBinding(vectors.rekey.join.core, vectors.identities.alice, groupCtx))
})

test('the group link vectors parse, open and verify', () => {
  const { alice, bob } = identities()
  const v = vectors.groupLink
  const linkWire = require('../lib/v3/link-wire')
  const kdf = require('../lib/v3/kdf')
  const link = linkWire.parseLink(v.url)
  assert.equal(b4a.toString(link.rendezvous, 'hex'), v.rendezvous)
  assert.equal(link.name, vectors.inputs.link.name)
  assert.equal(link.expiresAt, vectors.inputs.link.expiresAt)
  assert.equal(b4a.toString(linkWire.linkIdOf(link.secret), 'hex'), v.linkId)
  assert.equal(b4a.toString(kdf.mailboxRecipientTag(link.rendezvous), 'hex'), v.mailboxTag)

  // Only the rendezvous key opens Bob's request; the MAC checks out against the link secret.
  const rendezvous = linkWire.rendezvousKeyPair(b4a.from(vectors.inputs.link.rendezvousSeed, 'hex'))
  const opened = mailbox.openEnvelope(rendezvous, b4a.from(v.requestBox, 'hex'))
  assert.equal(opened.sender, vectors.identities.bob)
  assert.deepEqual(opened.payload, v.request)
  assert.deepEqual(linkWire.openJoinRequest(opened.payload, { secret: link.secret, rendezvous: link.rendezvous, joiner: bob.publicKey }), { nonce: v.request.nonce, ts: v.request.ts, name: v.request.name })
  assert.throws(() => mailbox.openEnvelope(alice, b4a.from(v.requestBox, 'hex')))

  assert.equal(linkWire.verifyAdmit(v.admit, link.rendezvous, { joiner: bob.publicKey, owner: alice.publicKey, conv: v.conv }), true)
  assert.equal(linkWire.verifyAdmit(v.admit, link.rendezvous, { joiner: alice.publicKey, owner: alice.publicKey, conv: v.conv }), false)
  assert.deepEqual(linkWire.openWithdrawal(v.withdrawal), { nonce: v.request.nonce })
  assert.deepEqual(records.validateRecord(v.renamed), v.renamed)
})

test('the media vector verifies: the bytes are its mediaId, and the binding is Alice\'s, in this DM only', () => {
  const media = require('../lib/v3/media')
  const v = vectors.media
  const photo = b4a.from(vectors.inputs.media.bytes, 'hex')
  assert.equal(media.mediaIdOf(photo), v.descriptor.id)
  assert.deepEqual(media.checkImage(photo, { mime: v.descriptor.mime, width: v.descriptor.width, height: v.descriptor.height }), { mime: 'image/jpeg', width: 3, height: 2 })
  assert.deepEqual(media.verifyDescriptor(v.descriptor, vectors.identities.alice, v.conv), v.descriptor)
  assert.throws(() => media.verifyDescriptor(v.descriptor, vectors.identities.bob, v.conv), (err) => err.code === 'MEDIA_INVALID')
  assert.throws(() => media.verifyDescriptor(v.descriptor, vectors.identities.alice, vectors.kdf.groupConversationId), (err) => err.code === 'MEDIA_INVALID')
})

test('the media padding vectors: v2 descriptor, size classes, and the stored bytes strip back to the photo', () => {
  const media = require('../lib/v3/media')
  const v = vectors.media
  const photo = b4a.from(vectors.inputs.media.bytes, 'hex')
  assert.deepEqual([v.descriptor.v, v.descriptor.size, v.descriptor.stored], [2, photo.byteLength, 64 * 1024])
  assert.deepEqual(v.padding.sizes.map(media.paddedSize), v.padding.stored)
  for (const stored of v.padding.stored) assert.ok(stored % (64 * 1024) === 0 || stored === media.MAX_BYTES, 'on a step, or the cap')
  // The core's bytes: the photo, then zeros to `stored`; the mediaId is over the photo alone.
  const stored = b4a.concat([photo, b4a.alloc(v.descriptor.stored - photo.byteLength)])
  assert.equal(media.mediaIdOf(stored), v.storedHash)
  assert.notEqual(v.storedHash, v.descriptor.id)
  assert.equal(media.mediaIdOf(media.unpad(stored, v.descriptor.size)), v.descriptor.id)
  // The context signs both sizes: the vector's, and no other.
  assert.equal(b4a.toString(media.mediaContext(v.conv, v.descriptor), 'hex'), v.context)
  assert.ok(records.verifyCoreBinding(v.descriptor.core, vectors.identities.alice, b4a.from(v.context, 'hex')))
  for (const over of [{ size: v.descriptor.size + 1 }, { stored: v.descriptor.stored + 64 * 1024 }, { v: 1 }]) {
    assert.throws(() => media.verifyDescriptor({ ...v.descriptor, ...over }, vectors.identities.alice, v.conv), (err) => err.code === 'MEDIA_INVALID', JSON.stringify(over))
  }
})


test('the media hold vector: v2, kind media, one unit, listing Bob\'s token for the media core', () => {
  const { bob } = identities()
  const v = vectors.media.hold
  const parsed = hold.verifyHold(v.body, { now: vectors.inputs.now })
  assert.equal(parsed.kind, 'media')
  assert.equal(parsed.core, vectors.media.descriptor.core.key)
  assert.equal(parsed.budget, hold.BUDGET_UNIT)
  const token = ackToken(bob, vectors.identities.alice, b4a.from(parsed.core, 'hex'))
  assert.deepEqual(parsed.tokens, [b4a.toString(tokenHash(token), 'hex')])
  assert.ok(v.signedBytes.startsWith(b4a.toString(b4a.from('zapp-hold:v2'), 'hex') + '01'), 'the v2 prefix, then kind 1 (media)')
  assert.throws(() => hold.verifyHold({ ...v.body, kind: 'text' }, { now: vectors.inputs.now }), /signature/)
})
