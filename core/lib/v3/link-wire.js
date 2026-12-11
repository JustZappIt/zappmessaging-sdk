'use strict'

/**
 * Group invite links for protocol v3: the link codec and every MAC and
 * signature the join protocol uses. Pure functions, no I/O; links.js runs
 * the protocol over the sealed mailbox (mailbox.js).
 *
 * A link carries a random 32-byte secret and a rendezvous public key, never
 * the groupId (the group's secret) or the owner's identity. The owner alone
 * holds the rendezvous key's secret half, so link holders can deposit join
 * requests for it but can't read, delete or answer each other's.
 *
 *   payload = 0x03 ‖ flags ‖ secret(32) ‖ rendezvous(32) ‖ uint32BE(expiresAt, seconds)
 *             [‖ len(1) ‖ name]                                 if flags & FLAG_NAME
 *             ‖ checksum(4) = BLAKE2b-256("zapp-group-link-check:v3" ‖ 0 ‖ body)[0..4]
 *   token   = base64url(payload), no padding; the web shares <origin>/chats/join#g=<token>
 *
 * The token rides in a URL fragment, which no HTTP client sends, so the
 * bearer secret reaches no server, Referer header or preview crawler.
 *
 *   linkId     = KH(secret, "zapp-group-link-id:v3")[0..16]
 *   requestKey = KH(secret, "zapp-group-link-request:v3")
 *
 * Join request: a sealed mailbox envelope from the joiner's identity to the
 * rendezvous key (mailbox.js; the envelope signature proves the joiner), with
 *
 *   { v: 3, t: 'link-join', nonce: hex(16), ts, name, mac }
 *   mac = KH(requestKey, "zapp-group-link-request:v3" ‖ 0 ‖ rendezvous(32) ‖ joiner(32)
 *            ‖ nonce(16) ‖ uint64BE(ts) ‖ len(1) ‖ name)
 *
 * The mac proves the link secret: the mailbox operator sees the rendezvous
 * key in the owner's signed reads, but not the secret, so it can't make a
 * request the owner accepts. `name` is empty or a username (W12's rule).
 *
 *   { v: 3, t: 'link-withdraw', nonce, ts }    the joiner takes its request back
 *
 * Approval: the owner's ordinary group invite (invites.js) carries
 *
 *   link = { id: hex(linkId), nonce, sig }
 *   sig  = Ed25519_rendezvous("zapp-group-link-admit:v3" ‖ 0 ‖ linkId(16) ‖ joiner(32)
 *            ‖ nonce(16) ‖ owner(32) ‖ conv)        conv: the 'g3_…' id the invite opens
 *
 * Only the link's owner can sign it; it names one request (its nonce), one
 * joiner, the owner sending the invite and the group it opens, so it can't be
 * moved to another request, person, sender or group. The joiner checks it
 * against the rendezvous key of the link it used.
 *
 * Never log a token, a secret, a seed or a request built from one.
 */

const b4a = require('b4a')
const sodium = require('sodium-universal')
const { writeUintBE, readUintBE } = require('./kdf')
const { isSafeName } = require('./records')

const VERSION = 3
const SECRET_BYTES = 32
const KEY_BYTES = 32
const LINK_ID_BYTES = 16
const NONCE_BYTES = 16
const CHECKSUM_BYTES = 4
const MAX_HINT_BYTES = 48
const MAX_TOKEN_CHARS = 512
const FLAG_NAME = 0x01
const KNOWN_FLAGS = FLAG_NAME
const LINK_PATH = '/chats/join'
const USERNAME = /^[a-z0-9_]{3,20}$/
const HEX_NONCE = /^[0-9a-f]{32}$/
const HEX_LINK_ID = /^[0-9a-f]{32}$/
const HEX_MAC = /^[0-9a-f]{64}$/
const HEX_SIG = /^[0-9a-f]{128}$/
const CONV = /^g3_[0-9a-f]{32}$/

const LABEL = Object.freeze({
  CHECK: 'zapp-group-link-check:v3',
  ID: 'zapp-group-link-id:v3',
  REQUEST: 'zapp-group-link-request:v3',
  ADMIT: 'zapp-group-link-admit:v3'
})

const TYPES = Object.freeze({ JOIN: 'link-join', WITHDRAW: 'link-withdraw' })

class LinkError extends Error {
  /** @param {'MALFORMED'|'UNSUPPORTED_VERSION'|'NEWER_FORMAT'|'EXPIRED'} code */
  constructor (code) {
    super('group link: ' + code) // never quotes the input: it is a bearer secret
    this.code = code
  }
}

function fail (code) {
  throw new LinkError(code)
}

function tagged (label, parts) {
  return b4a.concat([b4a.from(label), b4a.from([0]), ...parts])
}

function blake (bytes, msg, key = null) {
  const out = b4a.alloc(bytes)
  if (key) sodium.crypto_generichash(out, msg, key)
  else sodium.crypto_generichash(out, msg)
  return out
}

function hex (buf) {
  return b4a.toString(buf, 'hex')
}

function toBase64Url (buf) {
  return b4a.toString(buf, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Strict, canonical base64url: one payload has exactly one token. */
function fromBase64Url (text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TOKEN_CHARS || !/^[A-Za-z0-9_-]+$/.test(text)) fail('MALFORMED')
  if (text.length % 4 === 1) fail('MALFORMED')
  const std = text.replace(/-/g, '+').replace(/_/g, '/')
  const bytes = b4a.from(std + '='.repeat((4 - (std.length % 4)) % 4), 'base64')
  if (toBase64Url(bytes) !== text) fail('MALFORMED')
  return bytes
}

/** A name shown on screen: NFC, 1..max bytes, no control, bidi or invisible characters. Null if not allowed. */
function hintBytes (name) {
  if (typeof name !== 'string') return null
  const text = typeof name.normalize === 'function' ? name.normalize('NFC') : name
  if (!isSafeName(text)) return null
  const bytes = b4a.from(text)
  return bytes.byteLength >= 1 && bytes.byteLength <= MAX_HINT_BYTES ? bytes : null
}

/** W12's username rule: 3 to 20 of a-z, 0-9 and _. */
function isUsername (name) {
  return typeof name === 'string' && USERNAME.test(name)
}

/** True for an Ed25519 key the mailbox can seal to (converts to X25519). */
function isSealableKey (key) {
  if (!b4a.isBuffer(key) || key.byteLength !== KEY_BYTES) return false
  try {
    return sodium.crypto_sign_ed25519_pk_to_curve25519(b4a.alloc(32), key) !== false
  } catch (_) {
    return false
  }
}

function checksum (body) {
  return blake(32, tagged(LABEL.CHECK, [body])).subarray(0, CHECKSUM_BYTES)
}

// ── The link ────────────────────────────────────────────────────────────────

/** @param {{secret: Buffer, rendezvous: Buffer, expiresAt: number, name?: string|null}} f expiresAt in ms */
function encodeLink ({ secret, rendezvous, expiresAt, name = null }) {
  if (!b4a.isBuffer(secret) || secret.byteLength !== SECRET_BYTES) throw new TypeError('link secret must be 32 bytes')
  if (!isSealableKey(rendezvous)) throw new TypeError('bad rendezvous key')
  const seconds = Math.floor(expiresAt / 1000)
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 0xffffffff) throw new TypeError('expiresAt out of range')
  let flags = 0
  const tail = []
  if (name != null && name !== '') {
    const bytes = hintBytes(name)
    if (!bytes) throw new TypeError('link name must be 1 to 48 bytes with no control, bidi or invisible characters')
    flags |= FLAG_NAME
    tail.push(b4a.from([bytes.byteLength]), bytes)
  }
  const body = b4a.concat([b4a.from([VERSION, flags]), secret, rendezvous, writeUintBE(b4a.alloc(4), seconds, 0, 4), ...tail])
  return toBase64Url(b4a.concat([body, checksum(body)]))
}

/** Decode a token. Throws LinkError. expiresAt comes back in ms. */
function decodeToken (token) {
  const payload = fromBase64Url(token)
  if (payload.byteLength < 2 + SECRET_BYTES + KEY_BYTES + 4 + CHECKSUM_BYTES) fail('MALFORMED')
  const body = payload.subarray(0, payload.byteLength - CHECKSUM_BYTES)
  if (!b4a.equals(checksum(body), payload.subarray(body.byteLength))) fail('MALFORMED')
  if (body[0] !== VERSION) fail('UNSUPPORTED_VERSION')
  const flags = body[1]
  if ((flags & ~KNOWN_FLAGS) !== 0) fail('NEWER_FORMAT')
  let at = 2
  const secret = b4a.from(body.subarray(at, at + SECRET_BYTES))
  at += SECRET_BYTES
  const rendezvous = b4a.from(body.subarray(at, at + KEY_BYTES))
  at += KEY_BYTES
  if (!isSealableKey(rendezvous)) fail('MALFORMED')
  const expiresAt = readUintBE(body, at, 4) * 1000
  at += 4
  let name = null
  if (flags & FLAG_NAME) {
    const len = body[at++]
    if (!len || at + len > body.byteLength) fail('MALFORMED')
    const bytes = body.subarray(at, at + len)
    name = b4a.toString(bytes)
    if (!hintBytes(name) || !b4a.equals(b4a.from(name), bytes)) fail('MALFORMED')
    at += len
  }
  if (at !== body.byteLength) fail('MALFORMED')
  return { version: VERSION, secret, rendezvous, expiresAt, name }
}

/** The bare token, or a URL whose fragment is `g=<token>`. */
function parseLink (text) {
  if (typeof text !== 'string' || text.length > 4096) fail('MALFORMED')
  const trimmed = text.trim()
  const hash = trimmed.indexOf('#')
  if (hash === -1) return decodeToken(trimmed)
  const fragment = new URLSearchParams(trimmed.slice(hash + 1))
  const token = fragment.get('g')
  if (!token) fail('MALFORMED')
  return decodeToken(token)
}

function linkUrl (origin, token) {
  return String(origin).replace(/\/+$/, '') + LINK_PATH + '#g=' + token
}

/** What a link shows before joining: never the secret or a key. */
function inspectLink (text, now = Date.now()) {
  let parsed
  try {
    parsed = parseLink(text)
  } catch (err) {
    if (!(err instanceof LinkError)) throw err
    return { status: err.code === 'MALFORMED' ? 'malformed' : err.code === 'UNSUPPORTED_VERSION' ? 'unsupported_version' : 'newer_format' }
  }
  return { status: parsed.expiresAt <= now ? 'expired' : 'ok', name: parsed.name, expiresAt: parsed.expiresAt, linkId: hex(linkIdOf(parsed.secret)) }
}

// ── Derived keys ────────────────────────────────────────────────────────────

function linkIdOf (secret) {
  return blake(32, b4a.from(LABEL.ID), secret).subarray(0, LINK_ID_BYTES)
}

function requestKeyOf (secret) {
  return blake(32, b4a.from(LABEL.REQUEST), secret)
}

function rendezvousKeyPair (seed) {
  if (!b4a.isBuffer(seed) || seed.byteLength !== 32) throw new TypeError('rendezvous seed must be 32 bytes')
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, seed)
  return { publicKey, secretKey }
}

function random (bytes) {
  const out = b4a.alloc(bytes)
  sodium.randombytes_buf(out)
  return out
}

function randomNonce () {
  return random(NONCE_BYTES)
}

/** Fresh material for one link: { secret, seed, rendezvous }. */
function createLinkMaterial () {
  const secret = random(SECRET_BYTES)
  const seed = random(32)
  return { secret, seed, rendezvous: rendezvousKeyPair(seed) }
}

// ── Join requests ───────────────────────────────────────────────────────────

function requestMac (secret, { rendezvous, joiner, nonce, ts, name }) {
  const nameBuf = b4a.from(name)
  const msg = tagged(LABEL.REQUEST, [rendezvous, joiner, nonce, writeUintBE(b4a.alloc(8), ts, 0, 8), b4a.from([nameBuf.byteLength]), nameBuf])
  return blake(32, msg, requestKeyOf(secret))
}

/** The joiner's request payload, to seal to the rendezvous key. */
function createJoinRequest ({ secret, rendezvous, joiner, nonce = randomNonce(), ts, name = '' }) {
  if (name !== '' && !isUsername(name)) throw new TypeError('name must be a username: 3 to 20 of a-z, 0-9 and _')
  if (!Number.isSafeInteger(ts) || ts < 0) throw new TypeError('bad ts')
  const mac = requestMac(secret, { rendezvous, joiner, nonce, ts, name })
  return { v: VERSION, t: TYPES.JOIN, nonce: hex(nonce), ts, name, mac: hex(mac) }
}

/**
 * Owner side: check a request deposited for one link. Returns
 * { nonce, ts, name } (name '' if it breaks the username rule), or null.
 */
function openJoinRequest (payload, { secret, rendezvous, joiner }) {
  if (!payload || payload.v !== VERSION || payload.t !== TYPES.JOIN) return null
  if (typeof payload.nonce !== 'string' || !HEX_NONCE.test(payload.nonce)) return null
  if (!Number.isSafeInteger(payload.ts) || payload.ts < 0) return null
  if (typeof payload.name !== 'string' || b4a.byteLength(payload.name) > 64) return null
  if (typeof payload.mac !== 'string' || !HEX_MAC.test(payload.mac)) return null
  const want = requestMac(secret, { rendezvous, joiner, nonce: b4a.from(payload.nonce, 'hex'), ts: payload.ts, name: payload.name })
  if (!sodium.sodium_memcmp(want, b4a.from(payload.mac, 'hex'))) return null
  return { nonce: payload.nonce, ts: payload.ts, name: isUsername(payload.name) ? payload.name : '' }
}

function createWithdrawal ({ nonce, ts }) {
  return { v: VERSION, t: TYPES.WITHDRAW, nonce: b4a.isBuffer(nonce) ? hex(nonce) : nonce, ts }
}

function openWithdrawal (payload) {
  if (!payload || payload.v !== VERSION || payload.t !== TYPES.WITHDRAW) return null
  if (typeof payload.nonce !== 'string' || !HEX_NONCE.test(payload.nonce)) return null
  return { nonce: payload.nonce }
}

// ── Approval ────────────────────────────────────────────────────────────────

function admitBytes ({ linkId, joiner, nonce, owner, conv }) {
  if (typeof conv !== 'string' || !CONV.test(conv)) throw new TypeError('bad conversation')
  const parts = [linkId, joiner, nonce, owner].map(v => b4a.isBuffer(v) ? v : b4a.from(String(v), 'hex'))
  if (parts[0].byteLength !== LINK_ID_BYTES || parts[1].byteLength !== KEY_BYTES ||
      parts[2].byteLength !== NONCE_BYTES || parts[3].byteLength !== KEY_BYTES) throw new TypeError('bad admit field')
  return tagged(LABEL.ADMIT, [...parts, b4a.from(conv)])
}

/** Owner: the `link` field of the group invite that approves one request. */
function signAdmit (rendezvousKeyPair, fields) {
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, admitBytes(fields), rendezvousKeyPair.secretKey)
  return { id: hex(b4a.isBuffer(fields.linkId) ? fields.linkId : b4a.from(fields.linkId, 'hex')), nonce: hex(b4a.isBuffer(fields.nonce) ? fields.nonce : b4a.from(fields.nonce, 'hex')), sig: hex(sig) }
}

/** Joiner: does `link` approve our request on the link whose rendezvous key we hold? */
function verifyAdmit (link, rendezvous, { joiner, owner, conv }) {
  try {
    if (!link || !HEX_SIG.test(link.sig) || !HEX_LINK_ID.test(link.id) || !HEX_NONCE.test(link.nonce)) return false
    const bytes = admitBytes({ linkId: link.id, joiner, nonce: link.nonce, owner, conv })
    return sodium.crypto_sign_verify_detached(b4a.from(link.sig, 'hex'), bytes, rendezvous)
  } catch (_) {
    return false
  }
}

/** invites.js: the shape of an invite's `link` field, normalized, or throws. */
function normalizeAdmit (value) {
  if (value == null) return null
  if (typeof value !== 'object' || typeof value.id !== 'string' || typeof value.nonce !== 'string' || typeof value.sig !== 'string') {
    throw new Error('invite: bad link proof')
  }
  const out = { id: value.id.toLowerCase(), nonce: value.nonce.toLowerCase(), sig: value.sig.toLowerCase() }
  if (!HEX_LINK_ID.test(out.id) || !HEX_NONCE.test(out.nonce) || !HEX_SIG.test(out.sig)) throw new Error('invite: bad link proof')
  return out
}

module.exports = {
  VERSION,
  TYPES,
  LABEL,
  LINK_PATH,
  NONCE_BYTES,
  MAX_HINT_BYTES,
  LinkError,
  isUsername,
  encodeLink,
  decodeToken,
  parseLink,
  linkUrl,
  inspectLink,
  linkIdOf,
  rendezvousKeyPair,
  createLinkMaterial,
  randomNonce,
  createJoinRequest,
  openJoinRequest,
  createWithdrawal,
  openWithdrawal,
  signAdmit,
  verifyAdmit,
  normalizeAdmit
}
