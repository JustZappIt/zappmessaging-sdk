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
const { sharedDhtSwarmFactory } = require('../../lib/v3/swarm-factory')

async function createHarness ({ size = 3 } = {}) {
  const testnet = await createTestnet(size)
  const cleanups = []
  const server = new FakeMailboxServer()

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
    const messenger = new Messenger({
      identity,
      store,
      kv: opts.kv || new MemoryKV(),
      createSwarm: opts.createSwarm || sharedDhtSwarmFactory(dht),
      mailbox: opts.mailbox === undefined ? server.transport() : opts.mailbox,
      now: opts.now,
      timers: opts.timers,
      hooks: opts.hooks,
      push: opts.push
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
    return peer
  }

  async function teardown () {
    for (const fn of cleanups.reverse()) await fn().catch(() => {})
    await testnet.destroy()
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  }

  return { testnet, server, createPeer, teardown }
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

module.exports = { createHarness, FakeMailboxServer, until, inbox }
