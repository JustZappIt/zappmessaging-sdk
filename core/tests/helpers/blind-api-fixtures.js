'use strict'

/**
 * Shared pieces for the M8 tests: v3 writer cores with signed, stamped
 * holds; uploads over the real link; phones on the shipped blind-peering
 * client; and what the blind peer still stores.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const BlindPeering = require('blind-peering')
const hold = require('../../lib/v3/hold')
const { tokenHash } = require('../../lib/v3/ack-tokens')
const { stampHold } = require('../../lib/v3/pow')
const { until } = require('./blind-peer-net')

const DAY = 24 * 60 * 60 * 1000
const hex = b => b4a.toString(b, 'hex')

function tempStore (t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const store = new Corestore(dir)
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  return store
}

/** A v3-shaped writer core (quorum 1, one ed25519 signer) with `blocks` blocks. */
async function writerCore (t, blocks = 3, size = 100) {
  const store = tempStore(t, 'zapp-m8-w-')
  const core = store.get({ name: 'writer' })
  await core.ready()
  for (let i = 0; i < blocks; i++) await core.append(crypto.randomBytes(size))
  return { store, core, key: hex(core.key) }
}

/** A signed hold for `core` on the API's clock, stamped unless pow is false. */
async function signed (bp, core, { tokens, start = 0, budget = hold.BUDGET_UNIT, seq, ts, pow = true, kind = 'text' } = {}) {
  const now = bp.clock.now()
  const body = hold.signHold(core.keyPair, { seq: seq ?? now, ts: ts ?? now, start, budget, tokens: tokens.map(t => tokenHash(t)), kind })
  if (pow) body.pow = await stampHold({ core: body.core, budget, ts: body.ts }, { bits: bp.api.config.powBits })
  return body
}

/** Upload `core` over a fresh link, the way delivery.js does. */
async function upload (bp, core, opts = {}) {
  const link = await bp.connect({ keyPair: crypto.keyPair(), ...opts })
  core.replicate(link.stream)
  await link.addCore(core.key)
  return link
}

/** A phone on the shipped blind-peering client; each register() is a fresh connection. */
function phone (t, network, blindPeer, { host } = {}) {
  const store = tempStore(t, 'zapp-m8-phone-')
  const keyPair = crypto.keyPair()
  const peerings = []
  t.after(async () => { for (const p of peerings) await p.close() })
  return {
    store,
    keyPair,
    async register (core, opts = {}) {
      const peering = new BlindPeering(network.dht(keyPair, { host }), store, { keys: [blindPeer.swarm.keyPair.publicKey], pick: 1 })
      peering.keyPair = keyPair
      peerings.push(peering)
      await peering.addCore(core, { priority: 1, announce: false, ...opts })
      return peering
    }
  }
}

async function mirrored (blindPeer, core) {
  await until(async () => {
    await blindPeer.flush()
    const record = await blindPeer.db.getCoreRecord(core.key)
    return record && record.length === core.length && record.bytesAllocated > 0
  })
}

/** Which blocks of `key` the blind peer stores, and the length it knows. */
async function blocksHeld (blindPeer, key) {
  const copy = blindPeer.store.get({ key })
  await copy.ready()
  try {
    const held = []
    for (let i = 0; i < copy.length; i++) if (await copy.has(i)) held.push(i)
    return { length: copy.length, held }
  } finally {
    await copy.close()
  }
}

/**
 * Wait until the API has recorded that blocks below `n` of `key` arrived.
 * What the blind peer stores (hypercore's bitfield) shows a block before the
 * 'download' event the API records arrivals and recent bytes from: hypercore
 * awaits a write in between. Wait for this before moving the clock, or under
 * load a late event lands on the wrong side of the move.
 */
async function arrived (bp, key, n) {
  const core = typeof key === 'string' ? key : hex(key)
  await until(async () => {
    await bp.api.flush()
    const arrivals = await bp.api.state.get('a', core)
    return !!arrivals && arrivals.cp.some(([length]) => length >= n)
  })
}

const ackOf = (core, length, token) => hold.ackBody(core.key, length, token)

/**
 * Move the API's clock forward to `delta` ms from the start of a stamp
 * period (hold.js HOLD_PERIOD_MS) at least one whole period ahead, so any
 * `delta` under a period still moves it forward. Returns that period's
 * index. Relative to the clock, never a fixed date.
 */
function atPeriodEdge (bp, delta = 0) {
  const edge = (hold.holdPeriod(bp.clock.now()) + 2) * hold.HOLD_PERIOD_MS
  bp.clock.offset += edge + delta - bp.clock.now()
  return hold.holdPeriod(edge)
}

module.exports = { DAY, hex, tempStore, writerCore, signed, upload, phone, mirrored, blocksHeld, ackOf, arrived, atPeriodEdge }
