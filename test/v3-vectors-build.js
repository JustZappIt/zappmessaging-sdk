'use strict'

/**
 * Builds the protocol v3 vectors from fixed inputs. Shared by the generator
 * (scripts/gen-v3-vectors.js) and the test that checks the committed file.
 * Everything is deterministic except the sealed mailbox box (crypto_box_seal
 * uses a fresh ephemeral key): each box is sealed once and then only opened.
 */

const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const kdf = require('../core/lib/v3/kdf')
const topics = require('../core/lib/v3/topics')
const { sealHello } = require('../core/lib/v3/hello')
const { signClaim, claimBytes, neighbourBitmap } = require('../core/lib/v3/claims')
const records = require('../core/lib/v3/records')
const mailbox = require('../core/lib/v3/mailbox')
const wire = require('../core/lib/v3/wire')
const { ConversationState } = require('../core/lib/v3/conversation-state')
const { ackToken, tokenHash } = require('../core/lib/v3/ack-tokens')
const hold = require('../core/lib/v3/hold')
const { validateInvite } = require('../core/lib/v3/invites')
const linkWire = require('../core/lib/v3/link-wire')
const media = require('../core/lib/v3/media')
const { directConversationId } = kdf

const hex = (buf) => b4a.toString(buf, 'hex')
const fill = (n, byte) => b4a.alloc(n, byte)

const INPUTS = Object.freeze({
  aliceSeed: hex(fill(32, 0x01)),
  bobSeed: hex(fill(32, 0x02)),
  groupId: hex(fill(32, 0x09)),
  now: Date.UTC(2026, 11, 9, 12, 0, 0),
  handshakeHash: hex(fill(64, 0x42)),
  helloNonce: hex(fill(24, 0x07)),
  coreKey: hex(fill(32, 0x64)),
  coreSeed: hex(fill(32, 0x65)),
  authNonce: hex(fill(16, 0x05)),
  claimLengths: [3, 0],
  mailboxPayload: { v: 3, t: 'vector', ts: 1796817600000, text: 'sealed to bob' },
  hold: { seq: 1796817600001, start: 1, budget: 1048576, ackLength: 3 },
  rekeyGroupId: hex(fill(32, 0x0b)),
  link: { secret: hex(fill(32, 0x21)), rendezvousSeed: hex(fill(32, 0x22)), nonce: hex(fill(16, 0x23)), expiresAt: 1797422400000, name: 'Vectors', joinerName: 'bob_v3', rename: 'renamed' },
  // A 3 × 2 baseline JPEG's header (SOI, SOF0, EOI): media.js reads headers only.
  media: { bytes: 'ffd8ffc00011080002000303012200021101031101ffd9', key: hex(fill(32, 0x31)), coreSeed: hex(fill(32, 0x32)), padSizes: [1, 65536, 65537, 983040, 983041, 1044480] }
})

function identities () {
  return {
    alice: crypto.keyPair(b4a.from(INPUTS.aliceSeed, 'hex')),
    bob: crypto.keyPair(b4a.from(INPUTS.bobSeed, 'hex'))
  }
}

function buildVectors ({ fresh = false, existing = null } = {}) {
  const { alice, bob } = identities()
  const aliceHex = hex(alice.publicKey)
  const bobHex = hex(bob.publicKey)
  const groupId = b4a.from(INPUTS.groupId, 'hex')
  const now = INPUTS.now

  const dmSecret = kdf.dmSecret(alice, bob.publicKey)
  const groupSecret = kdf.groupSecret(groupId)
  const dmCtx = kdf.conversationContext(dmSecret)
  const today = topics.currentTopic(dmSecret, now)
  const groupToday = topics.currentTopic(groupSecret, now)

  const hello = sealHello({
    identity: alice,
    topicKey: today.topicKey,
    ctx: dmCtx,
    handshakeHash: b4a.from(INPUTS.handshakeHash, 'hex'),
    isInitiator: true,
    nonce: b4a.from(INPUTS.helloNonce, 'hex')
  })

  // Alice's writer core: its key pair comes from coreSeed, its key is Hypercore.key(signer).
  const binding = records.signCoreBinding(alice, dmCtx, crypto.keyPair(b4a.from(INPUTS.coreSeed, 'hex')))
  const state = new ConversationState({ id: directConversationId(aliceHex, bobHex), kind: 'dm', secret: dmSecret, self: aliceHex, peer: bobHex })
  state.setCore(aliceHex, binding)
  const rosterHash = state.rosterHash()
  const lengths = state.order.map(id => id === aliceHex ? INPUTS.claimLengths[0] : INPUTS.claimLengths[1])
  const neighbours = neighbourBitmap(state.order, [bobHex])
  const claim = signClaim(alice, { ctx: dmCtx, ts: now, rosterHash, lengths, neighbours })

  // M4b: Bob's ack token for Alice's core, and Alice's hold listing it.
  const coreKeyPair = crypto.keyPair(b4a.from(INPUTS.coreSeed, 'hex'))
  const coreKey = b4a.from(binding.key, 'hex')
  const token = ackToken(bob, aliceHex, coreKey)
  const holdBody = hold.signHold(coreKeyPair, { seq: INPUTS.hold.seq, ts: now, start: INPUTS.hold.start, budget: INPUTS.hold.budget, tokens: [tokenHash(token)] })

  // M4b: the re-key invite and the join that confirms it.
  const groupCtx = kdf.conversationContext(kdf.groupSecret(b4a.from(INPUTS.rekeyGroupId, 'hex')))
  const rekeyBinding = records.signCoreBinding(alice, groupCtx, coreKeyPair)
  const rekey = validateInvite({
    v: 3,
    t: 'group-rekey',
    ts: now,
    conv: kdf.groupConversationId(groupId),
    epoch: 1,
    groupId: INPUTS.rekeyGroupId,
    name: 'vectors',
    owner: aliceHex,
    members: [{ identity: aliceHex, name: '', core: rekeyBinding }, { identity: bobHex, name: '', core: null }],
    past: [{ epoch: 0, groupId: INPUTS.groupId }]
  })
  const join = validateInvite({ v: 3, t: 'group-join', ts: now, conv: kdf.groupConversationId(groupId), epoch: 1, core: rekeyBinding })

  const auth = mailbox.createAuthRequest(bob, 'list', [], now, b4a.from(INPUTS.authNonce, 'hex'))

  // Group links: Alice's link, Bob's request on it, and Alice's approval.
  const L = INPUTS.link
  const linkSecret = b4a.from(L.secret, 'hex')
  const rendezvous = linkWire.rendezvousKeyPair(b4a.from(L.rendezvousSeed, 'hex'))
  const linkToken = linkWire.encodeLink({ secret: linkSecret, rendezvous: rendezvous.publicKey, expiresAt: L.expiresAt, name: L.name })
  const linkId = linkWire.linkIdOf(linkSecret)
  const joinRequest = linkWire.createJoinRequest({ secret: linkSecret, rendezvous: rendezvous.publicKey, joiner: bob.publicKey, nonce: b4a.from(L.nonce, 'hex'), ts: now, name: L.joinerName })
  const admit = linkWire.signAdmit(rendezvous, { linkId, joiner: bob.publicKey, nonce: L.nonce, owner: alice.publicKey, conv: kdf.groupConversationId(groupId) })

  // Media (v3): Alice's photo in the DM, its media core from media.coreSeed.
  const M = INPUTS.media
  const photo = b4a.from(M.bytes, 'hex')
  const mediaId = media.mediaIdOf(photo)
  const dmConv = directConversationId(aliceHex, bobHex)
  // v2: the core holds the bytes zero-padded to the size class; the binding signs both sizes.
  const sizes = { size: photo.byteLength, stored: media.paddedSize(photo.byteLength) }
  const descriptor = media.validateDescriptor({
    v: media.VERSION,
    id: mediaId,
    mime: 'image/jpeg',
    ...sizes,
    width: 3,
    height: 2,
    key: M.key,
    core: media.signMediaBinding(alice, dmConv, { id: mediaId, ...sizes }, crypto.keyPair(b4a.from(M.coreSeed, 'hex')))
  })
  // Its v2 hold (kind media, one unit), listing Bob's token for the media core.
  const mediaCoreKey = b4a.from(descriptor.core.key, 'hex')
  const mediaHoldInput = { seq: INPUTS.hold.seq, ts: now, start: 0, budget: hold.BUDGET_UNIT, tokens: [tokenHash(ackToken(bob, aliceHex, mediaCoreKey))] }
  const mediaHold = hold.signHold(crypto.keyPair(b4a.from(M.coreSeed, 'hex')), { ...mediaHoldInput, kind: 'media' })

  const wireSamples = {
    claims: [claim],
    cores: { current: binding, previous: [] },
    picks: true,
    historyKeys: [b4a.from(INPUTS.coreKey, 'hex')],
    pushCap: { token: fill(16, 0x0a), expiresAt: now },
    pushRevoke: { token: fill(16, 0x0a) },
    app: { type: 'ack', payload: b4a.from('{}') }
  }
  const wireHex = {}
  for (const [name, value] of Object.entries(wireSamples)) wireHex[name] = hex(wire.encode(name, value))

  // Sealed boxes use a fresh ephemeral key, so they are sealed once and kept:
  // regenerating seals only boxes the existing file doesn't have yet.
  const box = existing?.mailbox?.box || (fresh ? hex(mailbox.sealEnvelope(alice, bobHex, INPUTS.mailboxPayload)) : null)

  return {
    description: 'Zapp messaging protocol v3 vectors. Regenerate with node scripts/gen-v3-vectors.js only for a deliberate wire change.',
    inputs: INPUTS,
    identities: { alice: aliceHex, bob: bobHex },
    kdf: {
      pairSecret: hex(kdf.pairSecret(alice, bob.publicKey)),
      dmSecret: hex(dmSecret),
      dmContext: hex(dmCtx),
      dmConversationId: directConversationId(aliceHex, bobHex),
      groupSecret: hex(groupSecret),
      groupContext: hex(kdf.conversationContext(groupSecret)),
      groupConversationId: kdf.groupConversationId(groupId),
      helloKey: hex(kdf.helloKey(today.topicKey, b4a.from(INPUTS.handshakeHash, 'hex'))),
      mailboxRecipientTagBob: hex(kdf.mailboxRecipientTag(bob.publicKey))
    },
    topics: {
      dm: {
        offsetMs: topics.topicOffset(dmSecret),
        day: today.day,
        topicKey: hex(today.topicKey),
        topic: hex(today.topic),
        switchAt: today.switchAt,
        nextDayTopic: hex(topics.topicFor(dmSecret, today.day + 1))
      },
      group: {
        offsetMs: topics.topicOffset(groupSecret),
        day: groupToday.day,
        topic: hex(groupToday.topic),
        switchAt: groupToday.switchAt
      }
    },
    hello: { initiator: 'alice', sealed: hex(hello) },
    coreBinding: binding,
    roster: { order: state.order, rosterHash: hex(rosterHash) },
    claim: {
      lengths,
      neighbours: hex(neighbours),
      signedBytes: hex(claimBytes(dmCtx, now, rosterHash, lengths, neighbours)),
      sig: hex(claim.sig)
    },
    ackToken: {
      writer: 'alice',
      recipient: 'bob',
      coreKey: binding.key,
      token: hex(token),
      tokenHash: hex(tokenHash(token))
    },
    hold: {
      manifest: hex(hold.manifestFor(coreKeyPair.publicKey)),
      signedBytes: hex(hold.holdBytes({ coreKey, seq: holdBody.seq, ts: holdBody.ts, start: holdBody.start, budget: holdBody.budget, tokens: [tokenHash(token)] })),
      body: holdBody,
      ack: hold.ackBody(coreKey, INPUTS.hold.ackLength, token)
    },
    rekey: {
      groupContext: hex(groupCtx),
      invite: rekey,
      join,
      box: existing?.rekey?.box || (fresh ? hex(mailbox.sealEnvelope(alice, bobHex, rekey)) : null)
    },
    groupLink: {
      token: linkToken,
      url: linkWire.linkUrl('https://app.justzappit.xyz', linkToken),
      linkId: hex(linkId),
      rendezvous: hex(rendezvous.publicKey),
      mailboxTag: hex(kdf.mailboxRecipientTag(rendezvous.publicKey)),
      conv: kdf.groupConversationId(groupId),
      request: joinRequest,
      requestBox: existing?.groupLink?.requestBox || (fresh ? hex(mailbox.sealEnvelope(bob, hex(rendezvous.publicKey), joinRequest)) : null),
      admit,
      withdrawal: linkWire.createWithdrawal({ nonce: L.nonce, ts: now }),
      renamed: records.validateRecord({ v: 3, t: 'group_renamed', ts: now, name: L.rename })
    },
    media: {
      conv: dmConv,
      context: hex(media.mediaContext(dmConv, { id: mediaId, ...sizes })),
      descriptor,
      // The stored bytes' hash (zeros after the photo), and the classes at their edges.
      storedHash: media.mediaIdOf(media.pad(photo)),
      padding: { sizes: M.padSizes, stored: M.padSizes.map(media.paddedSize) },
      hold: {
        signedBytes: hex(hold.holdBytes({ coreKey: mediaCoreKey, ...mediaHoldInput, kind: 'media' })),
        body: mediaHold
      }
    },
    mailbox: {
      authRequest: auth,
      box,
      payload: INPUTS.mailboxPayload,
      sender: aliceHex
    },
    wire: wireHex
  }
}

module.exports = { buildVectors, identities, INPUTS }
