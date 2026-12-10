'use strict'

/**
 * The Web Push sender (plan e, j): runs on the owner's Orange Pi, reached only
 * through the WireGuard tunnel from the relay box (README.md).
 *
 *   node server/push/index.js        with the environment of deploy/push.env.example
 *
 * createPushServer() wires the parts for tests and for the entry point:
 * store (subscriptions, retention), limits, sender (outbound pushes), service
 * (the API's logic) and the HTTP listener. Logs are aggregate lines only.
 */

const { makeConfig, fromEnv } = require('./config')
const { Metrics } = require('./metrics')
const { SubscriptionStore } = require('./store')
const { Limits } = require('./limits')
const { Sender } = require('./sender')
const { PushService } = require('./service')
const { createHttpServer } = require('./http')
const { VapidKey, VapidKeys } = require('./vapid')

/**
 * @param {Object} o
 * @param {Object} o.config        makeConfig() overrides, or a made config
 * @param {VapidKeys} [o.keys]     defaults to the configured key files
 * @param {Function} [o.transport] the outbound push request (tests pass a fake push service)
 * @param {Function} [o.now]
 * @param {(line: string) => void} [o.log]
 * @param {{setTimeout: Function, clearTimeout: Function}} [o.timers] the sender's (tests)
 */
function createPushServer ({ config: overrides = {}, keys = null, transport = null, now = Date.now, log = () => {}, timers = undefined } = {}) {
  const config = Object.isFrozen(overrides) ? overrides : makeConfig(overrides)
  if (!keys) {
    keys = new VapidKeys({
      current: VapidKey.fromFile(config.vapidKeyFile),
      previous: config.vapidPreviousKeyFile ? VapidKey.fromFile(config.vapidPreviousKeyFile) : null
    })
  }
  const metrics = new Metrics()
  const store = new SubscriptionStore({ config, now, metrics })
  const limits = new Limits({ config, now })
  const sender = new Sender({ config, store, keys, metrics, transport, now, timers, onPush: (id, token) => limits.pushed(id, token) })
  const service = new PushService({ config, store, keys, limits, sender, metrics, now })
  const server = createHttpServer({ service, config, limits, metrics })
  let sweepTimer = null
  let reportTimer = null

  function sweep () {
    store.sweep()
    sender.prune()
  }

  function snapshot () {
    metrics.set('subscriptions', store.size)
    metrics.set('revocations', store.revocations)
    metrics.set('queued', sender.queue.length)
    return metrics.snapshot()
  }

  return {
    config,
    keys,
    store,
    limits,
    sender,
    service,
    server,
    metrics: snapshot,
    sweep,
    async listen () {
      store.load()
      sweep()
      sweepTimer = setInterval(sweep, config.sweepIntervalMs)
      sweepTimer.unref()
      if (config.metricsIntervalMs > 0) {
        reportTimer = setInterval(() => log('push metrics ' + JSON.stringify(snapshot())), config.metricsIntervalMs)
        reportTimer.unref()
      }
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => {
          server.off('error', reject)
          resolve()
        })
      })
      return server.address()
    },
    async close () {
      clearInterval(sweepTimer)
      clearInterval(reportTimer)
      const closed = new Promise(resolve => server.close(() => resolve()))
      server.closeAllConnections?.()
      await closed
      sender.close()
      await sender.idle()
      store.close()
    }
  }
}

async function main () {
  const config = fromEnv()
  const push = createPushServer({ config, log: (line) => console.log(line) })
  await push.listen()
  console.log('push sender listening, vapid key ' + push.keys.current.id + (push.keys.previous ? ', previous key loaded' : ''))
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    await push.close()
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

if (require.main === module) {
  main().catch((err) => {
    console.error('push sender failed to start: ' + err.message)
    process.exit(1)
  })
}

module.exports = { createPushServer }
