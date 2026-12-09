'use strict'

/**
 * Proof of work for a v3 blind-peer `hold` (plan g, F6). It scales with the
 * bytes the writer declares: one unit of work per started BUDGET_UNIT (1 MiB)
 * of the hold's `budget`, so about 0.25 s covers the first MiB and each
 * further MiB costs the same again, up to the 50 MiB budget cap.
 *
 *   units = max(1, ceil(budget / BUDGET_UNIT))
 *   h_i   = BLAKE2b-256("zapp-hold-pow:v1" ‖ core(32) ‖ uint32BE(units)
 *                       ‖ uint32BE(i) ‖ nonce_i(8))           for i < units
 *   valid when every h_i starts with at least `bits` zero bits
 *
 *   pow = { v: 1, bits, nonces: [hex(nonce_i) …] }
 *
 * The stamp binds the core key and the budget only, not `seq` or `ts`, so the
 * server checks it with no state, and a writer can reuse one for every later
 * hold of the same core at the same budget (a membership change costs no new
 * work). Each new core key, and each larger budget, costs fresh work: that is
 * what makes filling the blind peer with junk cores expensive. The client is
 * the hold.js `stamp` seam (BlindPeerClient); the server is M8
 * (server/blind-api), which uses this same file.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { writeUintBE, toKey } = require('./kdf')
const { BUDGET_UNIT, MAX_BUDGET } = require('./hold')

const VERSION = 1
const PREFIX = b4a.from('zapp-hold-pow:v1')
// About 0.25 s per unit in a browser worker at ~1M BLAKE2b/s (UNVERIFIED on
// low-end phones; the server's required bits are configurable).
const DEFAULT_BITS = 18
const MAX_BITS = 32
const NONCE_BYTES = 8
const MAX_UNITS = Math.ceil(MAX_BUDGET / BUDGET_UNIT)
const HEX_NONCE = /^[0-9a-f]{16}$/
const YIELD_EVERY = 16384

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
function unitInput (coreKey, units, i) {
  const input = b4a.alloc(PREFIX.byteLength + 32 + 4 + 4 + NONCE_BYTES)
  input.set(PREFIX, 0)
  input.set(toKey(coreKey, 'core key'), PREFIX.byteLength)
  writeUintBE(input, units, PREFIX.byteLength + 32, 4)
  writeUintBE(input, i, PREFIX.byteLength + 36, 4)
  return input
}

function unitBits (input, nonce, out) {
  input.set(nonce, input.byteLength - NONCE_BYTES)
  sodium.crypto_generichash(out, input)
  return leadingZeroBits(out)
}

/**
 * Stamp a hold (client side). Yields to the event loop now and then, so a
 * worker stays responsive while it works.
 * @param {{ core: string|Buffer, budget: number }} hold
 * @param {{ bits?: number }} [opts]
 */
async function stampHold ({ core, budget }, { bits = DEFAULT_BITS } = {}) {
  if (!Number.isInteger(bits) || bits < 0 || bits > MAX_BITS) throw new Error('pow: bad bits')
  const coreKey = typeof core === 'string' ? b4a.from(core, 'hex') : core
  const units = unitsFor(budget)
  const out = b4a.alloc(32)
  const nonce = b4a.alloc(NONCE_BYTES)
  const nonces = []
  let tries = 0
  for (let i = 0; i < units; i++) {
    const input = unitInput(coreKey, units, i)
    sodium.randombytes_buf(nonce)
    while (unitBits(input, nonce, out) < bits) {
      sodium.sodium_increment(nonce)
      if (++tries % YIELD_EVERY === 0) await new Promise(resolve => setTimeout(resolve, 0))
    }
    nonces.push(b4a.toString(nonce, 'hex'))
  }
  return { v: VERSION, bits, nonces }
}

/**
 * Check a hold's stamp (server side). Throws unless `pow` covers `budget` for
 * `core` with at least `bits` zero bits per unit.
 * @param {any} pow the request's `pow` field
 * @param {{ core: string, budget: number, bits: number }} need
 */
function verifyHoldStamp (pow, { core, budget, bits }) {
  if (!pow || typeof pow !== 'object' || pow.v !== VERSION) throw new Error('pow: missing')
  if (!Number.isInteger(pow.bits) || pow.bits < bits || pow.bits > MAX_BITS) throw new Error('pow: too weak')
  const units = unitsFor(budget)
  if (!Array.isArray(pow.nonces) || pow.nonces.length !== units) throw new Error('pow: wrong unit count')
  const coreKey = b4a.from(core, 'hex')
  const out = b4a.alloc(32)
  for (let i = 0; i < units; i++) {
    const hex = pow.nonces[i]
    if (typeof hex !== 'string' || !HEX_NONCE.test(hex)) throw new Error('pow: bad nonce')
    if (unitBits(unitInput(coreKey, units, i), b4a.from(hex, 'hex'), out) < pow.bits) throw new Error('pow: invalid')
  }
  return units
}

module.exports = { VERSION, DEFAULT_BITS, MAX_BITS, MAX_UNITS, unitsFor, leadingZeroBits, stampHold, verifyHoldStamp }
