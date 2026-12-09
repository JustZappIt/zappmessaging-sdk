'use strict'

/**
 * Signed presence/"have" claims (plan b2 point 1, audit F2).
 *
 * Only X can say that X is online or caught up. Each online member signs its
 * own claim every 15 s and on change:
 *
 *   msg = "zapp-have:v1" ‖ ctx(32) ‖ uint64BE(ts) ‖ rosterHash(32)
 *         ‖ uint32BE(n) ‖ n × uint32BE(length of member i's current core)
 *   sig = Ed25519_X(msg)
 *
 * - ctx is the conversation's stable secret context (kdf.conversationContext),
 *   used instead of the day's topic so a claim stays valid across the daily
 *   switch and can't be replayed into another conversation.
 * - rosterHash pins which members, in which order, and which current cores
 *   the lengths refer to (ConversationState.rosterHash).
 * - lengths are what X holds contiguously of each member's current core.
 *
 * Neighbours forward the newest valid claim of each member unchanged, so a
 * liar can only drop claims, never invent them. `hops` is not signed: it is
 * forwarding metadata, and lying about it only changes when a claim is dropped.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { writeUintBE } = require('./kdf')

const PREFIX = b4a.from('zapp-have:v1')
const MAX_MEMBERS = 128
const MAX_LENGTH = 0xffffffff

function claimBytes (ctx, ts, rosterHash, lengths) {
  if (!b4a.isBuffer(ctx) || ctx.byteLength !== 32) throw new Error('claim: bad ctx')
  if (!b4a.isBuffer(rosterHash) || rosterHash.byteLength !== 32) throw new Error('claim: bad roster hash')
  if (!Number.isSafeInteger(ts) || ts < 0 || ts >= 2 ** 48) throw new Error('claim: bad ts')
  if (!Array.isArray(lengths) || lengths.length > MAX_MEMBERS) throw new Error('claim: bad lengths')
  const head = b4a.alloc(8 + 32 + 4)
  writeUintBE(head, ts, 2, 6)
  head.set(rosterHash, 8)
  writeUintBE(head, lengths.length, 40, 4)
  const body = b4a.alloc(4 * lengths.length)
  lengths.forEach((len, i) => {
    if (!Number.isInteger(len) || len < 0 || len > MAX_LENGTH) throw new Error('claim: bad length')
    writeUintBE(body, len, 4 * i, 4)
  })
  return b4a.concat([PREFIX, ctx, head, body])
}

/** Sign our own claim. */
function signClaim (identity, { ctx, ts, rosterHash, lengths }) {
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, claimBytes(ctx, ts, rosterHash, lengths), identity.secretKey)
  return { identity: b4a.from(identity.publicKey), ts, rosterHash: b4a.from(rosterHash), lengths: lengths.slice(), sig, hops: 0 }
}

/** True when `claim` is validly signed by `claim.identity` for `ctx`. Never throws. */
function verifyClaim (claim, ctx) {
  try {
    if (!claim || !b4a.isBuffer(claim.identity) || claim.identity.byteLength !== 32) return false
    if (!b4a.isBuffer(claim.sig) || claim.sig.byteLength !== 64) return false
    return sodium.crypto_sign_verify_detached(
      claim.sig,
      claimBytes(ctx, claim.ts, claim.rosterHash, claim.lengths),
      claim.identity
    )
  } catch (_) {
    return false
  }
}

module.exports = { PREFIX, MAX_MEMBERS, claimBytes, signClaim, verifyClaim }
