'use strict'

/**
 * pow.js stampDeposit / stampHold take an optional AbortSignal: an abort
 * stops the hashing at the next yield and the stamp rejects with an
 * AbortError; an already-aborted signal rejects before any hashing; no
 * signal (or one that never fires) stamps exactly as before.
 *
 * The hash counter wraps sodium.crypto_generichash, which pow.js looks up on
 * every call. All timing is relative (performance.now deltas).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { performance } = require('node:perf_hooks')
const sodium = require('sodium-universal')
const b4a = require('b4a')
const pow = require('../lib/v3/pow')

const HIGH_BITS = 30 // about 2^30 hashes: never finishes within a test
const ABORT_BOUND_MS = 1000 // one chunk is 16384 hashes, ~10-30 ms
const box = b4a.alloc(1000, 7)
const to = b4a.alloc(32, 1)
const hold = () => ({ core: b4a.alloc(32, 2), budget: 1, ts: 1_000_000 })

let hashes = 0
const realHash = sodium.crypto_generichash
sodium.crypto_generichash = function (...args) {
  hashes++
  return realHash.apply(this, args)
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const stamps = {
  stampDeposit: (opts) => pow.stampDeposit(box, to, opts),
  stampHold: (opts) => pow.stampHold(hold(), opts)
}

// What main (5cb59ea, before signals) stamps at 12 bits from an all-zero start nonce.
const MAIN_AT_12 = {
  stampDeposit: { v: 1, bits: 12, nonces: ['c007000000000000'] },
  stampHold: { v: 2, bits: 12, period: 0, nonces: ['0d03000000000000'] }
}

function isAbort (err) {
  assert.equal(err.name, 'AbortError')
  assert.match(err.message, /^pow: aborted/)
  return true
}

for (const [name, stamp] of Object.entries(stamps)) {
  test(`${name}: an abort mid-work rejects promptly and stops the hashing`, async () => {
    const ac = new AbortController()
    const start = hashes
    const p = stamp({ bits: HIGH_BITS, signal: ac.signal })
    let settled = false
    p.then(() => { settled = true }, () => { settled = true })
    while (hashes - start < 50000) await tick() // let it get past a few yields
    assert.equal(settled, false)

    const t0 = performance.now()
    ac.abort()
    await assert.rejects(Promise.race([
      p,
      sleep(ABORT_BOUND_MS).then(() => { throw new Error('still working after abort') })
    ]), isAbort)
    assert.ok(performance.now() - t0 < ABORT_BOUND_MS)

    const atReject = hashes
    await sleep(100)
    assert.equal(hashes, atReject, 'the work loop kept hashing after the abort')
  })

  test(`${name}: an already-aborted signal rejects without hashing`, async () => {
    const ac = new AbortController()
    ac.abort(new Error('user cancel'))
    const before = hashes
    const err = await stamp({ bits: HIGH_BITS, signal: ac.signal }).catch(e => e)
    isAbort(err)
    assert.equal(err.cause.message, 'user cancel')
    assert.equal(hashes, before)
  })

  test(`${name}: a stamp that completes before the abort is unaffected`, async () => {
    const ac = new AbortController()
    const stamped = await stamp({ bits: 4, signal: ac.signal })
    ac.abort()
    if (name === 'stampDeposit') pow.verifyDepositStamp(stamped, { to, box, bits: 4 })
    else pow.verifyHoldStamp(stamped, { ...hold(), core: b4a.toString(hold().core, 'hex'), bits: 4 })
  })

  test(`${name}: no signal, or one that never fires, stamps exactly as before`, async () => {
    // Pin the random start nonce so both runs walk the same nonces.
    const realRandom = sodium.randombytes_buf
    sodium.randombytes_buf = (buf) => buf.fill(0)
    try {
      const plain = await stamp({ bits: 12 })
      const withSignal = await stamp({ bits: 12, signal: new AbortController().signal })
      assert.deepEqual(plain, MAIN_AT_12[name])
      assert.deepEqual(withSignal, plain)
      if (name === 'stampDeposit') {
        assert.deepEqual(Object.keys(plain), ['v', 'bits', 'nonces'])
        pow.verifyDepositStamp(plain, { to, box, bits: 12 })
      } else {
        assert.deepEqual(Object.keys(plain), ['v', 'bits', 'period', 'nonces'])
        pow.verifyHoldStamp(plain, { ...hold(), core: b4a.toString(hold().core, 'hex'), bits: 12 })
      }
    } finally {
      sodium.randombytes_buf = realRandom
    }
  })

  test(`${name}: a signal that is not an AbortSignal is refused`, async () => {
    await assert.rejects(stamp({ bits: 4, signal: {} }), /pow: bad signal/)
    await assert.rejects(stamp({ bits: 4, signal: 'abort' }), /pow: bad signal/)
  })
}
