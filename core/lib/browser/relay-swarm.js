'use strict'

/**
 * The DHT/swarm seam for browsers: a `createSwarm` for the v3 core whose
 * swarms reach the DHT through Zapp's relay (@zapp/dht-relay, the R1 fork),
 * never over UDP.
 *
 *   createSwarm = relaySwarmFactory({ links: () => linkSource, timers, ... })
 *
 * - One link source per swarm. The core opens one swarm per conversation per
 *   day (session.js), so each session gets its own WebSocket to the relay
 *   and the relay can't tie sessions together by connection (plan h, F7).
 *   With W7 the link source is a RelayConnection, which picks the route
 *   (direct wss or the opt-in Nym mixWS) and owns liveness; elsewhere it is
 *   a RelayLinks (relay-links.js).
 * - Resume: each new link gets a fresh relay client (non-custodial: the
 *   session's secret key never leaves this context) and a fresh Hyperswarm
 *   under the same session key pair, which rejoins every topic. Peers
 *   reconnect, the hello runs again, and Hypercore carries on from the
 *   blocks each side already has. When a link goes, its swarm is torn down
 *   with it; the session sees its peers close and waits for the next link.
 * - If the relay refuses to listen on the key (it still holds the key for a
 *   link it hasn't noticed is gone, up to its 45 s silence window), the link
 *   is dropped and retried after a growing delay.
 * - `startDelay()` delays a swarm's first link, for a topic switch over Nym
 *   (plan h: 0-5 min, so the relay can't link the two days by timing).
 *
 * The object returned is the subset of Hyperswarm the core uses: the
 * 'connection' event, join(topic, opts) with flushed() and refresh(),
 * `connections`, and destroy().
 */

const EventEmitter = require('bare-events')
const b4a = require('b4a')
const Hyperswarm = require('hyperswarm')
const RelayDHT = require('@zapp/dht-relay')
const RelayStream = require('@zapp/dht-relay/ws')

const LISTEN_RETRY_MS = [2000, 5000, 15000, 30000]
const DESTROY_GRACE_MS = 5000

class RelayDiscovery {
  constructor (swarm, key) {
    this._swarm = swarm
    this._key = key
  }

  /** Resolves once the current link (if any) has announced and looked up the topic. */
  async flushed () {
    const entry = this._swarm._topics.get(this._key)
    if (!entry || !entry.inner) return true
    try {
      return await entry.inner.flushed()
    } catch (_) {
      return false
    }
  }

  async refresh (opts) {
    const entry = this._swarm._topics.get(this._key)
    if (entry && opts) entry.opts = { ...entry.opts, ...opts }
    if (!entry || !entry.inner) return
    await entry.inner.refresh(opts).catch(() => {})
  }

  destroy () {
    return this._swarm.leave(b4a.from(this._key, 'hex'))
  }
}

class RelaySwarm extends EventEmitter {
  constructor ({ source, keyPair, firewall, timers, startDelay = null, hyperswarmOptions = {} }) {
    super()
    this.keyPair = keyPair
    this.firewall = firewall || (() => false)
    this.timers = timers || { setTimeout, clearTimeout }
    this.source = source
    this.destroyed = false
    this.links = 0 // links this swarm has run on (diagnostics, tests)
    this._hyperswarmOptions = hyperswarmOptions
    this._topics = new Map() // topic hex -> { topic, opts, inner }
    this._inner = null // { swarm, dht }
    this._closing = new Set()
    this._listenFailures = 0
    this._startTimer = null
    this._removeHook = source.use((socket) => this._onLink(socket))
    const delay = typeof startDelay === 'function' ? startDelay() : 0
    if (delay > 0) {
      this._startTimer = this.timers.setTimeout(() => {
        this._startTimer = null
        if (!this.destroyed) source.start()
      }, delay)
    } else {
      source.start()
    }
  }

  get connections () {
    return this._inner ? this._inner.swarm.connections : new Set()
  }

  join (topic, opts = {}) {
    if (this.destroyed) throw new Error('Swarm destroyed')
    const key = b4a.toString(topic, 'hex')
    let entry = this._topics.get(key)
    if (!entry) {
      entry = { topic, opts: { ...opts }, inner: null }
      this._topics.set(key, entry)
    } else {
      entry.opts = { ...opts }
    }
    if (this._inner) entry.inner = this._inner.swarm.join(topic, entry.opts)
    return new RelayDiscovery(this, key)
  }

  async leave (topic) {
    const key = b4a.toString(topic, 'hex')
    const entry = this._topics.get(key)
    if (!entry) return
    this._topics.delete(key)
    if (this._inner) await this._inner.swarm.leave(topic).catch(() => {})
  }

  async flush () {
    if (!this._inner) return true
    return this._inner.swarm.flush().catch(() => false)
  }

  _onLink (socket) {
    if (this.destroyed) return undefined
    this.links++
    const dht = new RelayDHT(new RelayStream(true, socket), { keyPair: this.keyPair, custodial: false })
    const swarm = new Hyperswarm({ ...this._hyperswarmOptions, keyPair: this.keyPair, firewall: this.firewall, dht })
    const inner = { swarm, dht }
    this._inner = inner
    swarm.on('connection', (conn, info) => {
      if (this._inner !== inner) {
        conn.destroy()
        return
      }
      this.emit('connection', conn, info)
    })
    for (const entry of this._topics.values()) entry.inner = swarm.join(entry.topic, entry.opts)

    const listens = [...this._topics.values()].some(e => e.opts.server !== false)
    if (listens) {
      swarm.listen().then(() => { this._listenFailures = 0 }, () => {
        // The relay still holds this key for a link it hasn't seen go: try a new link later.
        if (this._inner !== inner || this.destroyed) return
        const delay = LISTEN_RETRY_MS[Math.min(this._listenFailures++, LISTEN_RETRY_MS.length - 1)]
        this.source.reconnect(delay)
      })
    }

    return () => this._teardown(inner)
  }

  /** Close one link's swarm once its link is gone: the stream first, so nothing waits on relay replies. */
  _teardown (inner) {
    if (this._inner === inner) {
      this._inner = null
      for (const entry of this._topics.values()) entry.inner = null
    }
    // A forced Hyperswarm destroy leaves its topics' refresh timers armed:
    // clear them (this stops them at once; the rest fails fast on the dead stream).
    inner.swarm.clear().catch(() => {})
    const closing = (async () => {
      await inner.dht.destroy({ force: true }).catch(() => {})
      await inner.swarm.destroy({ force: true }).catch(() => {})
    })()
    this._closing.add(closing)
    closing.finally(() => this._closing.delete(closing))
    return closing
  }

  async destroy () {
    if (this.destroyed) return
    this.destroyed = true
    if (this._startTimer !== null) this.timers.clearTimeout(this._startTimer)
    this._removeHook()
    // While the link is up, leave properly (unannounce, close the listener),
    // as Hyperswarm does on Node, but never wait on the relay for long.
    const inner = this._inner
    if (inner) {
      for (const conn of inner.swarm.connections) conn.destroy()
      let timer = null
      const grace = new Promise(resolve => { timer = this.timers.setTimeout(resolve, DESTROY_GRACE_MS) })
      const leave = inner.swarm.clear().then(() => inner.swarm.server.close()).catch(() => {})
      await Promise.race([leave, grace])
      this.timers.clearTimeout(timer)
    }
    // Dropping the link runs its cleanup (_teardown).
    this.source.stop()
    if (inner) await this._teardown(inner)
    await Promise.allSettled([...this._closing])
  }
}

/**
 * @param {Object} o
 * @param {() => import('./relay-links').LinkSource} o.links a new link source per swarm
 * @param {Object} [o.timers]
 * @param {() => number} [o.startDelay] ms before a swarm's first link
 * @param {Object} [o.hyperswarm] extra Hyperswarm options
 * @returns {(o: {keyPair, firewall}) => RelaySwarm}
 */
function relaySwarmFactory ({ links, timers, startDelay = null, hyperswarm = {} }) {
  if (typeof links !== 'function') throw new TypeError('relaySwarmFactory: links() is required')
  return ({ keyPair, firewall }) => new RelaySwarm({ source: links(), keyPair, firewall, timers, startDelay, hyperswarmOptions: hyperswarm })
}

module.exports = { relaySwarmFactory, RelaySwarm }
