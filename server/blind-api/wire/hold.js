'use strict'

/**
 * The blind peer's HTTPS API, v3 side: `hold` and `ack` (plan b2 points 6-9,
 * re-audit N4, F5, F6). Both sides use this module: the client to build
 * requests, and the server (M8) to check them with the same bytes.
 *
 * hold: the writer asks the blind peer to keep its core for the listed
 * recipients until they acknowledge it.
 *
 *   signed = "zapp-hold:v1" ‖ coreKey(32) ‖ uint64BE(seq) ‖ uint64BE(ts)
 *            ‖ uint64BE(start) ‖ uint64BE(budget) ‖ uint32BE(n) ‖ n × tokenHash(32)
 *   sig    = Ed25519_signer(signed)
 *
 *   POST v3/blind/hold { v: 1, manifest: base64, core: hex, seq, ts, start,
 *                        budget, tokens: [hex tokenHash], sig: hex, pow? }
 *
 * A v2 hold also says what kind of core it holds, so the blind peer can give
 * photos a quota of their own and they never crowd out text (SDK #34 audit):
 *
 *   signed = "zapp-hold:v2" ‖ uint8(kind) ‖ (the v1 fields above, unchanged)
 *   kind   = 0 text, 1 media
 *
 *   POST v3/blind/hold { v: 2, kind: 'text' | 'media', ...the v1 fields }
 *
 * A v1 hold is a text hold. Text cores keep sending v1, byte for byte, so
 * nothing the web already ships changes; media cores send v2 with kind
 * 'media', whose budget is at most one BUDGET_UNIT (a photo fits in one,
 * media.js MAX_BYTES). The server pins a core's kind at its first hold.
 *
 * - `manifest` is Hypercore's own manifest encoding. A core key is the hash of
 *   its manifest, not a public key, so the server checks
 *   manifestHash(manifest) == core and verifies `sig` with the manifest's
 *   signer. That works before it has replicated anything. Only quorum-1
 *   manifests with a single ed25519 signer in the default namespace, no
 *   prologue, no patching and nothing linked are accepted: v3 writer cores
 *   are exactly that (records.js).
 * - Replace semantics: each hold replaces the last. `seq` is the writer's
 *   clock in ms and must strictly increase, which needs no stored counter, so
 *   a lost counter can't lock a writer out (F5).
 * - `ts` is signed, and a hold more than 10 minutes old (or 2 minutes in the
 *   future) is refused. With the 30-day `{core, lastSeq}` stub the server
 *   keeps after a purge, a replayed hold is refused either way (T-15).
 *   `ts` also names the hold's stamp period (`holdPeriod`, HOLD_PERIOD_MS):
 *   the proof of work must be bound to it (pow.js), and a held core lapses
 *   once its last stamp is two periods old (SR H5).
 * - `start` is the first block not yet acknowledged by every recipient.
 * - `budget` is the byte budget the writer declares (plan g): the blind peer
 *   refuses blocks beyond it, and proof of work scales with it (`pow`, M8).
 * - `tokens` are sorted and unique. An empty list releases the core: nothing
 *   is held, and the server purges it.
 *
 * ack: a recipient says it holds a core up to `length`.
 *
 *   POST v3/blind/ack { v: 1, core: hex, length, token: hex }
 *
 * It is valid only with a token whose hash the current hold lists. The routes
 * sit under v3/blind/ so they can't collide with the mailbox's v3/ack.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const c = require('compact-encoding')
const Hypercore = require('hypercore')
const messages = require('hypercore/lib/messages')
const Verifier = require('hypercore/lib/verifier')
const caps = require('hypercore/lib/caps')
const { writeUintBE, toKey } = require('./kdf')
const { tokenHash } = require('./ack-tokens')

const VERSION = 1 // acks, and text holds
const VERSION_KIND = 2 // holds that name their kind
const PREFIX = b4a.from('zapp-hold:v1')
const PREFIX_KIND = b4a.from('zapp-hold:v2')
const KINDS = Object.freeze(['text', 'media'])
const PATHS = Object.freeze({ HOLD: 'v3/blind/hold', ACK: 'v3/blind/ack' })
const HOLD_MAX_AGE_MS = 10 * 60 * 1000
const HOLD_MAX_FUTURE_MS = 2 * 60 * 1000
// A hold's proof of work pays for one period (pow.js, SR H5). It is as long
// as the blind peer's 30-day cap, so a stamp never runs out before the
// blocks it covers would have aged out anyway.
const HOLD_PERIOD_MS = 30 * 24 * 60 * 60 * 1000
// A group has at most 100 members, so at most 99 recipients.
const MAX_TOKENS = 99
const BUDGET_UNIT = 1024 * 1024
const MAX_BUDGET = 50 * BUDGET_UNIT
const MAX_UINT48 = 2 ** 48 - 1
const HEX32 = /^[0-9a-f]{64}$/
const HEX64 = /^[0-9a-f]{128}$/

/** Hypercore's encoding of the quorum-1, single-ed25519 manifest of `signer`. */
function manifestFor (signerPublicKey) {
  const manifest = Verifier.createManifest({ version: 1, signers: [{ publicKey: toKey(signerPublicKey, 'signer') }] })
  return c.encode(messages.manifest, manifest)
}

/**
 * Decode and check a manifest. Returns its signer key if it is the only kind
 * v3 accepts and it hashes to `coreKey`; throws otherwise.
 */
function checkManifest (bytes, coreKey) {
  const manifest = c.decode(messages.manifest, bytes)
  const signer = manifest.signers && manifest.signers[0]
  if (manifest.version !== 1 || manifest.hash !== 'blake2b' || manifest.quorum !== 1 ||
      manifest.allowPatch || manifest.signers.length !== 1 || signer.signature !== 'ed25519' ||
      !b4a.equals(signer.namespace, caps.DEFAULT_NAMESPACE) || manifest.prologue ||
      (manifest.linked && manifest.linked.length) || manifest.userData) {
    throw new Error('hold: manifest must be quorum 1 with a single ed25519 signer')
  }
  if (!b4a.equals(c.encode(messages.manifest, manifest), bytes)) throw new Error('hold: manifest not canonical')
  if (!Verifier.isValidManifest(coreKey, manifest)) throw new Error('hold: manifest does not hash to the core key')
  return signer.publicKey
}

function uint (value, max, what) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error('hold: bad ' + what)
  return value
}

/**
 * The signed bytes. `kind` undefined is a v1 (text) hold; 'text' or 'media'
 * is a v2 hold naming its kind.
 */
function holdBytes ({ coreKey, seq, ts, start, budget, tokens, kind }) {
  const head = b4a.alloc(32 + 8 * 4 + 4)
  head.set(toKey(coreKey, 'core key'), 0)
  writeUintBE(head, uint(seq, MAX_UINT48, 'seq'), 32 + 2, 6)
  writeUintBE(head, uint(ts, MAX_UINT48, 'ts'), 40 + 2, 6)
  writeUintBE(head, uint(start, MAX_UINT48, 'start'), 48 + 2, 6)
  writeUintBE(head, uint(budget, kind === 'media' ? BUDGET_UNIT : MAX_BUDGET, 'budget'), 56 + 2, 6)
  writeUintBE(head, tokens.length, 64, 4)
  if (kind === undefined) return b4a.concat([PREFIX, head, ...tokens])
  const index = KINDS.indexOf(kind)
  if (index < 0) throw new Error('hold: bad kind')
  return b4a.concat([PREFIX_KIND, b4a.from([index]), head, ...tokens])
}

/** The stamp period of a hold signed at `ts` (ms): whole HOLD_PERIOD_MS since the epoch. */
function holdPeriod (ts) {
  if (!Number.isSafeInteger(ts) || ts < 0) throw new Error('hold: bad ts')
  return Math.floor(ts / HOLD_PERIOD_MS)
}

function sortedTokens (list) {
  if (!Array.isArray(list) || list.length > MAX_TOKENS) throw new Error('hold: bad token list')
  const out = list.map(t => toKey(t, 'token hash'))
  out.sort(b4a.compare)
  for (let i = 1; i < out.length; i++) {
    if (b4a.equals(out[i - 1], out[i])) throw new Error('hold: duplicate token')
  }
  return out
}

/** Round a byte count up to the budget unit, within the cap. */
function budgetFor (byteLength) {
  const units = Math.max(1, Math.ceil(byteLength / BUDGET_UNIT))
  return Math.min(units * BUDGET_UNIT, MAX_BUDGET)
}

/**
 * Build a signed hold. `coreKeyPair` is the writer core's key pair (its
 * manifest signer); `tokens` are token hashes (Buffers). `kind` 'media'
 * makes a v2 media hold; text holds stay v1.
 */
function signHold (coreKeyPair, { seq, ts, start, budget, tokens, kind = 'text' }) {
  if (!KINDS.includes(kind)) throw new Error('hold: bad kind')
  const signedKind = kind === 'text' ? undefined : kind
  const manifest = manifestFor(coreKeyPair.publicKey)
  const coreKey = Hypercore.key(coreKeyPair.publicKey, { version: 1 })
  const sorted = sortedTokens(tokens)
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, holdBytes({ coreKey, seq, ts, start, budget, tokens: sorted, kind: signedKind }), coreKeyPair.secretKey)
  return {
    v: signedKind ? VERSION_KIND : VERSION,
    ...(signedKind ? { kind: signedKind } : {}),
    manifest: b4a.toString(manifest, 'base64'),
    core: b4a.toString(coreKey, 'hex'),
    seq,
    ts,
    start,
    budget,
    tokens: sorted.map(t => b4a.toString(t, 'hex')),
    sig: b4a.toString(sig, 'hex')
  }
}

/**
 * Check a hold request (server side; shared so the bytes agree). Returns the
 * parsed hold, or throws with the reason.
 * @param {Object} body the request body
 * @param {Object} o
 * @param {number} o.now server clock (ms)
 * @param {number|null} [o.lastSeq] the last accepted seq for this core, from its record or its purge stub
 */
function verifyHold (body, { now, lastSeq = null }) {
  if (!body || (body.v !== VERSION && body.v !== VERSION_KIND)) throw new Error('hold: unsupported version')
  if (body.v === VERSION_KIND ? !KINDS.includes(body.kind) : body.kind !== undefined) throw new Error('hold: bad kind')
  const signedKind = body.v === VERSION_KIND ? body.kind : undefined
  if (typeof body.core !== 'string' || !HEX32.test(body.core)) throw new Error('hold: bad core')
  if (typeof body.sig !== 'string' || !HEX64.test(body.sig)) throw new Error('hold: bad sig')
  if (typeof body.manifest !== 'string') throw new Error('hold: bad manifest')
  if (!Array.isArray(body.tokens) || !body.tokens.every(t => typeof t === 'string' && HEX32.test(t))) {
    throw new Error('hold: bad token list')
  }
  const coreKey = b4a.from(body.core, 'hex')
  const signer = checkManifest(b4a.from(body.manifest, 'base64'), coreKey)
  const tokens = sortedTokens(body.tokens)
  if (!tokens.every((t, i) => b4a.toString(t, 'hex') === body.tokens[i])) throw new Error('hold: tokens not sorted')
  const bytes = holdBytes({ coreKey, seq: body.seq, ts: body.ts, start: body.start, budget: body.budget, tokens, kind: signedKind })
  if (!sodium.crypto_sign_verify_detached(b4a.from(body.sig, 'hex'), bytes, signer)) throw new Error('hold: bad signature')
  if (body.ts < now - HOLD_MAX_AGE_MS || body.ts > now + HOLD_MAX_FUTURE_MS) throw new Error('hold: stale')
  if (lastSeq !== null && lastSeq !== undefined && !(body.seq > lastSeq)) throw new Error('hold: replayed')
  return {
    core: body.core,
    kind: signedKind || 'text',
    signer: b4a.toString(signer, 'hex'),
    seq: body.seq,
    ts: body.ts,
    start: body.start,
    budget: body.budget,
    tokens: body.tokens.slice()
  }
}

/** A recipient's ack. `token` is the raw token (it proves which recipient). */
function ackBody (coreKey, length, token) {
  return {
    v: VERSION,
    core: b4a.toString(toKey(coreKey, 'core key'), 'hex'),
    length: uint(length, MAX_UINT48, 'length'),
    token: b4a.toString(toKey(token, 'token'), 'hex')
  }
}

/**
 * Check an ack (server side). Returns { core, length, tokenHash } with the
 * hash the server looks up in the core's held list, or throws.
 */
function verifyAck (body) {
  if (!body || body.v !== VERSION) throw new Error('ack: unsupported version')
  if (typeof body.core !== 'string' || !HEX32.test(body.core)) throw new Error('ack: bad core')
  if (typeof body.token !== 'string' || !HEX32.test(body.token)) throw new Error('ack: bad token')
  uint(body.length, MAX_UINT48, 'length')
  return { core: body.core, length: body.length, tokenHash: b4a.toString(tokenHash(b4a.from(body.token, 'hex')), 'hex') }
}

module.exports = {
  VERSION,
  VERSION_KIND,
  KINDS,
  PATHS,
  HOLD_MAX_AGE_MS,
  HOLD_PERIOD_MS,
  MAX_TOKENS,
  MAX_BUDGET,
  BUDGET_UNIT,
  manifestFor,
  checkManifest,
  holdBytes,
  budgetFor,
  holdPeriod,
  signHold,
  verifyHold,
  ackBody,
  verifyAck
}
