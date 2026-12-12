'use strict'

/**
 * The v3 blind-peer API (v4 plan, PR M8): `hold` and `ack` over HTTPS, the
 * registration gate, retention and abuse controls, attached to the running
 * blind peer; and M9's signed history listing (history.js).
 *
 *   const api = await attachBlindApi(blindPeer, { directory, ...config })
 *   await api.listenHttp()          // loopback; Caddy in front
 *   ...
 *   await api.close()
 *
 * Attach after blindPeer.ready() and before blindPeer.listen(), like the
 * other modules: the gate must be in place before the first registration.
 * See config.js for every option and its default.
 */

const path = require('path')
const { resolve } = require('./config')
const { BlindApiState } = require('./state')
const { GrowthBuffer } = require('./arrivals')
const { KeyedMutex } = require('./limits')
const { Metrics } = require('./metrics')
const { attachPeer } = require('./peer')
const { HoldService } = require('./holds')
const { Retention } = require('./retention')
const { Compaction, compactionTargets } = require('./compaction')
const { HistoryService } = require('./history')
const { PATH: HISTORY_PATH } = require('./wire/history')
const { createHttpServer, createRoutes } = require('./http')

const GROWTH_FLUSH_MS = 10 * 1000

/**
 * @param {import('blind-peer')} blindPeer ready, not yet listening
 * @param {object} [opts] config overrides, plus:
 * @param {string} [opts.directory] where the API's RocksDB lives
 * @param {() => number} [opts.now] clock, for tests
 * @param {(line: string) => void} [opts.log] aggregate lines only
 * @param {boolean} [opts.timers] start the sweep and flush timers (default true)
 */
async function attachBlindApi (blindPeer, opts = {}) {
  if (!blindPeer || !blindPeer.opened || !blindPeer.db) throw new Error('blind api requires a ready blind peer')
  const config = resolve(opts)
  const now = opts.now || Date.now
  const log = opts.log || (() => {})
  const directory = opts.directory || path.join(blindPeer.rocks.path, 'blind-api')

  const state = new BlindApiState(directory)
  await state.ready()
  const metrics = new Metrics()
  const mutex = new KeyedMutex()
  const held = new Map()
  const growth = new GrowthBuffer({ state, mutex, now, intervalMs: config.checkpointIntervalMs, max: config.maxCheckpoints })
  let holds = null
  const peer = attachPeer(blindPeer, {
    config,
    held,
    state,
    growth,
    metrics,
    now,
    onHeldEvicted: core => holds.evicted(core).catch(() => metrics.inc('evictionErrors'))
  })
  holds = new HoldService({ state, peer, held, mutex, growth, config, metrics, now, log })
  await holds.load()
  const targets = compactionTargets(blindPeer, state)
  if (config.compactIntervalMs && targets.length < 3) log('compaction: rocksdb-native lacks compact(), ' + (3 - targets.length) + ' database(s) skipped')
  const compaction = new Compaction({ targets, state, intervalMs: config.compactIntervalMs, metrics, now, log })
  const retention = new Retention({ blindPeer, state, peer, holds, growth, mutex, compaction, config, metrics, now, log })
  await retention.markDeploy()

  const history = new HistoryService({ blindPeer, held, config, metrics, now })
  const routes = createRoutes(holds)
  routes.set('/' + HISTORY_PATH, body => history.list(body))
  let server = null
  const timers = []
  if (opts.timers !== false) {
    retention.start()
    const flush = setInterval(() => growth.flush().catch(() => metrics.inc('flushErrors')), GROWTH_FLUSH_MS)
    const report = setInterval(logMetrics, config.metricsIntervalMs)
    for (const t of [flush, report]) {
      if (t.unref) t.unref()
      timers.push(t)
    }
  }

  // heldCores is every hold; heldText and heldMedia are each quota's count,
  // and the *Percent gauges what O2's dashboard alerts on (heldAlertPercent).
  function snapshot () {
    metrics.set('heldCores', held.size)
    for (const kind of ['text', 'media']) {
      const name = kind === 'text' ? 'Text' : 'Media'
      const quota = holds.quota(kind)
      metrics.set('held' + name, holds.counts[kind])
      metrics.set('held' + name + 'Percent', quota > 0 ? Math.floor(holds.counts[kind] * 100 / quota) : 100)
    }
    return metrics.snapshot()
  }

  /** One aggregate line: counts and gauges, never a key, address or body. */
  function logMetrics () {
    log('blind api metrics ' + JSON.stringify(snapshot()))
  }

  let closing = null
  return {
    config,
    routes,
    holds,
    history,
    peer,
    retention,
    compaction,
    state,
    metrics: snapshot,
    logMetrics,
    sweep: () => retention.sweep(),
    flush: () => growth.flush(),
    listenHttp (port = config.httpPort, host = config.httpHost) {
      if (server) throw new Error('blind api HTTP server already started')
      server = createHttpServer({ routes, config, metrics, now })
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          resolve(server.address())
        })
      })
    },
    httpAddress () {
      return server ? server.address() : null
    },
    close () {
      if (!closing) closing = close()
      return closing
    }
  }

  async function close () {
    for (const t of timers) clearInterval(t)
    if (server) {
      const s = server
      server = null
      s.closeAllConnections()
      await new Promise(resolve => s.close(resolve))
    }
    await retention.close()
    peer.close()
    await growth.flush().catch(() => {})
    while (mutex.size) await Promise.all([...mutex.tails.values()])
    await state.close()
  }
}

module.exports = { attachBlindApi }
