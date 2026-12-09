'use strict'

/**
 * Protocol v3 key derivation.
 *
 * Every v3 secret hangs off one 32-byte conversation secret:
 * - a DM's secret comes from the X25519 ECDH of the two identities, so only
 *   the two people in it can compute it (never from public keys alone, which
 *   is what made v2's DM topics computable by anyone);
 * - a group's secret comes from its random groupId, which only ever travels
 *   inside sealed invites.
 *
 * From that secret come the rotating topics, the per-conversation day offset,
 * the stable context that claims and core bindings sign over, and the key that
 * seals the `hello`. Labels are ASCII and versioned; test/v3-vectors.json pins
 * every output.
 *
 * KH(key, msg) is keyed BLAKE2b-256 (libsodium crypto_generichash).
 *
 * Encryption keys for the cores are deliberately NOT derived here: v3 keeps
 * v2's DM and group keys (deriveDirectKey/deriveGroupKey), so recovered
 * history lands in the same conversation (plan D8).
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')

const KEY_BYTES = 32

const LABEL = Object.freeze({
  DM: 'zapp-dm:v3',
  GROUP: 'zapp-group:v3',
  GROUP_CONVERSATION: 'zapp-group-id:v3',
  CONTEXT: 'zapp-ctx:v3',
  TOPIC: 'zapp-topic:v3:',
  TOPIC_OFFSET: 'zapp-topic-offset:v3',
  HELLO_KEY: 'zapp-hello:v3',
  MAILBOX_TO: 'zapp-mailbox-to:v3'
})

/** Keyed BLAKE2b-256: KH(key, msg). `msg` may be a string or a buffer. */
function kh (key, msg) {
  if (!b4a.isBuffer(key) || key.byteLength < 16 || key.byteLength > 64) {
    throw new Error('kh: key must be 16..64 bytes')
  }
  const out = b4a.alloc(KEY_BYTES)
  sodium.crypto_generichash(out, typeof msg === 'string' ? b4a.from(msg) : msg, key)
  return out
}

/** Unkeyed BLAKE2b-256 over the concatenation of `parts`. */
function hash (parts) {
  const out = b4a.alloc(KEY_BYTES)
  sodium.crypto_generichash(out, b4a.concat(parts.map(p => typeof p === 'string' ? b4a.from(p) : p)))
  return out
}

/**
 * Big-endian unsigned integer of up to 6 bytes, written into / read from a
 * byte array. b4a gives plain Uint8Arrays in the browser, which have no
 * Buffer read/write methods.
 */
function writeUintBE (buf, value, offset, bytes) {
  for (let i = bytes - 1; i >= 0; i--) {
    buf[offset + i] = value % 256
    value = Math.floor(value / 256)
  }
  return buf
}

function readUintBE (buf, offset, bytes) {
  let value = 0
  for (let i = 0; i < bytes; i++) value = value * 256 + buf[offset + i]
  return value
}

function toKey (value, name) {
  const buf = typeof value === 'string' ? b4a.from(value.toLowerCase(), 'hex') : value
  if (!b4a.isBuffer(buf) || buf.byteLength !== KEY_BYTES) throw new Error(name + ' must be 32 bytes')
  return buf
}

function requireIdentity (keyPair) {
  if (!keyPair || !b4a.isBuffer(keyPair.publicKey) || keyPair.publicKey.byteLength !== 32 ||
      !b4a.isBuffer(keyPair.secretKey) || keyPair.secretKey.byteLength !== 64) {
    throw new Error('v3: bad identity key pair')
  }
}

/**
 * The raw pairwise secret of two identities:
 * BLAKE2b(X25519(own, peer) ‖ sortedPubA ‖ sortedPubB).
 * Symmetric, and the same construction deriveDirectKey uses, so A and B agree.
 * M4b derives its ack tokens from it. Fails closed on a degenerate ECDH.
 */
function pairSecret (keyPair, peerPublicKey) {
  requireIdentity(keyPair)
  const peer = toKey(peerPublicKey, 'peer public key')
  if (b4a.equals(peer, keyPair.publicKey)) throw new Error('v3: pair secret with self')

  const mySk = b4a.alloc(sodium.crypto_scalarmult_SCALARBYTES)
  const theirPk = b4a.alloc(sodium.crypto_scalarmult_BYTES)
  const shared = b4a.alloc(sodium.crypto_scalarmult_BYTES)
  try {
    sodium.crypto_sign_ed25519_sk_to_curve25519(mySk, keyPair.secretKey)
    sodium.crypto_sign_ed25519_pk_to_curve25519(theirPk, peer)
    sodium.crypto_scalarmult(shared, mySk, theirPk)
    if (shared.every(byte => byte === 0)) throw new Error('v3: degenerate ECDH')
    const sorted = [keyPair.publicKey, peer].sort(b4a.compare)
    return hash([shared, sorted[0], sorted[1]])
  } finally {
    mySk.fill(0)
    shared.fill(0)
  }
}

/** A DM's conversation secret. Only the two identities can compute it. */
function dmSecret (keyPair, peerPublicKey) {
  const pair = pairSecret(keyPair, peerPublicKey)
  try {
    return kh(pair, LABEL.DM)
  } finally {
    pair.fill(0)
  }
}

/** A group's conversation secret, from its secret 32-byte groupId. */
function groupSecret (groupId) {
  return kh(toKey(groupId, 'groupId'), LABEL.GROUP)
}

/**
 * A group's local conversation id. Deterministic so every member, and every
 * device of one member, files the group under the same id.
 */
function groupConversationId (groupId) {
  return 'g3_' + b4a.toString(kh(toKey(groupId, 'groupId'), LABEL.GROUP_CONVERSATION), 'hex').slice(0, 32)
}

/**
 * A DM's local conversation id: the same id as v2's ChatStore.directChatId,
 * so recovered history lands in the same conversation (plan D8). It is a
 * local name, never sent anywhere.
 */
function directConversationId (a, b) {
  const sorted = [String(a).toLowerCase(), String(b).toLowerCase()].sort()
  return 'dm_' + b4a.toString(hcrypto.data(b4a.from(sorted[0] + ':' + sorted[1], 'utf8')), 'hex').slice(0, 32)
}

/**
 * The stable, secret per-conversation context. Have-claims and core bindings
 * sign over it, so a claim or a binding can't be replayed into another
 * conversation, and it doesn't change at the daily topic switch.
 */
function conversationContext (secret) {
  return kh(toKey(secret, 'conversation secret'), LABEL.CONTEXT)
}

/** Key that seals a `hello` on one connection of one topic-day. */
function helloKey (topicKey, handshakeHash) {
  if (!b4a.isBuffer(handshakeHash) || handshakeHash.byteLength < 32) {
    throw new Error('helloKey: handshake hash required')
  }
  return kh(toKey(topicKey, 'topic key'), b4a.concat([b4a.from(LABEL.HELLO_KEY), handshakeHash]))
}

/**
 * What the mailbox files entries under. A hash, not the key itself, so the
 * server's store doesn't list identities at rest. It hides nothing from anyone
 * who already holds the public key, and the plan doesn't claim it does.
 */
function mailboxRecipientTag (recipientPublicKey) {
  return kh(toKey(recipientPublicKey, 'recipient public key'), LABEL.MAILBOX_TO)
}

module.exports = {
  KEY_BYTES,
  LABEL,
  kh,
  hash,
  writeUintBE,
  readUintBE,
  toKey,
  requireIdentity,
  pairSecret,
  dmSecret,
  groupSecret,
  groupConversationId,
  directConversationId,
  conversationContext,
  helloKey,
  mailboxRecipientTag
}
