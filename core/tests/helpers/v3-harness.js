'use strict'

/**
 * Test harness for protocol v3: a local HyperDHT testnet (never the live
 * network), an in-memory v3 mailbox server, and messengers with their own
 * Corestore in a temp dir. Everything started here is stopped by `teardown`.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const createTestnet = require('hyperdht/testnet')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const { Messenger, MemoryKV } = require('../../lib/v3')
const { FakeMailboxServer } = require('./v3-mailbox-server')
const { FakeBlindPeer } = require('./v3-blind-peer')
const { sharedDhtSwarmFactory } = require('../../lib/v3/swarm-factory')

// Delivery timings compressed for tests: the 30 s check, the start-up grace
// and the ack jitter are the same code paths, only shorter.
const FAST = Object.freeze({
  delivery: { checkMs: 1500, resumeDelayMs: 800, tickMs: 200, linkLingerMs: 500 },
  catchUp: { appearMs: 1500, settleMs: 8000, gapMinMs: 50, gapMaxMs: 300 },
  rekey: { graceMs: 300, resendMinMs: 1000, resendMaxMs: 4000, retryMs: 500 },
  media: { checkMs: 1500, tickMs: 200, resumeDelayMs: 800, directMs: 1500, appearMs: 1500, settleMs: 8000 },
  // Group links are read on their own schedule (link-schedule.js). Tests read
  // them with links._readAllNow(), or drive the schedule with their own timers.
  links: { readMinMs: 60 * 60 * 1000, readMaxMs: 60 * 60 * 1000 },
  ackDelay: () => 50 + Math.floor(Math.random() * 400)
})

/**
 * Real timers that know which timeouts are still pending: `pending()`
 * resolves once every timeout pending at the call has run or been cleared.
 */
function trackedTimers () {
  const live = new Map() // handle -> { done, settle }
  return {
    setTimeout (fn, ms, ...args) {
      let settle
      const done = new Promise(resolve => { settle = resolve })
      const handle = setTimeout(() => {
        live.delete(handle)
        try { fn(...args) } finally { settle() }
      }, ms)
      live.set(handle, { done, settle })
      return handle
    },
    clearTimeout (handle) {
      clearTimeout(handle)
      const entry = live.get(handle)
      if (!entry) return
      live.delete(handle)
      entry.settle()
    },
    setInterval,
    clearInterval,
    pending () {
      return Promise.all([...live.values()].map(entry => entry.done))
    }
  }
}

async function createHarness ({ size = 3, blindPeer = false } = {}) {
  const testnet = await createTestnet(size)
  const cleanups = []
  const server = new FakeMailboxServer()
  const blind = blindPeer ? new FakeBlindPeer() : null

  const dirs = new Set()

  /**
   * A messenger on the testnet. Pass `dir`, `identity` and `kv` of a stopped
   * peer to restart it with its storage.
   */
  async function createPeer (opts = {}) {
    const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-v3-'))
    dirs.add(dir)
    const store = new Corestore(dir)
    const dht = testnet.createNode()
    const identity = opts.identity || crypto.keyPair()
    const timers = opts.timers || trackedTimers()
    const messenger = new Messenger({
      identity,
      store,
      kv: opts.kv || new MemoryKV(),
      createSwarm: opts.createSwarm || sharedDhtSwarmFactory(dht),
      mailbox: opts.mailbox === undefined ? server.transport() : opts.mailbox,
      now: opts.now,
      timers,
      random: opts.random,
      hooks: opts.hooks,
      acceptInvite: opts.acceptInvite,
      push: opts.push,
      purgeCore: opts.purgeCore,
      media: opts.media,
      blindPeer: opts.blindPeer === undefined ? (blind ? blind.transport() : null) : opts.blindPeer,
      options: opts.options || FAST
    })
    let stopped = false
    const peer = {
      identity,
      hex: b4a.toString(identity.publicKey, 'hex'),
      messenger,
      store,
      dht,
      dir,
      kv: messenger.kv,
      async stop () {
        if (stopped) return
        stopped = true
        await messenger.close()
        await store.close()
        await dht.destroy()
      }
    }
    cleanups.push(() => peer.stop())
    await messenger.ready()
    // The timeouts ready() set; for a new peer, delivery's resume and the
    // start-up catch-up.
    const startup = timers.pending ? timers.pending() : Promise.resolve()
    peer.started = () => startup
    return peer
  }

  async function teardown () {
    for (const fn of cleanups.reverse()) await fn().catch(() => {})
    await testnet.destroy()
    if (blind) await blind.close()
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  }

  return { testnet, server, blind, createPeer, teardown }
}

/** Resolve when `fn()` is truthy; reject after `timeout` ms. */
async function until (fn, { timeout = 20000, interval = 50, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, interval))
  }
  throw new Error('timed out waiting for ' + what)
}

/** Collect a messenger's 'message' events. */
function inbox (messenger) {
  const messages = []
  messenger.on('message', (m) => messages.push(m))
  return messages
}

module.exports = { createHarness, FakeMailboxServer, FakeBlindPeer, FAST, until, inbox }
