'use strict'

/**
 * Derived ack tokens (plan b2 point 6, audit B4).
 *
 *   token(w, r, core) = KH(pairSecret(w, r), "zapp-ack:v1" ‖ coreKey)
 *   tokenHash          = BLAKE2b-256("zapp-ack-hash:v1" ‖ token)
 *
 * pairSecret is kdf.pairSecret: BLAKE2b(X25519(w, r) ‖ sorted public keys),
 * the construction deriveDirectKey already uses. So the writer and a recipient
 * each derive the same token alone, with no group key (every member holds
 * that) and no prior contact, and nobody else can.
 *
 * The writer's `hold` lists only token hashes. A recipient proves it is one of
 * the recipients by revealing its token in an `ack`; the blind peer checks it
 * against the hashes it holds. A token is bound to one core, so an ack for one
 * core says nothing about another, and every new core gives fresh tokens.
 */

const b4a = require('b4a')
const { kh, hash, pairSecret, toKey } = require('./kdf')

const TOKEN_LABEL = 'zapp-ack:v1'
const HASH_LABEL = 'zapp-ack-hash:v1'

/**
 * The token between our identity and `peerHex` for `coreKey`. Symmetric: the
 * writer computes it for each recipient, and each recipient for the writer.
 */
function ackToken (identity, peerHex, coreKey) {
  const key = toKey(coreKey, 'core key')
  const pair = pairSecret(identity, peerHex)
  try {
    return kh(pair, b4a.concat([b4a.from(TOKEN_LABEL), key]))
  } finally {
    pair.fill(0)
  }
}

/** What the blind peer stores in place of a token. */
function tokenHash (token) {
  if (!b4a.isBuffer(token) || token.byteLength !== 32) throw new Error('ack token must be 32 bytes')
  return hash([HASH_LABEL, token])
}

module.exports = { TOKEN_LABEL, HASH_LABEL, ackToken, tokenHash }
