'use strict'

/**
 * The signed history listing, wire half (plan c H4, g, h; PR M9). Both sides
 * use this module: the web to build requests and check answers, the blind
 * peer's API (server/blind-api/history.js, via the copy in wire/) to check
 * requests with the same bytes.
 *
 * Only the holder of a v2 identity key can list the v2 cores that still
 * carry that identity as their referrer (the "who messages whom" index the
 * blind peer already keeps, plan h). There is no unauthenticated lookup: the
 * leak M1 closed stays closed.
 *
 *   signed = "zapp-history:v1" ‖ identity(32) ‖ uint64BE(ts) ‖ nonce(16)
 *            ‖ 0x00                    (first page)
 *            ‖ 0x01 ‖ cursor(32)       (next page: the last core key seen)
 *   sig    = Ed25519_identity(signed)
 *
 *   POST v3/blind/history { v: 1, identity: hex, ts, nonce: hex, cursor: hex | null, sig: hex }
 *     → { v: 1, cores: [{ key: hex, length, blocksCleared }], cursor: hex | null, truncated }
 *
 * - The prefix keeps mailbox signatures (`zapp-invite-mailbox:v1`,
 *   `zapp-mailbox-auth:v3`) and holds (`zapp-hold:v1`) from being replayed
 *   here, and these from being replayed there.
 * - `ts` must be within 5 minutes of the server's clock and the nonce is
 *   remembered for that window, as in the mailbox.
 * - Cores come in key order, a page at a time; `cursor` asks for the keys
 *   after it. A listing names at most MAX_CORES cores in all; `truncated`
 *   says the identity has more than the listing could name.
 * - `blocksCleared` is the first block the blind peer still holds: reads
 *   start there (re-audit N5), and blocks before it are gone (b3).
 *
 * In the browser the call travels as route class `history-listing`, which
 * W7 always sends over Nym and never directly: it would tie the user's IP to
 * the identity (plan d).
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { writeUintBE, toKey, requireIdentity } = require('./kdf')

const VERSION = 1
const PREFIX = b4a.from('zapp-history:v1')
const PATH = 'v3/blind/history'
const ROUTE_CLASS = 'history-listing'
const MAX_AGE_MS = 5 * 60 * 1000
const MAX_CORES = 200
const MAX_PAGE = 100
const MAX_LENGTH = 2 ** 48 - 1
const HEX32 = /^[0-9a-f]{64}$/
const HEX16 = /^[0-9a-f]{32}$/
const HEX64 = /^[0-9a-f]{128}$/

function requestBytes ({ identity, ts, nonce, cursor }) {
  if (!Number.isSafeInteger(ts) || ts < 0 || ts > MAX_LENGTH) throw new Error('history: bad ts')
  const head = b4a.alloc(32 + 8 + 16 + 1)
  head.set(toKey(identity, 'identity'), 0)
  writeUintBE(head, ts, 32 + 2, 6)
  const n = typeof nonce === 'string' ? b4a.from(nonce, 'hex') : nonce
  if (!b4a.isBuffer(n) || n.byteLength !== 16) throw new Error('history: bad nonce')
  head.set(n, 40)
  if (cursor === null || cursor === undefined) return b4a.concat([PREFIX, head])
  head[56] = 1
  return b4a.concat([PREFIX, head, toKey(cursor, 'cursor')])
}

/**
 * A signed listing request for `identity` (the v2 identity key pair).
 * `cursor` is null for the first page, else the last key of the page before.
 * `nonce` is for test vectors only.
 */
function signListingRequest (identity, { cursor = null, ts = Date.now(), nonce = null } = {}) {
  requireIdentity(identity)
  if (!nonce) {
    nonce = b4a.alloc(16)
    sodium.randombytes_buf(nonce)
  }
  const body = {
    v: VERSION,
    identity: b4a.toString(identity.publicKey, 'hex'),
    ts,
    nonce: b4a.toString(nonce, 'hex'),
    cursor: cursor === null ? null : b4a.toString(toKey(cursor, 'cursor'), 'hex')
  }
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, requestBytes(body), identity.secretKey)
  return { ...body, sig: b4a.toString(sig, 'hex') }
}

/**
 * The server's check. Shape first, then freshness, then the signature, so a
 * malformed body costs no crypto. Returns { identity, ts, nonce, cursor }
 * (hex strings) or throws `history: <reason>` with reason one of
 * malformed | stale | bad signature.
 */
function verifyListingRequest (body, { now = Date.now() } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.v !== VERSION ||
      typeof body.identity !== 'string' || !HEX32.test(body.identity) ||
      !Number.isSafeInteger(body.ts) || body.ts < 0 || body.ts > MAX_LENGTH ||
      typeof body.nonce !== 'string' || !HEX16.test(body.nonce) ||
      !(body.cursor === null || (typeof body.cursor === 'string' && HEX32.test(body.cursor))) ||
      typeof body.sig !== 'string' || !HEX64.test(body.sig)) {
    throw new Error('history: malformed')
  }
  if (Math.abs(now - body.ts) > MAX_AGE_MS) throw new Error('history: stale')
  let ok = false
  try {
    ok = sodium.crypto_sign_verify_detached(b4a.from(body.sig, 'hex'), requestBytes(body), b4a.from(body.identity, 'hex'))
  } catch (_) {
    ok = false
  }
  if (!ok) throw new Error('history: bad signature')
  return { identity: body.identity, ts: body.ts, nonce: body.nonce, cursor: body.cursor }
}

/**
 * The client's check of one page. Strict, because the answer comes from a
 * server the web doesn't trust with anything: keys in strictly increasing
 * order after `after`, every core holding at least one block, at most
 * MAX_PAGE entries, and a cursor that is the page's last key. Throws.
 */
function parseListingPage (body, { after = null } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.v !== VERSION ||
      !Array.isArray(body.cores) || body.cores.length > MAX_PAGE || typeof body.truncated !== 'boolean') {
    throw new Error('history: malformed page')
  }
  const cores = []
  let last = after
  for (const entry of body.cores) {
    if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string' || !HEX32.test(entry.key) ||
        !Number.isSafeInteger(entry.length) || entry.length < 1 || entry.length > MAX_LENGTH ||
        !Number.isSafeInteger(entry.blocksCleared) || entry.blocksCleared < 0 || entry.blocksCleared >= entry.length) {
      throw new Error('history: malformed core')
    }
    if (last !== null && entry.key <= last) throw new Error('history: cores out of order')
    last = entry.key
    cores.push({ key: entry.key, length: entry.length, blocksCleared: entry.blocksCleared })
  }
  if (body.cursor !== null) {
    if (typeof body.cursor !== 'string' || cores.length === 0 || body.cursor !== last) throw new Error('history: bad cursor')
  }
  return { cores, cursor: body.cursor, truncated: body.truncated }
}

module.exports = {
  VERSION,
  PREFIX,
  PATH,
  ROUTE_CLASS,
  MAX_AGE_MS,
  MAX_CORES,
  MAX_PAGE,
  requestBytes,
  signListingRequest,
  verifyListingRequest,
  parseListingPage
}
