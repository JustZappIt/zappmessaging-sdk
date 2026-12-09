'use strict'

/**
 * A real blind-peer server (server/node_modules, the package that is deployed)
 * on an in-memory network of real Noise streams. Only the DHT is faked: every
 * connect() is routed to whoever serves that public key.
 *
 * Fails rather than skips without the server dependencies, since `npm test`
 * is the only gate.
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const EventEmitter = require('node:events')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const NoiseSecretStream = require('@hyperswarm/secret-stream')
const { Duplex } = require('streamx')

const SERVER_DIR = path.join(__dirname, '../../../server')

function fromServer (name) {
  try {
    return require(require.resolve(name, { paths: [SERVER_DIR] }))
  } catch (_) {
    throw new Error('blind-peer tests need the server dependencies: cd server && npm ci')
  }
}

const BlindPeer = fromServer('blind-peer')
const Wakeup = fromServer('protomux-wakeup')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function temporary (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-blind-peer-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function until (condition, ms = 10000) {
  const deadline = Date.now() + ms
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await sleep(20)
  }
}

function duplexPair () {
  const a = new Duplex({ write (data, cb) { b.push(data); cb() }, final (cb) { b.push(null); cb() } })
  const b = new Duplex({ write (data, cb) { a.push(data); cb() }, final (cb) { a.push(null); cb() } })
  return [a, b]
}

class Network {
  constructor () {
    this.servers = new Map()
    this.streams = new Set()
  }

  serve (keyPair, onconnection) {
    this.servers.set(b4a.toString(keyPair.publicKey, 'hex'), { keyPair, onconnection })
  }

  /** `host` is what the server sees as the remote address (rawStream.remoteHost). */
  connect (remotePublicKey, keyPair, { host } = {}) {
    const [a, b] = duplexPair()
    if (host) b.remoteHost = host
    const client = new NoiseSecretStream(true, a, { keyPair })
    this.streams.add(client)
    client.on('error', () => {})
    client.on('close', () => this.streams.delete(client))
    const server = this.servers.get(b4a.toString(remotePublicKey, 'hex'))
    if (!server) {
      setImmediate(() => client.destroy(new Error('peer not found')))
      return client
    }
    const remote = new NoiseSecretStream(false, b, { keyPair: server.keyPair })
    remote.on('error', () => {})
    setImmediate(() => server.onconnection(remote))
    return client
  }

  // The shape blind-peering and protomux-rpc-client read from a HyperDHT.
  dht (keyPair, { host } = {}) {
    const dht = new EventEmitter()
    dht.destroyed = false
    dht.defaultKeyPair = keyPair
    dht.connect = (remotePublicKey, opts = {}) => this.connect(remotePublicKey, opts.keyPair || keyPair, { host })
    return dht
  }

  destroy () {
    for (const stream of this.streams) stream.destroy()
  }
}

class FakeSwarm extends EventEmitter {
  constructor (network) {
    super()
    this.keyPair = crypto.keyPair()
    this.dht = network.dht(this.keyPair)
  }

  join () { return { flushed: async () => {}, destroy: async () => {} } }
  leave () {}
  listen () {}
  async destroy () {}
}

/**
 * @param {object} t node:test context
 * @param {Network} network
 * @param {(storage: string, opts: object) => object} construct makes the blind peer
 * @param {object} [opts] extra blind-peer options
 */
async function startBlindPeer (t, network, construct, opts = {}) {
  const swarm = new FakeSwarm(network)
  const blindPeer = construct(temporary(t), { swarm, ...opts })
  blindPeer.on('flush-error', error => { throw error })
  await blindPeer.ready()
  network.serve(swarm.keyPair, conn => blindPeer._onconnection(conn))
  t.after(() => blindPeer.close())
  return blindPeer
}

/**
 * A raw Noise connection to the blind peer.
 */
function dial (t, network, blindPeer, keyPair = crypto.keyPair()) {
  const stream = network.connect(blindPeer.swarm.keyPair.publicKey, keyPair)
  t.after(() => stream.destroy())
  return stream
}

/**
 * A client that speaks wakeup, the way anyone with the open-source client can.
 * `seen` counts what the relay sent it; `wakeup.stats` counts wire messages.
 */
function wakeupSpeaker (t) {
  const seen = { announced: [], peers: 0, offered: 0 }
  const handlers = {
    active: true,
    onpeeradd () { seen.peers++ },
    onannounce (wakeup) { seen.announced.push(...wakeup) }
  }
  // A relay that opens a topic on this connection unasked lands here; join it
  // with the capability that topic needs, which anyone can compute.
  const capabilities = new Map()
  const wakeup = new Wakeup((discoveryKey) => {
    seen.offered++
    const capability = capabilities.get(b4a.toString(discoveryKey, 'hex'))
    if (capability) wakeup.session(capability, handlers)
  })
  t.after(() => wakeup.destroy())
  return {
    wakeup,
    seen,
    attach (stream) { wakeup.addStream(stream) },
    // Answer a topic for this identity only if the relay opens it first.
    acceptOffersFor (identityKey) {
      capabilities.set(b4a.toString(crypto.discoveryKey(identityKey), 'hex'), identityKey)
    },
    // Open the topic ourselves: the stranger's probe, or the owner's own view.
    open (identityKey) { wakeup.session(identityKey, handlers) },
    announcedKeys () { return seen.announced.map(entry => b4a.toString(entry.key, 'hex')) }
  }
}

module.exports = {
  BlindPeer,
  Wakeup,
  Network,
  fromServer,
  sleep,
  temporary,
  until,
  startBlindPeer,
  dial,
  wakeupSpeaker
}
