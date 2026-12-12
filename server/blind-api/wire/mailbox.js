'use strict'

/**
 * Sealed mailbox client (plan D1, b2 point 5, h "Mailbox").
 *
 * First contact can't use a topic: the recipient doesn't know the sender yet.
 * So the first message (a DM invite or a group invite, carrying the sender's
 * core binding) goes through the mailbox on the blind-peer host. v3 seals it
 * so the server learns only a hashed recipient and a size:
 *
 *   payload  = UTF-8 JSON
 *   sig      = Ed25519_sender("zapp-mailbox:v3" ‖ recipient(32) ‖ payload)
 *   inner    = 0x03 ‖ sender(32) ‖ sig(64) ‖ payload
 *   box      = crypto_box_seal(inner, X25519(recipient))      (anonymous sender)
 *
 *   POST {base}/v3/put   { v: 3, to: hex(KH(recipient, "zapp-mailbox-to:v3")), box: base64, pow? }
 *
 * The sender's identity and signature are inside the box, so only the
 * recipient learns who wrote. The signature covers the recipient key, so a
 * recipient can't re-deposit a signed payload to someone else as if the
 * sender had written to them.
 *
 * Reads and deletes are signed by the recipient (the server must know whose
 * entries to return; plan d: reads go over Nym only):
 *
 *   POST {base}/v3/list | /v3/ack
 *   { v: 3, action, identity, ts, nonce, ids, sig }
 *   sig = Ed25519_identity("zapp-mailbox-auth:v3" ‖ JSON{v, action, identity, ts, nonce, ids})
 *
 * The prefix keeps these signatures apart from v1's mailbox signatures and
 * from the history listing's (`zapp-history:v1`).
 *
 * The server half is M7 (server/invite-mailbox.js). Proof of work plugs in
 * through `stamp(box, to, { bits }?)` (pow.js stampDeposit binds both, so one
 * stamp buys one deposit to one mailbox), and with `powBits` (pow-bits.js) a
 * deposit refused for too few bits is stamped once more at the mailbox's
 * bits (SR H5); the transport (mixFetch in the browser,
 * plan d) through `post`. A deposit is idempotent: the server names the
 * entry by a hash of the tag and the box, so a transport retry of the same
 * body (W7 sends up to three times) stores it once and answers with the same
 * id, even after the recipient acked it.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { mailboxRecipientTag, toKey, requireIdentity } = require('./kdf')

const VERSION = 3
const DEPOSIT_PREFIX = b4a.from('zapp-mailbox:v3')
const AUTH_PREFIX = b4a.from('zapp-mailbox-auth:v3')
// The largest payload is a group invite for 100 members, each with a name
// and a core binding: about 58 KB, and up to 90 KB if every name is control
// characters that JSON escapes six-fold. M7's server must accept this size.
const MAX_BOX_BYTES = 96 * 1024
const MAX_DRAIN_PAGES = 8
const PATHS = Object.freeze({ PUT: 'v3/put', LIST: 'v3/list', ACK: 'v3/ack' })

function depositBytes (recipient, payload) {
  return b4a.concat([DEPOSIT_PREFIX, recipient, payload])
}

/** Seal `payload` (a JSON-able object) from `identity` to `recipient`. */
function sealEnvelope (identity, recipientPublicKey, payloadObject) {
  requireIdentity(identity)
  const recipient = toKey(recipientPublicKey, 'recipient')
  const payload = b4a.from(JSON.stringify(payloadObject))
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, depositBytes(recipient, payload), identity.secretKey)
  const inner = b4a.concat([b4a.from([VERSION]), identity.publicKey, sig, payload])

  const curve = b4a.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  sodium.crypto_sign_ed25519_pk_to_curve25519(curve, recipient)
  const box = b4a.alloc(inner.byteLength + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(box, inner, curve)
  if (box.byteLength > MAX_BOX_BYTES) throw new Error('mailbox: envelope too large')
  return box
}

/** True for an Ed25519 key that converts to X25519 (on the curve, not small or mixed order). */
function isIdentityKey (publicKey) {
  const curve = b4a.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  try {
    return sodium.crypto_sign_ed25519_pk_to_curve25519(curve, publicKey) !== false
  } catch (_) {
    return false
  }
}

/** Open a box addressed to `identity`. Returns { sender: hex, payload }. Throws. */
function openEnvelope (identity, box) {
  requireIdentity(identity)
  if (!b4a.isBuffer(box) || box.byteLength > MAX_BOX_BYTES ||
      box.byteLength < sodium.crypto_box_SEALBYTES + 1 + 32 + 64 + 2) {
    throw new Error('mailbox: bad envelope size')
  }
  const pk = b4a.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  const sk = b4a.alloc(sodium.crypto_box_SECRETKEYBYTES)
  sodium.crypto_sign_ed25519_pk_to_curve25519(pk, identity.publicKey)
  sodium.crypto_sign_ed25519_sk_to_curve25519(sk, identity.secretKey)
  const inner = b4a.alloc(box.byteLength - sodium.crypto_box_SEALBYTES)
  const opened = sodium.crypto_box_seal_open(inner, box, pk, sk)
  sk.fill(0)
  if (!opened) throw new Error('mailbox: not sealed to us')
  if (inner[0] !== VERSION) throw new Error('mailbox: unsupported version')

  const sender = inner.subarray(1, 33)
  const sig = inner.subarray(33, 97)
  const payload = inner.subarray(97)
  if (b4a.equals(sender, identity.publicKey)) throw new Error('mailbox: from ourselves')
  // A sender must be a key an identity can have: one that converts to X25519.
  // Signatures also verify under keys that don't (libsodium takes mixed-order
  // keys, the browser's sodium-javascript small-order ones), and every DM or
  // reply with such a sender throws, which left the entry unacknowledged in
  // the mailbox for good. A hundred of them filled it for 30 days.
  if (!isIdentityKey(sender)) throw new Error('mailbox: sender is not an identity key')
  if (!sodium.crypto_sign_verify_detached(sig, depositBytes(identity.publicKey, payload), sender)) {
    throw new Error('mailbox: bad sender signature')
  }
  const parsed = JSON.parse(b4a.toString(payload))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('mailbox: payload not an object')
  return { sender: b4a.toString(sender, 'hex'), payload: parsed }
}

function authBody (action, identityHex, ts, nonce, ids) {
  return { v: VERSION, action, identity: identityHex, ts, nonce, ids }
}

function authBytes (body) {
  return b4a.concat([AUTH_PREFIX, b4a.from(JSON.stringify(authBody(body.action, body.identity, body.ts, body.nonce, body.ids)))])
}

/** A signed list/ack request. `nonce` is for test vectors only. */
function createAuthRequest (identity, action, ids = [], now = Date.now(), nonce = null) {
  requireIdentity(identity)
  if (!nonce) {
    nonce = b4a.alloc(16)
    sodium.randombytes_buf(nonce)
  }
  const body = authBody(action, b4a.toString(identity.publicKey, 'hex'), now, b4a.toString(nonce, 'hex'), ids)
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, authBytes(body), identity.secretKey)
  return { ...body, sig: b4a.toString(sig, 'hex') }
}

/** Server-side check, shared so M7 and the tests use the same bytes. */
function verifyAuthRequest (request) {
  try {
    if (!request || request.v !== VERSION || !Array.isArray(request.ids)) return false
    return sodium.crypto_sign_verify_detached(
      b4a.from(request.sig, 'hex'),
      authBytes(request),
      toKey(request.identity, 'identity')
    )
  } catch (_) {
    return false
  }
}

class SealedMailbox {
  /**
   * @param {Object} o
   * @param {{publicKey: Buffer, secretKey: Buffer}} o.identity
   * @param {(path: string, body: Object) => Promise<Object>} o.post the transport
   * @param {(box: Buffer, to: string, opts?: { bits: number }) => Promise<Object>} [o.stamp] proof of work (M7, pow.js stampDeposit)
   * @param {{ send: Function }} [o.powBits] the mailbox's bits, kept across deposits (pow-bits.js PowBits)
   * @param {() => number} [o.now]
   */
  constructor ({ identity, post, stamp = null, powBits = null, now = Date.now }) {
    requireIdentity(identity)
    if (typeof post !== 'function') throw new Error('mailbox: a transport is required')
    this.identity = identity
    this.post = post
    this.stamp = stamp
    this.powBits = powBits
    this.now = now
  }

  async deposit (recipientHex, payload) {
    const box = sealEnvelope(this.identity, recipientHex, payload)
    const to = b4a.toString(mailboxRecipientTag(recipientHex), 'hex')
    const body = { v: VERSION, to, box: b4a.toString(box, 'base64') }
    const attempt = async (opts) => this.post(PATHS.PUT, this.stamp ? { ...body, pow: await this.stamp(box, to, opts) } : body)
    await (this.stamp && this.powBits ? this.powBits.send(attempt) : attempt())
    return true
  }

  /**
   * Fetch everything addressed to us, hand each to `deliver`, and only then
   * acknowledge (delete) it: the mailbox may hold the only copy. Entries that
   * don't open are acknowledged without delivery, so junk can't starve real
   * invites.
   * @param {(entry: {id, sender, payload}) => Promise<boolean>} deliver
   */
  async drain (deliver) {
    const delivered = []
    for (let round = 0; round < MAX_DRAIN_PAGES; round++) {
      const reply = await this.post(PATHS.LIST, createAuthRequest(this.identity, 'list', [], this.now()))
      const entries = Array.isArray(reply && reply.entries) ? reply.entries : []
      if (entries.length === 0) break
      const finished = []
      for (const entry of entries) {
        if (!entry || typeof entry.id !== 'string') continue
        let opened
        try {
          opened = openEnvelope(this.identity, b4a.from(String(entry.box || ''), 'base64'))
        } catch (_) {
          finished.push(entry.id)
          continue
        }
        let ok = false
        try {
          ok = await deliver({ id: entry.id, ...opened })
        } catch (_) {
          ok = false
        }
        if (ok) {
          finished.push(entry.id)
          delivered.push({ id: entry.id, ...opened })
        }
      }
      if (finished.length === 0) break
      await this.post(PATHS.ACK, createAuthRequest(this.identity, 'ack', finished, this.now()))
      if (!reply.more) break
    }
    return delivered
  }
}

module.exports = {
  VERSION,
  PATHS,
  MAX_BOX_BYTES,
  sealEnvelope,
  openEnvelope,
  createAuthRequest,
  verifyAuthRequest,
  SealedMailbox
}
