'use strict'

/**
 * Proof of work for a v3 blind-peer `hold` (plan g, F6). It scales with the
 * bytes the writer declares: one unit of work per started BUDGET_UNIT (1 MiB)
 * of the hold's `budget`, so about 0.25 s covers the first MiB and each
 * further MiB costs the same again, up to the 50 MiB budget cap.
 *
 *   period = floor(ts / HOLD_PERIOD_MS)          the hold's signed ts (hold.js holdPeriod)
 *   key    = BLAKE2b-256(core(32) ‖ uint32BE(period))
 *   units  = max(1, ceil(budget / BUDGET_UNIT))
 *   h_i    = BLAKE2b-256("zapp-hold-pow:v2" ‖ key(32) ‖ uint32BE(units)
 *                        ‖ uint32BE(i) ‖ nonce_i(8))          for i < units
 *   valid when every h_i starts with at least `bits` zero bits
 *
 *   pow = { v: 2, bits, period, nonces: [hex(nonce_i) …] }
 *
 * The stamp binds the core key, the budget's units and the stamp period, not
 * `seq`, so the server checks it with no state: `period` must be the period
 * of the hold's own `ts`, which verifyHold keeps within minutes of the
 * server's clock. Within a period a writer may reuse one for every hold of
 * the same core at the same units (a membership change costs no new work).
 * Each new core key, each larger budget and each new period costs fresh
 * work: that is what makes filling the blind peer with junk cores
 * expensive, and, with the server letting a record lapse once its last stamp
 * is two periods old (server/blind-api/holds.js), what makes keeping it full
 * cost fresh work every period (SR H5; v1 stamps bound no period, so one
 * stamp held a core for good). The client is the hold.js `stamp` seam
 * (BlindPeerClient); the server is M8 (server/blind-api), which uses this
 * same file.
 *
 * A sealed mailbox deposit (M7, plan g) is stamped the same way, under its
 * own prefix, over the deposit itself rather than a core:
 *
 *   key   = BLAKE2b-256(to(32) ‖ box)
 *   units = ceil(box bytes / DEPOSIT_UNIT)        1 to 3 (32 KiB each, 96 KiB max)
 *   h_i   = BLAKE2b-256("zapp-mailbox-pow:v1" ‖ key(32) ‖ uint32BE(units)
 *                       ‖ uint32BE(i) ‖ nonce_i(8))
 *
 * Binding `to` and the box means one stamp buys one deposit to one mailbox:
 * it can't be sprayed to many recipients. The same stamp on the same bytes
 * is a retry, which the mailbox answers idempotently. DEPOSIT_BITS is twice
 * a hold unit's work: about 0.5-1 s per unit in a browser by M8's estimate
 * (0.3 s in Node with sodium-native; UNVERIFIED in browsers until W8
 * measures), so a DM invite costs about 1 s and a full group invite 2-3 s.
 *
 * Both stamps take an optional AbortSignal (`{ signal }`). The work checks it
 * before it starts and after each yield (every YIELD_EVERY hashes), so an
 * abort stops the hashing within one chunk and the stamp rejects with an
 * Error named 'AbortError' (`cause` is the signal's reason). The stamp's
 * format, bits and wire are the same with or without one.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { writeUintBE, toKey, hash } = require('./kdf')
const { BUDGET_UNIT, MAX_BUDGET, holdPeriod } = require('./hold')
const { MAX_BOX_BYTES } = require('./mailbox')

const VERSION = 1 // deposit stamps
const HOLD_VERSION = 2 // hold stamps, bound to a period (SR H5)
const PREFIX = b4a.from('zapp-hold-pow:v2')
// About 0.25 s per unit in a browser worker at ~1M BLAKE2b/s (UNVERIFIED on
// low-end phones; the server's required bits are configurable).
const DEFAULT_BITS = 18
const MAX_BITS = 32
const NONCE_BYTES = 8
const MAX_UNITS = Math.ceil(MAX_BUDGET / BUDGET_UNIT)
const HEX_NONCE = /^[0-9a-f]{16}$/
const YIELD_EVERY = 16384
const DEPOSIT_PREFIX = b4a.from('zapp-mailbox-pow:v1')
const DEPOSIT_UNIT = 32 * 1024
const DEPOSIT_BITS = 19

function unitsFor (budget) {
  if (!Number.isSafeInteger(budget) || budget < 0 || budget > MAX_BUDGET) throw new Error('pow: bad budget')
  return Math.max(1, Math.ceil(budget / BUDGET_UNIT))
}

function leadingZeroBits (hash) {
  let bits = 0
  for (let i = 0; i < hash.byteLength; i++) {
    const byte = hash[i]
    if (byte === 0) {
      bits += 8
      continue
    }
    return bits + Math.clz32(byte) - 24
  }
  return bits
}

/** The bytes hashed for unit `i`, with the nonce left at the end. */
function unitInput (coreKey, units, i, prefix = PREFIX) {
  const input = b4a.alloc(prefix.byteLength + 32 + 4 + 4 + NONCE_BYTES)
  input.set(prefix, 0)
  input.set(toKey(coreKey, 'core key'), prefix.byteLength)
  writeUintBE(input, units, prefix.byteLength + 32, 4)
  writeUintBE(input, i, prefix.byteLength + 36, 4)
  return input
}

function unitBits (input, nonce, out) {
  input.set(nonce, input.byteLength - NONCE_BYTES)
  sodium.crypto_generichash(out, input)
  return leadingZeroBits(out)
}

/** What a hold stamp hashes in place of the core: the core bound to its period. */
function holdKey (core, period) {
  const p = b4a.alloc(4)
  writeUintBE(p, period, 0, 4)
  return hash([toKey(typeof core === 'string' ? b4a.from(core, 'hex') : core, 'core key'), p])
}

function checkSignal (signal) {
  if (signal != null && (typeof signal !== 'object' || typeof signal.aborted !== 'boolean')) throw new Error('pow: bad signal')
}

/** Always an Error named 'AbortError' (fetch's default abort), with the signal's reason, if any, as its cause. */
function throwIfAborted (signal) {
  if (!signal || !signal.aborted) return
  const err = new Error('pow: aborted', { cause: signal.reason })
  err.name = 'AbortError'
  throw err
}

/** The nonces for `units` units of `key`, each with at least `bits` zero bits. */
async function work (key, units, bits, prefix, signal) {
  if (!Number.isInteger(bits) || bits < 0 || bits > MAX_BITS) throw new Error('pow: bad bits')
  const out = b4a.alloc(32)
  const nonce = b4a.alloc(NONCE_BYTES)
  const nonces = []
  let tries = 0
  for (let i = 0; i < units; i++) {
    const input = unitInput(key, units, i, prefix)
    sodium.randombytes_buf(nonce)
    while (unitBits(input, nonce, out) < bits) {
      sodium.sodium_increment(nonce)
      if (++tries % YIELD_EVERY === 0) {
        await new Promise(resolve => setTimeout(resolve, 0))
        throwIfAborted(signal)
      }
    }
    nonces.push(b4a.toString(nonce, 'hex'))
  }
  return nonces
}

function check (pow, key, units, bits, prefix, version) {
  if (!pow || typeof pow !== 'object' || pow.v !== version) throw new Error('pow: missing')
  if (!Number.isInteger(pow.bits) || pow.bits < bits || pow.bits > MAX_BITS) throw new Error('pow: too weak')
  if (!Array.isArray(pow.nonces) || pow.nonces.length !== units) throw new Error('pow: wrong unit count')
  const out = b4a.alloc(32)
  for (let i = 0; i < units; i++) {
    const hex = pow.nonces[i]
    if (typeof hex !== 'string' || !HEX_NONCE.test(hex)) throw new Error('pow: bad nonce')
    if (unitBits(unitInput(key, units, i, prefix), b4a.from(hex, 'hex'), out) < pow.bits) throw new Error('pow: invalid')
  }
  return units
}

/**
 * Stamp a hold (client side), for the period of the hold's signed `ts`.
 * Yields to the event loop now and then, so a worker stays responsive while
 * it works.
 * @param {{ core: string|Buffer, budget: number, ts: number }} hold
 * @param {{ bits?: number, signal?: AbortSignal }} [opts] an aborted `signal`
 *   stops the work and rejects with an AbortError
 */
async function stampHold ({ core, budget, ts }, { bits = DEFAULT_BITS, signal } = {}) {
  if (!Number.isInteger(bits) || bits < 0 || bits > MAX_BITS) throw new Error('pow: bad bits')
  if (!Number.isSafeInteger(ts)) throw new Error('pow: the hold\'s ts is required')
  checkSignal(signal)
  throwIfAborted(signal)
  const period = holdPeriod(ts)
  const nonces = await work(holdKey(core, period), unitsFor(budget), bits, PREFIX, signal)
  return { v: HOLD_VERSION, bits, period, nonces }
}

/**
 * Check a hold's stamp (server side). Throws unless `pow` covers `budget` for
 * `core` in the period of the hold's `ts`, with at least `bits` zero bits per
 * unit. Call it with a `ts` verifyHold accepted.
 * @param {any} pow the request's `pow` field
 * @param {{ core: string, budget: number, bits: number, ts: number }} need
 */
function verifyHoldStamp (pow, { core, budget, bits, ts }) {
  const period = holdPeriod(ts)
  if (pow && typeof pow === 'object' && pow.v === HOLD_VERSION && pow.period !== period) throw new Error('pow: wrong period')
  return check(pow, holdKey(core, period), unitsFor(budget), bits, PREFIX, HOLD_VERSION)
}

/** Units of work for a sealed deposit of `bytes`. */
function depositUnits (bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_BOX_BYTES) throw new Error('pow: bad deposit size')
  return Math.ceil(bytes / DEPOSIT_UNIT)
}

function depositKey (to, box) {
  if (!b4a.isBuffer(box)) throw new Error('pow: box must be bytes')
  return hash([toKey(typeof to === 'string' ? b4a.from(to, 'hex') : to, 'mailbox tag'), box])
}

/**
 * Stamp a sealed mailbox deposit (client side): the SealedMailbox `stamp`
 * seam, `stamp(box, to)`.
 * @param {Buffer} box the sealed box, as deposited
 * @param {string|Buffer} to the recipient tag it is filed under
 * @param {{ bits?: number, signal?: AbortSignal }} [opts] an aborted `signal`
 *   stops the work and rejects with an AbortError
 */
async function stampDeposit (box, to, { bits = DEPOSIT_BITS, signal } = {}) {
  checkSignal(signal)
  throwIfAborted(signal)
  return { v: VERSION, bits, nonces: await work(depositKey(to, box), depositUnits(box.byteLength), bits, DEPOSIT_PREFIX, signal) }
}

/**
 * Check a deposit's stamp (server side, M7). Throws unless `pow` covers this
 * box filed under this tag with at least `bits` zero bits per unit.
 */
function verifyDepositStamp (pow, { to, box, bits }) {
  return check(pow, depositKey(to, box), depositUnits(box.byteLength), bits, DEPOSIT_PREFIX, VERSION)
}

module.exports = {
  VERSION,
  HOLD_VERSION,
  DEFAULT_BITS,
  MAX_BITS,
  MAX_UNITS,
  DEPOSIT_BITS,
  DEPOSIT_UNIT,
  unitsFor,
  leadingZeroBits,
  stampHold,
  verifyHoldStamp,
  depositUnits,
  stampDeposit,
  verifyDepositStamp
}
