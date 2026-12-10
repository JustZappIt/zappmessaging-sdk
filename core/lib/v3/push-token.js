'use strict'

/**
 * Push tokens, the client's side (plan e). A member mints one token per
 * (conversation, member it hands it to) with the token key the push server
 * gave its subscription, so the server never learns how many tokens exist or
 * for whom. The format is server/push/token.js's; core/tests/push-token.test.js
 * pins both to one vector.
 *
 *   version (1) ‖ subscription id (16) ‖ token id (8) ‖ expiresAt s (u32 BE)
 *   ‖ tag (16) = crypto_auth(tokenKey, "zapp-push-token:v1" ‖ the 29 bytes before it)[0..16]
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')

const VERSION = 1
const LABEL = b4a.from('zapp-push-token:v1')
const ID_BYTES = 16
const TOKEN_ID_BYTES = 8
const KEY_BYTES = 32
const TAG_BYTES = 16
const BODY_BYTES = 1 + ID_BYTES + TOKEN_ID_BYTES + 4
const TOKEN_BYTES = BODY_BYTES + TAG_BYTES

function tagOf (tokenKey, body) {
  const out = b4a.alloc(sodium.crypto_auth_BYTES)
  sodium.crypto_auth(out, b4a.concat([LABEL, body]), tokenKey)
  return out.subarray(0, TAG_BYTES)
}

function mint ({ id, tokenKey, tokenId, expiresAt }) {
  if (!b4a.isBuffer(id) || id.byteLength !== ID_BYTES) throw new Error('push token: bad subscription id')
  if (!b4a.isBuffer(tokenKey) || tokenKey.byteLength !== KEY_BYTES) throw new Error('push token: bad token key')
  if (!b4a.isBuffer(tokenId) || tokenId.byteLength !== TOKEN_ID_BYTES) throw new Error('push token: bad token id')
  const seconds = Math.floor(expiresAt / 1000)
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 0xffffffff) throw new Error('push token: bad expiry')
  const body = b4a.alloc(BODY_BYTES)
  body[0] = VERSION
  b4a.copy(id, body, 1)
  b4a.copy(tokenId, body, 1 + ID_BYTES)
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  view.setUint32(1 + ID_BYTES + TOKEN_ID_BYTES, seconds, false)
  return b4a.concat([body, tagOf(tokenKey, body)])
}

/** The parts of a token, without checking its tag. Null when malformed. */
function parse (token) {
  if (!b4a.isBuffer(token) || token.byteLength !== TOKEN_BYTES || token[0] !== VERSION) return null
  const view = new DataView(token.buffer, token.byteOffset, token.byteLength)
  return {
    id: token.subarray(1, 1 + ID_BYTES),
    tokenId: token.subarray(1 + ID_BYTES, 1 + ID_BYTES + TOKEN_ID_BYTES),
    expiresAt: view.getUint32(1 + ID_BYTES + TOKEN_ID_BYTES, false) * 1000
  }
}

module.exports = { mint, parse, VERSION, ID_BYTES, TOKEN_ID_BYTES, KEY_BYTES, TOKEN_BYTES }
