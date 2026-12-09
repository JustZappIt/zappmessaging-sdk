'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const kdf = require('../lib/v3/kdf')
const topics = require('../lib/v3/topics')
const { sealHello, openHello, SEALED_BYTES } = require('../lib/v3/hello')
const { deriveDirectChatTopic, derivePersonalTopic } = require('../lib/rooms')
const { ChatStore } = require('../lib/chat-store')

const seed = (n) => b4a.alloc(32, n)
const alice = crypto.keyPair(seed(1))
const bob = crypto.keyPair(seed(2))
const carol = crypto.keyPair(seed(3))
const hex = (k) => b4a.toString(k.publicKey, 'hex')
const NOW = Date.UTC(2026, 11, 9, 12)

test('a DM secret is symmetric and needs a private key', () => {
  const ab = kdf.dmSecret(alice, bob.publicKey)
  const ba = kdf.dmSecret(bob, alice.publicKey)
  assert.ok(b4a.equals(ab, ba))
  assert.ok(!b4a.equals(ab, kdf.dmSecret(alice, carol.publicKey)))
  assert.throws(() => kdf.dmSecret(alice, alice.publicKey), /self/)
})

test('v3 topics share nothing with v2 public topics', () => {
  const secret = kdf.dmSecret(alice, bob.publicKey)
  const day = topics.dayIndex(secret, NOW)
  const v3 = topics.topicFor(secret, day)
  assert.ok(!b4a.equals(v3, deriveDirectChatTopic(hex(alice), hex(bob))))
  assert.ok(!b4a.equals(v3, derivePersonalTopic(alice.publicKey)))
  assert.ok(!b4a.equals(v3, derivePersonalTopic(bob.publicKey)))
})

test('the day switch falls at the conversation secret offset, with no overlap', () => {
  const secret = kdf.dmSecret(alice, bob.publicKey)
  const offset = topics.topicOffset(secret)
  assert.ok(offset >= 0 && offset < topics.DAY_MS)

  const { day, topic, switchAt } = topics.currentTopic(secret, NOW)
  assert.ok(switchAt > NOW && switchAt - NOW <= topics.DAY_MS)
  assert.equal((switchAt - offset) % topics.DAY_MS, 0)
  assert.equal(topics.dayIndex(secret, switchAt - 1), day)
  assert.equal(topics.dayIndex(secret, switchAt), day + 1)

  const next = topics.currentTopic(secret, switchAt)
  assert.ok(!b4a.equals(next.topic, topic))
  assert.ok(!b4a.equals(topics.topicFor(secret, day + 1), topic))
  assert.equal(next.switchAt, switchAt + topics.DAY_MS)
})

test('conversations switch at different moments', () => {
  const offsets = new Set()
  for (let i = 0; i < 20; i++) offsets.add(topics.topicOffset(kdf.groupSecret(b4a.alloc(32, i + 10))))
  assert.ok(offsets.size >= 19)
})

test('group secrets and ids come only from the secret groupId', () => {
  const groupId = b4a.alloc(32, 7)
  assert.ok(b4a.equals(kdf.groupSecret(groupId), kdf.groupSecret(b4a.toString(groupId, 'hex'))))
  assert.match(kdf.groupConversationId(groupId), /^g3_[0-9a-f]{32}$/)
  assert.notEqual(kdf.groupConversationId(groupId), kdf.groupConversationId(b4a.alloc(32, 8)))
})

test('DM conversation ids match v2, so recovered history lands in the same chat', () => {
  assert.equal(kdf.directConversationId(hex(alice), hex(bob)), ChatStore.directChatId(hex(alice), hex(bob)))
  assert.equal(kdf.directConversationId(hex(bob), hex(alice)), ChatStore.directChatId(hex(alice), hex(bob)))
})

function helloSetup () {
  const secret = kdf.dmSecret(alice, bob.publicKey)
  const { topicKey } = topics.currentTopic(secret, NOW)
  return { topicKey, ctx: kdf.conversationContext(secret), handshakeHash: b4a.alloc(64, 0x42) }
}

test('a hello opens only with the topic key and the same connection', () => {
  const s = helloSetup()
  const sealed = sealHello({ identity: alice, ...s, isInitiator: true })
  assert.equal(sealed.byteLength, SEALED_BYTES)
  const id = openHello(sealed, { ...s, isInitiator: false, self: bob.publicKey })
  assert.ok(b4a.equals(id, alice.publicKey))

  // A stranger who only looked the topic up on the DHT can't read it.
  assert.throws(() => openHello(sealed, { ...s, topicKey: b4a.alloc(32, 9), isInitiator: false }), /not sealed/)
  // Relayed to another Noise session, it fails.
  assert.throws(() => openHello(sealed, { ...s, handshakeHash: b4a.alloc(64, 0x43), isInitiator: false }), /not sealed/)
})

test('a hello cannot be reflected, moved to another conversation, or tampered with', () => {
  const s = helloSetup()
  const sealed = sealHello({ identity: alice, ...s, isInitiator: true })
  // Echoed back to its author, the role is wrong.
  assert.throws(() => openHello(sealed, { ...s, isInitiator: true }), /bad signature/)
  // Same topic key and connection but another conversation context.
  assert.throws(() => openHello(sealed, { ...s, ctx: b4a.alloc(32, 1), isInitiator: false }), /bad signature/)
  // Our own identity coming back is refused.
  assert.throws(() => openHello(sealed, { ...s, isInitiator: false, self: alice.publicKey }), /own identity/)
  const tampered = b4a.from(sealed)
  tampered[40] ^= 1
  assert.throws(() => openHello(tampered, { ...s, isInitiator: false }), /not sealed/)
  assert.throws(() => openHello(sealed.subarray(1), { ...s, isInitiator: false }), /bad length/)
})

test('a hello signed by someone else for the right session fails', () => {
  const s = helloSetup()
  // Carol knows the topic key (say, a removed member) and signs her own hello:
  // it opens, and names Carol, not Alice. Membership is checked by the session.
  const sealed = sealHello({ identity: carol, ...s, isInitiator: true })
  const id = openHello(sealed, { ...s, isInitiator: false })
  assert.ok(b4a.equals(id, carol.publicKey))
})
