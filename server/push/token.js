'use strict'

/**
 * Push tokens (plan e): the opaque capability one member hands another so the
 * holder can ping the issuer's device. The issuer mints them itself, offline,
 * with the per-subscription token key this server gave it at registration, so
 * the server never sees how many tokens exist, for which conversations, or
 * when they were handed out.
 *
 *   byte  0       version (1)
 *   bytes 1..17   subscription id (16)
 *   bytes 17..25  token id (8, random per conversation member)
 *   bytes 25..29  expiresAt, seconds since the epoch, uint32 big-endian
 *   bytes 29..45  tag: the first 16 bytes of HMAC-SHA512-256(tokenKey,
 *                 "zapp-push-token:v1" ‖ bytes 0..29)
 *
 * HMAC-SHA512-256 is libsodium's crypto_auth, which the client uses
 * (core/lib/v3/push-token.js); here it is node:crypto's HMAC-SHA512, cut to
 * 32 bytes. core/tests/push-token.test.js pins both to the same vector.
 *
 * This file is the server's own copy so server/push/ deploys alone.
 */

const crypto = require('crypto')

const VERSION = 1
const LABEL = Buffer.from('zapp-push-token:v1')
const ID_BYTES = 16
const TOKEN_ID_BYTES = 8
const KEY_BYTES = 32
const TAG_BYTES = 16
const BODY_BYTES = 1 + ID_BYTES + TOKEN_ID_BYTES + 4
const TOKEN_BYTES = BODY_BYTES + TAG_BYTES

function tagOf (tokenKey, body) {
  return crypto.createHmac('sha512', tokenKey).update(LABEL).update(body).digest().subarray(0, TAG_BYTES)
}

/** Split a token without checking its tag. Null when the shape is wrong. */
function parse (token) {
  if (!Buffer.isBuffer(token) || token.length !== TOKEN_BYTES || token[0] !== VERSION) return null
  return {
    id: token.subarray(1, 1 + ID_BYTES),
    tokenId: token.subarray(1 + ID_BYTES, 1 + ID_BYTES + TOKEN_ID_BYTES),
    expiresAt: token.readUInt32BE(1 + ID_BYTES + TOKEN_ID_BYTES) * 1000,
    body: token.subarray(0, BODY_BYTES),
    tag: token.subarray(BODY_BYTES)
  }
}

/** True when `parsed` carries a valid tag under `tokenKey`. */
function verify (parsed, tokenKey) {
  if (!parsed || !Buffer.isBuffer(tokenKey) || tokenKey.length !== KEY_BYTES) return false
  return crypto.timingSafeEqual(tagOf(tokenKey, parsed.body), parsed.tag)
}

/** Mint a token. The client does this; the server only in tests. */
function mint ({ id, tokenKey, tokenId, expiresAt }) {
  const body = Buffer.alloc(BODY_BYTES)
  body[0] = VERSION
  id.copy(body, 1)
  tokenId.copy(body, 1 + ID_BYTES)
  body.writeUInt32BE(Math.floor(expiresAt / 1000), 1 + ID_BYTES + TOKEN_ID_BYTES)
  return Buffer.concat([body, tagOf(tokenKey, body)])
}

module.exports = { parse, verify, mint, VERSION, ID_BYTES, TOKEN_ID_BYTES, KEY_BYTES, TOKEN_BYTES }
