'use strict'

/**
 * The identity `hello` (plan b2 point 1).
 *
 * v3 connections run under throwaway per-session Noise keys, so the Noise
 * handshake says nothing about who is on the other end. The hello is what
 * does, and it is the handshake of the `zapp-chat/v3` Protomux channel.
 *
 * Wire format (138 bytes):
 *   nonce(24) ‖ secretbox_{helloKey}( version(1)=3 ‖ flags(1)=0 ‖ identity(32) ‖ sig(64) )
 *   helloKey = KH(topicKey, "zapp-hello:v3" ‖ handshakeHash)
 *   sig      = Ed25519_identity("zapp-hello:v3" ‖ ctx ‖ handshakeHash ‖ role)
 *   role     = 0x01 if the signer initiated the Noise connection, else 0x00
 *
 * Why each piece:
 * - Sealed under the day's topic key: anyone can look a topic up on the DHT
 *   and connect, but only someone holding the conversation secret can read a
 *   hello. A stranger learns no identity, and is dropped.
 * - Signed over the handshake hash: a hello is bound to this one Noise
 *   session, so it can't be replayed on, or relayed to, another connection.
 * - The role byte stops reflection: echoing a peer's own hello back to it
 *   fails, because the role would be the receiver's own.
 * - Signed over ctx: a hello can't be moved to another conversation.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { helloKey, toKey } = require('./kdf')

const VERSION = 3
const PREFIX = b4a.from('zapp-hello:v3')
const PLAIN_BYTES = 1 + 1 + 32 + 64
const SEALED_BYTES = sodium.crypto_secretbox_NONCEBYTES + PLAIN_BYTES + sodium.crypto_secretbox_MACBYTES

function signedBytes (ctx, handshakeHash, isInitiator) {
  return b4a.concat([PREFIX, ctx, handshakeHash, b4a.from([isInitiator ? 1 : 0])])
}

/**
 * Build our sealed hello for one connection.
 * @param {Object} o
 * @param {{publicKey: Buffer, secretKey: Buffer}} o.identity long-term identity
 * @param {Buffer} o.topicKey this topic-day's key
 * @param {Buffer} o.ctx the conversation context
 * @param {Buffer} o.handshakeHash the Noise handshake hash of this connection
 * @param {boolean} o.isInitiator whether we initiated the Noise connection
 * @param {Buffer} [o.nonce] for vectors only
 */
function sealHello ({ identity, topicKey, ctx, handshakeHash, isInitiator, nonce }) {
  toKey(ctx, 'ctx')
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, signedBytes(ctx, handshakeHash, isInitiator), identity.secretKey)

  const plain = b4a.concat([b4a.from([VERSION, 0]), identity.publicKey, sig])
  const n = nonce || b4a.alloc(sodium.crypto_secretbox_NONCEBYTES)
  if (!nonce) sodium.randombytes_buf(n)
  const key = helloKey(topicKey, handshakeHash)
  const box = b4a.alloc(plain.byteLength + sodium.crypto_secretbox_MACBYTES)
  sodium.crypto_secretbox_easy(box, plain, n, key)
  key.fill(0)
  return b4a.concat([n, box])
}

/**
 * Open and verify a peer's hello. Returns the peer's identity public key.
 * Throws on anything wrong; the caller drops the connection.
 * @param {Buffer} sealed
 * @param {Object} o same fields as sealHello, `isInitiator` being OUR role
 */
function openHello (sealed, { topicKey, ctx, handshakeHash, isInitiator, self }) {
  if (!b4a.isBuffer(sealed) || sealed.byteLength !== SEALED_BYTES) throw new Error('hello: bad length')
  const n = sealed.subarray(0, sodium.crypto_secretbox_NONCEBYTES)
  const box = sealed.subarray(sodium.crypto_secretbox_NONCEBYTES)
  const plain = b4a.alloc(PLAIN_BYTES)
  const key = helloKey(topicKey, handshakeHash)
  const ok = sodium.crypto_secretbox_open_easy(plain, box, n, key)
  key.fill(0)
  if (!ok) throw new Error('hello: not sealed for this topic and connection')
  if (plain[0] !== VERSION) throw new Error('hello: unsupported version ' + plain[0])

  const identity = plain.subarray(2, 34)
  const sig = plain.subarray(34, 98)
  // The peer's role is the opposite of ours.
  if (!sodium.crypto_sign_verify_detached(sig, signedBytes(ctx, handshakeHash, !isInitiator), identity)) {
    throw new Error('hello: bad signature')
  }
  if (self && b4a.equals(identity, self)) throw new Error('hello: own identity')
  return b4a.from(identity)
}

module.exports = { VERSION, SEALED_BYTES, sealHello, openHello }
