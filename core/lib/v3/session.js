'use strict'

/**
 * The network side of one v3 conversation.
 *
 * A session lives for one topic-day. It owns:
 * - a fresh per-session Noise key pair, never the identity key (decision 3);
 * - its own swarm (from the injected `createSwarm`, so the browser can give
 *   every session its own relay connection, plan h/F7), joined to that day's
 *   secret topic only;
 * - the connections that passed the hello, and the neighbour policy that
 *   decides which stay;
 * - the presence/have gossip over those connections.
 *
 * At the day switch the whole session is torn down and a new one starts with
 * a new key on the new topic. There is no overlap: no key is ever on two
 * days' topics (plan b2 point 11, T-16).
 */

const EventEmitter = require('bare-events')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const sodium = require('sodium-universal')
const { currentTopic } = require('./topics')
const { PeerChannel } = require('./peer-channel')
const { NeighbourPolicy, REDRAW_MS } = require('./neighbours')

const GOSSIP_INTERVAL_MS = 15 * 1000
const GOSSIP_DEBOUNCE_MS = 250
const REMOVAL_GRACE_MS = 5000
// Two members who join a fresh topic at the same moment (every day switch,
// by design) can each look the topic up before the other's announcement has
// landed, and Hyperswarm's own refresh is ~10 min away. So each new day looks
// again a few times early on, with jitter.
const REDISCOVER_MS = [2000, 6000, 15000, 45000, 120000]
// setTimeout can't take more than 2^31-1 ms; longer waits re-arm.
const MAX_TIMER_MS = 0x7fffffff

const defaultTimers = { setTimeout, clearTimeout, setInterval, clearInterval }

function uniform (n) {
  return sodium.randombytes_uniform(n)
}

class ConversationSession extends EventEmitter {
  /**
   * @param {Object} o
   * @param {import('./conversation-state').ConversationState} o.state
   * @param {import('./presence-view').PresenceView} o.view
   * @param {{publicKey: Buffer, secretKey: Buffer}} o.identity
   * @param {(opts: {keyPair, firewall}) => Object} o.createSwarm a Hyperswarm-like factory
   * @param {() => number[]} o.lengths our contiguous lengths in roster order
   * @param {() => number} [o.now]
   * @param {Object} [o.timers]
   * @param {(n: number) => number} [o.random]
   */
  constructor ({ state, view, identity, createSwarm, lengths, now = Date.now, timers = defaultTimers, random }) {
    super()
    this.state = state
    this.view = view
    this.identity = identity
    this.self = b4a.toString(identity.publicKey, 'hex')
    this.createSwarm = createSwarm
    this.lengths = lengths
    this.now = now
    this.timers = timers
    this.random = random || uniform
    this.peers = new Map() // identity hex -> PeerChannel
    this.policy = new NeighbourPolicy({
      self: this.self,
      admin: () => state.kind === 'group' ? state.owner : null,
      members: () => state.order,
      random: this.random
    })
    this.day = null
    this.closed = false
    this._blocked = new Set() // session keys of dropped non-neighbours, until the next re-draw
    this._banned = new Set() // PeerInfos we banned, to unban at the re-draw
    this._switchTimer = null
    this._rediscoverTimers = []
    this._graceTimers = new Set()
    this._gossipTimer = null
    this._gossipSoon = null
    this._redrawTimer = null
  }

  async start () {
    this._gossipTimer = this.timers.setInterval(() => this.gossip(), GOSSIP_INTERVAL_MS)
    this._redrawTimer = this.timers.setInterval(() => this.redraw(), REDRAW_MS)
    await this._openDay()
  }

  /** The session key in use today (for tests and diagnostics). */
  get sessionKey () {
    return this.day ? b4a.toString(this.day.keyPair.publicKey, 'hex') : null
  }

  async _openDay () {
    if (this.closed) return
    const { day, topicKey, topic, switchAt } = currentTopic(this.state.secret, this.now())
    const keyPair = crypto.keyPair()
    const swarm = this.createSwarm({
      keyPair,
      firewall: (remotePublicKey) => this._blocked.has(b4a.toString(remotePublicKey, 'hex'))
    })
    const current = { day, topicKey, topic, switchAt, keyPair, swarm, discovery: null }
    this.day = current
    swarm.on('connection', (conn, info) => this._onConnection(conn, info, current))
    current.discovery = swarm.join(topic, { server: true, client: true })
    this._armSwitch(switchAt)
    this._armRediscovery(current)
    this.emit('day', { day, topic, sessionKey: keyPair.publicKey })
    await current.discovery.flushed()
  }

  _armRediscovery (day) {
    this._clearRediscovery()
    for (const base of REDISCOVER_MS) {
      const jitter = this.random(Math.max(1, Math.floor(base * 0.25)))
      this._rediscoverTimers.push(this.timers.setTimeout(() => {
        if (this.day === day && !this.closed) day.discovery.refresh({ server: true, client: true }).catch(() => {})
      }, base + jitter))
    }
  }

  _clearRediscovery () {
    for (const timer of this._rediscoverTimers) this.timers.clearTimeout(timer)
    this._rediscoverTimers = []
  }

  _armSwitch (switchAt) {
    this.timers.clearTimeout(this._switchTimer)
    const wait = Math.max(0, switchAt - this.now())
    this._switchTimer = this.timers.setTimeout(() => {
      if (this.now() >= switchAt) this.switchDay().catch(err => this.emit('error', err))
      else this._armSwitch(switchAt)
    }, Math.min(wait, MAX_TIMER_MS))
  }

  /** Leave today's topic and key, then join the new day's with a fresh key. */
  async switchDay () {
    const old = this.day
    this.day = null
    if (old) await this._closeDay(old)
    await this._openDay()
  }

  async _closeDay (day) {
    for (const peer of [...this.peers.values()]) {
      if (peer.day === day) peer.destroy()
    }
    this._blocked.clear()
    this._banned.clear()
    try {
      for (const conn of day.swarm.connections || []) conn.destroy()
      await day.swarm.destroy()
    } catch (_) {
      // A swarm that fails to close cleanly is gone either way.
    }
  }

  _onConnection (conn, info, day) {
    conn.on('error', () => {})
    if (this.closed || this.day !== day) {
      conn.destroy()
      return
    }
    const peer = new PeerChannel({
      conn,
      info,
      day,
      ctx: this.state.ctx,
      identity: this.identity,
      timers: this.timers,
      handlers: {
        onhello: (p) => this._onHello(p),
        onmessage: (p, name, value) => this._onMessage(p, name, value),
        onclose: (p) => this._onPeerClose(p)
      }
    })
    peer.open()
  }

  _onHello (peer) {
    if (this.closed || this.day !== peer.day || !this.state.mayConnect(peer.identity)) {
      peer.destroy()
      return
    }
    const existing = this.peers.get(peer.identity)
    if (existing && !existing.closed) {
      // Two connections to the same member: both sides keep the one with the
      // smaller handshake hash, so they agree without talking about it.
      if (b4a.compare(existing.conn.handshakeHash, peer.conn.handshakeHash) <= 0) {
        peer.destroy()
        return
      }
      this.peers.delete(peer.identity)
      existing.destroy()
    }
    this.peers.set(peer.identity, peer)
    peer.send('picks', this.policy.picked(peer.identity))
    if (!this._evaluate(peer)) return
    this.emit('peer', peer)
    this.gossipSoon()
  }

  _onMessage (peer, name, value) {
    if (this.peers.get(peer.identity) !== peer) return
    // A removed member's connection stays open a few seconds (rosterChanged);
    // nothing it sends in that time counts.
    if (!this.state.mayConnect(peer.identity)) return
    if (name === 'picks') {
      peer.theyPickedMe = !!value
      this._evaluate(peer)
      return
    }
    if (name === 'claims') {
      const accepted = this.view.ingest(value, peer.identity)
      if (accepted < 0) {
        // A forged claim: close the channel rather than pay for more.
        peer.destroy()
        return
      }
      if (accepted > 0) {
        this.emit('claims', peer)
        this.gossipSoon()
      }
      return
    }
    this.emit('frame', { peer, name, value })
  }

  _onPeerClose (peer) {
    if (this.peers.get(peer.identity) === peer) {
      this.peers.delete(peer.identity)
      this.view.forgetPeer(peer.identity)
      this.emit('peer-closed', peer)
    }
  }

  /** Keep or drop `peer` under the neighbour policy. Returns true if kept. */
  _evaluate (peer) {
    if (this.policy.shouldKeep(peer.identity, peer.theyPickedMe, this.peers.size)) return true
    // Not a neighbour either way: drop it and don't let it straight back in
    // until the next re-draw.
    const sessionKey = peer.sessionKey
    if (sessionKey) this._blocked.add(sessionKey)
    if (peer.info && typeof peer.info.ban === 'function') {
      peer.info.ban(true)
      this._banned.add(peer.info)
    }
    this.peers.delete(peer.identity)
    this.view.forgetPeer(peer.identity)
    peer.destroy()
    return false
  }

  /** Hourly: a fresh draw of neighbours, and a fresh chance for everyone dropped. */
  redraw () {
    if (this.closed) return
    this.policy.redraw()
    this._blocked.clear()
    for (const info of this._banned) info.ban(false)
    this._banned.clear()
    for (const peer of [...this.peers.values()]) {
      peer.send('picks', this.policy.picked(peer.identity))
      this._evaluate(peer)
    }
    if (this.day && this.day.discovery) this.day.discovery.refresh({ server: true, client: true }).catch(() => {})
  }

  /** Call after a roster change: picks, view and policy follow the new roster. */
  rosterChanged () {
    this.view.refreshRoster()
    this.policy.refresh()
    for (const peer of [...this.peers.values()]) {
      if (!this.state.mayConnect(peer.identity)) {
        // A removed member: let the removal record replicate to it before
        // the connection goes, so its client learns it was removed. The group
        // key is unchanged until a re-key, so this window reveals nothing it
        // couldn't already read.
        if (!peer.removing) {
          peer.removing = true
          const timer = this.timers.setTimeout(() => {
            this._graceTimers.delete(timer)
            peer.destroy()
          }, REMOVAL_GRACE_MS)
          this._graceTimers.add(timer)
        }
        continue
      }
      peer.send('picks', this.policy.picked(peer.identity))
    }
    // Members we refused before they were in our roster can connect now.
    this._blocked.clear()
    if (this.day && this.day.discovery) this.day.discovery.refresh({ server: true, client: true }).catch(() => {})
    this.gossipSoon()
  }

  /** Sign a fresh own claim and send every neighbour what changed. */
  gossip () {
    if (this.closed) return
    this.timers.clearTimeout(this._gossipSoon)
    this._gossipSoon = null
    this.view.prune()
    this.view.own(this.lengths(), [...this.peers.keys()])
    for (const peer of this.peers.values()) {
      const changes = this.view.changesFor(peer.identity)
      if (changes.length > 0) peer.send('claims', changes)
    }
  }

  /** Gossip shortly, batching bursts of changes. */
  gossipSoon () {
    if (this.closed || this._gossipSoon) return
    this._gossipSoon = this.timers.setTimeout(() => this.gossip(), GOSSIP_DEBOUNCE_MS)
  }

  forEachPeer (fn) {
    for (const peer of this.peers.values()) fn(peer)
  }

  broadcast (name, value) {
    for (const peer of this.peers.values()) peer.send(name, value)
  }

  async close () {
    if (this.closed) return
    this.closed = true
    this._clearRediscovery()
    for (const timer of this._graceTimers) this.timers.clearTimeout(timer)
    this._graceTimers.clear()
    this.timers.clearTimeout(this._switchTimer)
    this.timers.clearTimeout(this._gossipSoon)
    this.timers.clearInterval(this._gossipTimer)
    this.timers.clearInterval(this._redrawTimer)
    const day = this.day
    this.day = null
    if (day) await this._closeDay(day)
  }
}

module.exports = { ConversationSession, GOSSIP_INTERVAL_MS }
