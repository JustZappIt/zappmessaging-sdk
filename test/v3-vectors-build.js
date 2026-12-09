'use strict'

/**
 * Builds the protocol v3 vectors from fixed inputs. Shared by the generator
 * (scripts/gen-v3-vectors.js) and the test that checks the committed file.
 * Everything is deterministic except the sealed mailbox box (crypto_box_seal
 * uses a fresh ephemeral key), which is generated once and then only opened.
 */

const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const kdf = require('../core/lib/v3/kdf')
const topics = require('../core/lib/v3/topics')
const { sealHello } = require('../core/lib/v3/hello')
const { signClaim, claimBytes } = require('../core/lib/v3/claims')
const records = require('../core/lib/v3/records')
const mailbox = require('../core/lib/v3/mailbox')
const wire = require('../core/lib/v3/wire')
const { ConversationState } = require('../core/lib/v3/conversation-state')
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
  mailboxPayload: { v: 3, t: 'vector', ts: 1796817600000, text: 'sealed to bob' }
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
  const claim = signClaim(alice, { ctx: dmCtx, ts: now, rosterHash, lengths })

  const auth = mailbox.createAuthRequest(bob, 'list', [], now, b4a.from(INPUTS.authNonce, 'hex'))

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

  const box = fresh
    ? hex(mailbox.sealEnvelope(alice, bobHex, INPUTS.mailboxPayload))
    : existing.mailbox.box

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
      signedBytes: hex(claimBytes(dmCtx, now, rosterHash, lengths)),
      sig: hex(claim.sig)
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
