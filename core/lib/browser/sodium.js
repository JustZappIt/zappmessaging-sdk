'use strict'

/**
 * The crypto seam for browsers: what `sodium-universal` resolves to in a
 * browser bundle (core/browser-aliases.js).
 *
 * sodium-universal's own browser build is sodium-javascript, which lacks
 * three things this stack calls:
 *
 * - crypto_scalarmult_ed25519_noclamp (and its two size constants). Every
 *   Noise handshake (noise-curve-ed, used by HyperDHT and Hyperswarm) calls
 *   it, so without it a browser can't open a single connection (W0 spike).
 *   It is filled with @noble/curves, as the spike and the relay fork's e2e
 *   tests do. noble's `multiply` is its constant-time path.
 * - randombytes_uniform. The v3 core draws neighbours, ack delays, catch-up
 *   gaps and push fan-out with it. Filled with libsodium's own algorithm
 *   (rejection sampling over 32-bit draws) on top of randombytes_buf, which
 *   in a browser is crypto.getRandomValues.
 *
 * Randomness: sodium-javascript reads crypto.getRandomValues and throws when
 * there is none, so a context without a CSPRNG fails closed. requireRandom()
 * says so up front (core/browser.js calls it).
 *
 * Bare and Node never load this file: there sodium-universal is
 * sodium-native, which has all of the above.
 */

const sodium = require('sodium-javascript')
const { ed25519 } = require('@noble/curves/ed25519.js')

const L = ed25519.Point.Fn.ORDER

function leToBigInt (bytes) {
  let n = 0n
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i])
  return n
}

function isZero (bytes) {
  let acc = 0
  for (let i = 0; i < bytes.length; i++) acc |= bytes[i]
  return acc === 0
}

/**
 * libsodium's crypto_scalarmult_ed25519_noclamp: q = n·p, with the scalar's
 * top bit cleared and no clamping. Like sodium-native, it throws where
 * libsodium returns -1: a non-canonical, small-order or off-subgroup point, a
 * zero scalar, or an identity result.
 */
function crypto_scalarmult_ed25519_noclamp (q, n, p) { // eslint-disable-line camelcase
  if (!q || q.byteLength !== 32 || !n || n.byteLength !== 32 || !p || p.byteLength !== 32) {
    throw new Error('crypto_scalarmult_ed25519_noclamp: 32-byte arguments required')
  }
  if (isZero(n)) throw new Error('crypto_scalarmult_ed25519_noclamp failed')
  const s = Uint8Array.from(n)
  s[31] &= 127
  const k = leToBigInt(s) % L
  let P
  try {
    P = ed25519.Point.fromBytes(Uint8Array.from(p))
  } catch (_) {
    throw new Error('crypto_scalarmult_ed25519_noclamp failed')
  }
  if (k === 0n || P.isSmallOrder() || !P.isTorsionFree()) throw new Error('crypto_scalarmult_ed25519_noclamp failed')
  const Q = P.multiply(k)
  if (Q.is0()) throw new Error('crypto_scalarmult_ed25519_noclamp failed')
  q.set(Q.toBytes())
}

const word = new Uint32Array(1)
const wordBytes = new Uint8Array(word.buffer)

function randombytes_random () { // eslint-disable-line camelcase
  sodium.randombytes_buf(wordBytes)
  return word[0]
}

/** libsodium's randombytes_uniform: uniform in [0, upperBound), no modulo bias. */
function randombytes_uniform (upperBound) { // eslint-disable-line camelcase
  if (!Number.isInteger(upperBound) || upperBound < 0 || upperBound > 0xffffffff) {
    throw new RangeError('randombytes_uniform: a 32-bit unsigned bound is required')
  }
  if (upperBound < 2) return 0
  const min = (0x100000000 - upperBound) % upperBound // 2^32 mod upperBound
  let r
  do r = randombytes_random(); while (r < min)
  return r % upperBound
}

/** Throws unless this context has a CSPRNG (crypto.getRandomValues). */
function requireRandom () {
  const c = globalThis.crypto
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new Error('No secure random number generator (crypto.getRandomValues) in this context')
  }
}

module.exports = {
  ...sodium,
  crypto_scalarmult_ed25519_BYTES: 32,
  crypto_scalarmult_ed25519_SCALARBYTES: 32,
  crypto_scalarmult_ed25519_noclamp,
  randombytes_random: sodium.randombytes_random || randombytes_random,
  randombytes_uniform,
  requireRandom
}
