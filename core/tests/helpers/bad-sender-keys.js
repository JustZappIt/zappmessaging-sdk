'use strict'

/**
 * Sender keys that sign, but that no identity can have (SR, client review).
 *
 * - mixed order: aB + T with T of order 8. libsodium's verify takes it (it
 *   only refuses small-order keys), and a signature verifies whenever the
 *   challenge h is a multiple of 8, so the signer retries until it is.
 *   crypto_sign_ed25519_pk_to_curve25519 refuses it.
 * - small order: the identity point. sodium-javascript's verify (the browser
 *   build) takes R = identity, S = 0 under it for any message; libsodium
 *   refuses it.
 *
 * Both are built with @noble/curves and the SHA-512 of whatever sodium the
 * caller passes, so the helper works under the browser resolver too.
 */

const b4a = require('b4a')
const { ed25519 } = require('@noble/curves/ed25519.js')

const L = ed25519.Point.Fn.ORDER
const ORDER8 = ed25519.Point.fromBytes(b4a.from('c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', 'hex'))
const SMALL_ORDER_KEY = b4a.from('01' + '00'.repeat(31), 'hex')

function le (bytes) {
  let n = 0n
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i])
  return n
}

function toLE (n) {
  const out = b4a.alloc(32)
  for (let i = 0; i < 32; i++) {
    out[i] = Number(n & 255n)
    n >>= 8n
  }
  return out
}

function randomScalar (sodium) {
  const bytes = b4a.alloc(64)
  sodium.randombytes_buf(bytes)
  return (le(bytes) % (L - 1n)) + 1n
}

/** A mixed-order key pair: { publicKey, sign(message) → 64-byte signature }. */
function mixedOrderSigner (sodium) {
  const a = randomScalar(sodium)
  const publicKey = b4a.from(ed25519.Point.BASE.multiply(a).add(ORDER8).toBytes())
  function sign (message) {
    const digest = b4a.alloc(64)
    for (;;) {
      const r = randomScalar(sodium)
      const R = b4a.from(ed25519.Point.BASE.multiply(r).toBytes())
      sodium.crypto_hash_sha512(digest, b4a.concat([R, publicKey, message]))
      const h = le(digest) % L
      if (h % 8n !== 0n) continue // [h]T must vanish
      return b4a.concat([R, toLE((r + h * a) % L)])
    }
  }
  return { publicKey, sign }
}

/** The small-order identity point, with a signature sodium-javascript takes for any message. */
function smallOrderSigner () {
  return { publicKey: b4a.from(SMALL_ORDER_KEY), sign: () => b4a.concat([SMALL_ORDER_KEY, b4a.alloc(32)]) }
}

/**
 * A v3 mailbox box from `signer` to `recipient` (mailbox.js's format), built
 * by hand because sealEnvelope only signs with a real key pair.
 */
function sealFrom (sodium, signer, recipientPublicKey, payloadObject) {
  const payload = b4a.from(JSON.stringify(payloadObject))
  const sig = signer.sign(b4a.concat([b4a.from('zapp-mailbox:v3'), recipientPublicKey, payload]))
  const inner = b4a.concat([b4a.from([3]), signer.publicKey, sig, payload])
  const curve = b4a.alloc(32)
  sodium.crypto_sign_ed25519_pk_to_curve25519(curve, recipientPublicKey)
  const box = b4a.alloc(inner.byteLength + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(box, inner, curve)
  return box
}

/** A DM invite as validateInvite accepts it (the binding only has to be well formed). */
function dmInvite (sodium, ts = Date.now()) {
  const hex = (n) => {
    const b = b4a.alloc(n)
    sodium.randombytes_buf(b)
    return b4a.toString(b, 'hex')
  }
  return { v: 3, t: 'dm-invite', ts, name: 'x', core: { key: hex(32), sig: hex(64), signer: hex(32), proof: hex(64) } }
}

module.exports = { mixedOrderSigner, smallOrderSigner, sealFrom, dmInvite, SMALL_ORDER_KEY }
