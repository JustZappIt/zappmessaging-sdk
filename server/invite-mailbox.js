'use strict'

/**
 * The invite mailbox: first contact for someone you share no conversation
 * with yet (v4 plan D1, b3, g, h; PR M7 "Mailbox v3").
 *
 * Two generations share one store and one disk budget (mailbox/store.js):
 * - v1, the shipped phones': signed envelopes filed under the identity key,
 *   over Protomux on the blind peer's Noise connections (the connection key
 *   is the identity) or over HTTPS with signed reads. Unchanged on the wire.
 * - v3, the web's: sealed boxes filed under a hash of the recipient key,
 *   stamped with proof of work, over HTTPS (through Nym) only (mailbox/v3.js).
 *
 * Both: deposits are idempotent (an entry's id is a hash of what was
 * deposited, so a retry stores nothing new, even after an ack); an ack
 * deletes; a daily sweep removes everything 30 days after deposit; per
 * recipient, entries, bytes and deposits per source per day are capped; the
 * store as a whole has a disk budget instead of the old entry ceiling.
 * Logs are one aggregate line an hour and one per sweep: no address,
 * recipient, key or body.
 */

const b4a = require('b4a')
const c = require('compact-encoding')
const crypto = require('crypto')
const ProtomuxRPC = require('protomux-rpc')
const sodium = require('sodium-universal')
const { DEFAULTS, DAY, resolve } = require('./mailbox/config')
const { MailboxStore, MAX_LIST_BYTES } = require('./mailbox/store')
const { NonceTable } = require('./mailbox/nonces')
const v1 = require('./mailbox/v1')
const { Metrics } = require('./blind-api/metrics')

const PROTOCOL = 'zapp-invite-mailbox'
const CHANNEL_ID = b4a.from('zi')
// Signed v1 and v3 reads share one table, v1 and v3 HTTP each under its own
// aggregate limit (600 and 12,000 a minute by default). A nonce is kept for
// two 5-minute windows, and the table outlives any flood those limits let
// through meanwhile ((600 + 12,000) × 10 < 130,000), so a flood can't push
// out a live nonce. It is sized from the configured limits (nonceTableSize).
const MAX_TRACKED_NONCES = 20000
const PRUNE_INTERVAL_MS = 60 * 60 * 1000

/**
 * Serve the mailbox on a blind peer's swarm, and over HTTP for the web and
 * for phones whose network drops UDP. Bind HTTP to loopback and let the TLS
 * terminator publish it.
 * @param {Object} blindPeer ready blind-peer instance (only `swarm` is used)
 * @param {Object} opts config overrides (mailbox/config.js), plus:
 * @param {string} opts.directory absolute path of the store
 * @param {MailboxStore} [opts.store]
 * @param {() => number} [opts.now] clock, for tests
 * @param {(line: string) => void} [opts.log] aggregate lines only
 * @param {boolean} [opts.timers] start the sweep and metrics timers (default true)
 */
function attachInviteMailbox (blindPeer, opts = {}) {
  if (!blindPeer || !blindPeer.swarm) throw new Error('invite mailbox requires a ready blind peer')
  // Loaded here, not at the top: v3 checks pull in the v3 wire (and through
  // it Hypercore), and the v2 tests that use MailboxStore alone run where
  // Hypercore's Bare-only dependencies can't load.
  const { MailboxV3, AUTH_MAX_AGE_MS: V3_AUTH_MAX_AGE_MS } = require('./mailbox/v3')
  const { createMailboxHttp, sourceAddress } = require('./mailbox/http')
  const { aggregateLimiter } = require('./blind-api/http')
  const { ByteMeter } = require('./blind-api/limits')
  const config = resolve(opts)
  const now = opts.now || (() => Date.now())
  const store = opts.store || new MailboxStore({ ...opts, now })
  const log = opts.log || (() => {})
  const metrics = new Metrics()
  // A request is good while its timestamp is within the window either side
  // of now, so one dated ahead stays valid for up to two windows after it is
  // first seen: its nonce must be remembered that long.
  const maxAgeMs = 2 * Math.max(v1.AUTH_MAX_AGE_MS, V3_AUTH_MAX_AGE_MS)
  const nonces = new NonceTable({ maxAgeMs, max: nonceTableSize(config, maxAgeMs), now })
  const v3 = new MailboxV3({ store, config, nonces, metrics, now })
  const salt = crypto.randomBytes(32)
  // M4: Protomux puts are charged per source first, so one host's flood
  // spends its own allowance before it can touch the shared ceiling.
  const putBytes = new ByteMeter({ windowMs: DAY, maxKeys: 50000, now })
  const allowPut = aggregateLimiter(config.protomuxPutsPerMinute, now)
  const rpcs = new Set()
  const timers = []
  let httpServer = null
  let sweeping = null

  function onConnection (connection) {
    const remote = connection.remotePublicKey
    if (!remote || remote.byteLength !== sodium.crypto_sign_PUBLICKEYBYTES) return
    const identity = b4a.toString(remote, 'hex')
    const host = (connection.rawStream && connection.rawStream.remoteHost) || identity
    const source = crypto.createHmac('sha256', salt).update(sourceAddress(host)).digest('hex').slice(0, 16)

    let rpc
    try {
      rpc = new ProtomuxRPC(connection, { protocol: PROTOCOL, id: CHANNEL_ID, valueEncoding: c.string })
    } catch (_) {
      return
    }
    rpcs.add(rpc)
    const forget = () => rpcs.delete(rpc)
    rpc.once('close', forget)
    rpc.once('destroy', forget)

    // The Noise connection already proves who the caller is, so put binds the
    // envelope to it and list/ack need no further authentication.
    respond(rpc, 'put', c.none, (request) => {
      const recipient = v1.readRecipient(request)
      const envelope = v1.readEnvelope(request)
      // Every attempt is charged, refused ones too: hammering spends only
      // the hammering source's own allowance.
      if (putBytes.add(source, Buffer.byteLength(envelope)) > config.protomuxDailyBytesPerSource) {
        metrics.inc('v1.putDaily')
        throw new Error('invite mailbox daily bytes exceeded')
      }
      if (!allowPut()) {
        metrics.inc('v1.putLimited')
        throw new Error('invite mailbox rate limited')
      }
      store.put(recipient, envelope, identity, source)
      metrics.inc('v1.stored')
    })
    respond(rpc, 'list', c.string, () => JSON.stringify(store.list(identity)))
    respond(rpc, 'ack', c.none, (request) => {
      metrics.inc('v1.acked', store.ack(identity, v1.readIds(request)))
    })
  }

  function snapshot () {
    for (const [name, value] of Object.entries(store.stats())) metrics.set(name, value)
    metrics.set('v1.putSources', putBytes.size)
    return metrics.snapshot()
  }

  /** Hashed addresses go once they hold nothing: the store's, and the put meter's after its window. */
  function prune () {
    store.prune()
    for (const key of [...putBytes.entries.keys()]) if (putBytes.get(key) === 0) putBytes.delete(key)
  }

  /** One aggregate line: counts and gauges, never a key, address or body. */
  function logMetrics () {
    log('invite mailbox metrics ' + JSON.stringify(snapshot()))
  }

  function sweep () {
    if (!sweeping) {
      sweeping = store.sweep().then(result => {
        metrics.inc('sweep.runs')
        metrics.inc('sweep.removed', result.removed)
        log('invite mailbox sweep ' + JSON.stringify(result))
        return result
      }).finally(() => { sweeping = null })
    }
    return sweeping
  }

  blindPeer.swarm.on('connection', onConnection)
  if (opts.timers !== false) {
    // The first sweep runs at start: what aged out while the process was
    // down goes now, not a day later.
    sweep().catch(() => metrics.inc('sweep.errors'))
    const daily = setInterval(() => sweep().catch(() => metrics.inc('sweep.errors')), config.sweepIntervalMs)
    const report = setInterval(logMetrics, config.metricsIntervalMs)
    // Depositor bookkeeping (hashed addresses) goes within an hour of its
    // entry's 30 days, daily-cap buckets within an hour of their day, and
    // the put meter's within an hour of its window.
    const pruning = setInterval(prune, PRUNE_INTERVAL_MS)
    for (const t of [daily, report, pruning]) {
      if (t.unref) t.unref()
      timers.push(t)
    }
  }

  return {
    store,
    config,
    v3,
    metrics: snapshot,
    logMetrics,
    sweep,
    prune,
    listenHttp (port = config.httpPort, host = config.httpHost) {
      if (httpServer) throw new Error('invite mailbox HTTP server already started')
      httpServer = createMailboxHttp({ config, store, v3, nonces, metrics, now })
      const server = httpServer
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          resolve(server.address())
        })
      })
    },
    /** The bound address, so a log line reports what is listening rather than what was asked for. */
    httpAddress () {
      return httpServer ? httpServer.address() : null
    },
    async close () {
      for (const t of timers) clearInterval(t)
      timers.length = 0
      blindPeer.swarm.removeListener('connection', onConnection)
      for (const rpc of rpcs) {
        try { rpc.destroy() } catch (_) {}
      }
      rpcs.clear()
      nonces.clear()
      store.close()
      if (sweeping) await sweeping.catch(() => {})
      if (httpServer) {
        const server = httpServer
        httpServer = null
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    }
  }
}

/** Every signed read the HTTP limits let through while a nonce is kept, and some. */
function nonceTableSize (config, maxAgeMs) {
  const perWindow = Math.ceil(maxAgeMs / 60000) * (config.maxHttpRequestsPerMinute + config.maxV3RequestsPerMinute)
  return Math.max(MAX_TRACKED_NONCES, perWindow + 4000)
}

function respond (rpc, method, responseEncoding, handler) {
  rpc.respond(method, { requestEncoding: c.string, responseEncoding }, (raw) => (
    handler(raw ? JSON.parse(raw) : {})
  ))
}

module.exports = {
  attachInviteMailbox,
  nonceTableSize,
  MailboxStore,
  DEFAULTS,
  MAX_ENVELOPE_BYTES: v1.MAX_ENVELOPE_BYTES,
  MAX_LIST_BYTES
}
