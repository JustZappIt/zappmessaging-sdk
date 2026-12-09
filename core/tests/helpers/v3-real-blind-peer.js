'use strict'

/**
 * The real v3 blind peer in-process: blind-peer 3.12.2 from server/ with the
 * launcher's inert wakeup, the M8 API attached, its HTTP listener on an
 * ephemeral loopback port, and Noise links over blind-peer-net's in-memory
 * network. Only the DHT is faked.
 *
 * transport() is exactly the seam M4b's BlindPeerClient takes:
 *   post(path, body)   real HTTP to the API (err.status on refusal)
 *   connect({keyPair}) a Noise link; addCore(key) is blind-peering's
 *                      `add-core` RPC, so a refusal comes back as an error
 *   stamp({core, budget}) the shared proof of work at the server's bits
 *
 * `clock.offset` moves the API's clock, so tests can skip 30 days in a line.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const c = require('compact-encoding')
const { Network, fromServer, startBlindPeer } = require('./blind-peer-net')
const { createBlindPeer } = require('../../../server/blind-peer-relay')
const { attachBlindApi } = require('../../../server/blind-api')
const { stampHold } = require('../../lib/v3/pow')

const ProtomuxRPC = fromServer('protomux-rpc')
const { AddCoreEncoding } = fromServer('blind-peer-encodings')

/**
 * @param {object} t node:test context (teardown is registered on it)
 * @param {object} [opts]
 * @param {object} [opts.api] API config overrides (powBits defaults to 4 here)
 * @param {Function} [opts.beforeAttach] runs on the bare blind peer first
 */
async function startRealBlindPeer (t, opts = {}) {
  const network = opts.network || new Network()
  if (!opts.network) t.after(() => network.destroy())
  const blindPeer = await startBlindPeer(t, network, createBlindPeer, opts.blindPeer || {})
  // What was on the blind peer before M8 was deployed.
  if (opts.beforeAttach) await opts.beforeAttach({ network, blindPeer })
  // Real time plus `offset`: tests move the server's clock forward.
  const clock = { offset: 0, now: () => Date.now() + clock.offset }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-blind-api-'))
  const lines = []
  const api = await attachBlindApi(blindPeer, {
    powBits: 4,
    corsOrigins: ['https://app.example'],
    v2SweepFrom: null,
    ...opts.api,
    directory: dir,
    timers: false,
    now: () => clock.now(),
    log: line => lines.push(line)
  })
  const address = await api.listenHttp(0, '127.0.0.1')
  const base = 'http://127.0.0.1:' + address.port + '/'
  t.after(async () => {
    await api.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const links = []
  const requests = []

  async function post (route, body, headers = {}) {
    const response = await fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body)
    })
    const json = await response.json().catch(() => null)
    requests.push({ route, status: response.status, request: typeof body === 'string' ? null : body, body: json })
    if (!response.ok) {
      const err = new Error((json && json.error) || 'HTTP ' + response.status)
      err.status = response.status
      err.body = json
      throw err
    }
    return json
  }

  async function connect ({ keyPair, host }) {
    const stream = network.connect(blindPeer.swarm.keyPair.publicKey, keyPair, { host })
    const rpc = new ProtomuxRPC(stream, { id: blindPeer.swarm.keyPair.publicKey, valueEncoding: c.none })
    await stream.opened
    const link = { publicKey: b4a.toString(keyPair.publicKey, 'hex'), cores: [] }
    links.push(link)
    return {
      stream,
      async addCore (key) {
        link.cores.push(b4a.toString(key, 'hex'))
        return rpc.request('add-core', { key, referrer: null, priority: 0, announce: false }, AddCoreEncoding)
      },
      async close () {
        stream.destroy()
      }
    }
  }

  function transport ({ host } = {}) {
    return {
      publicKey: blindPeer.swarm.keyPair.publicKey,
      post: (route, body) => post(route, body),
      connect: ({ keyPair }) => connect({ keyPair, host }),
      stamp: ({ core, budget }) => stampHold({ core, budget }, { bits: api.config.powBits })
    }
  }

  /** Blocks of `coreHex` the blind peer still stores. */
  async function storedBlocks (coreHex) {
    const record = await blindPeer.db.getCoreRecord(b4a.from(coreHex, 'hex'))
    if (!record) return 0
    const core = blindPeer.store.get({ key: b4a.from(coreHex, 'hex') })
    await core.ready()
    try {
      let n = 0
      for (let i = 0; i < core.length; i++) if (await core.has(i)) n++
      return n
    } finally {
      await core.close()
    }
  }

  return { network, blindPeer, api, dir, clock, base, post, connect, transport, links, requests, lines, storedBlocks }
}

module.exports = { startRealBlindPeer }
