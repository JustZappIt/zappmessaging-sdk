'use strict'

/**
 * One connection's `zapp-chat/v3` Protomux channel.
 *
 * The channel handshake is our sealed hello; the peer's hello arrives as the
 * remote handshake in `onopen`. Until both hellos check out nothing else is
 * sent, and Corestore replication is attached only afterwards (by the
 * messenger, on the session's 'peer' event), so an unidentified connection
 * never sees a core.
 */

const Protomux = require('protomux')
const c = require('compact-encoding')
const b4a = require('b4a')
const { sealHello, openHello } = require('./hello')
const { PROTOCOL, MESSAGES } = require('./wire')

const HELLO_TIMEOUT_MS = 15 * 1000

class PeerChannel {
  /**
   * @param {Object} o
   * @param {Object} o.conn a NoiseSecretStream (a Hyperswarm connection)
   * @param {Object} [o.info] Hyperswarm PeerInfo, when we dialled
   * @param {Object} o.day the session's topic-day: { topicKey }
   * @param {Object} o.ctx conversation context
   * @param {{publicKey: Buffer, secretKey: Buffer}} o.identity
   * @param {Object} o.handlers { onhello(peer), onmessage(peer, name, value), onclose(peer) }
   * @param {Object} o.timers { setTimeout, clearTimeout }
   */
  constructor ({ conn, info = null, day, ctx, identity, handlers, timers }) {
    this.conn = conn
    this.info = info
    this.day = day
    this.ctx = ctx
    this.localIdentity = identity
    this.handlers = handlers
    this.timers = timers
    this.identity = null // peer identity hex, after its hello
    this.theyPickedMe = null
    this.closed = false
    this.channel = null
    this._helloTimer = null
  }

  get sessionKey () {
    return this.conn.remotePublicKey ? b4a.toString(this.conn.remotePublicKey, 'hex') : null
  }

  open () {
    const mux = Protomux.from(this.conn)
    this.channel = mux.createChannel({
      protocol: PROTOCOL,
      handshake: c.buffer,
      messages: MESSAGES.map(({ name, encoding }) => ({
        encoding,
        onmessage: (value) => this._onmessage(name, value)
      })),
      onopen: (handshake) => this._onopen(handshake),
      onclose: () => this._onclose()
    })
    if (!this.channel) {
      this.destroy()
      return false
    }
    this.conn.on('close', () => this._onclose())
    this._helloTimer = this.timers.setTimeout(() => {
      if (!this.identity) this.destroy()
    }, HELLO_TIMEOUT_MS)

    let hello
    try {
      hello = sealHello({
        identity: this.localIdentity,
        topicKey: this.day.topicKey,
        ctx: this.ctx,
        handshakeHash: this.conn.handshakeHash,
        isInitiator: this.conn.isInitiator
      })
    } catch (_) {
      this.destroy()
      return false
    }
    this.channel.open(hello)
    return true
  }

  _onopen (handshake) {
    if (this.closed) return
    let identity
    try {
      identity = openHello(handshake, {
        topicKey: this.day.topicKey,
        ctx: this.ctx,
        handshakeHash: this.conn.handshakeHash,
        isInitiator: this.conn.isInitiator,
        self: this.localIdentity.publicKey
      })
    } catch (_) {
      this.destroy()
      return
    }
    this.identity = b4a.toString(identity, 'hex')
    this.timers.clearTimeout(this._helloTimer)
    this.handlers.onhello(this)
  }

  _onmessage (name, value) {
    if (this.closed || !this.identity) return
    try {
      this.handlers.onmessage(this, name, value)
    } catch (_) {
      // A frame that breaks a handler is the peer's problem, not the session's.
    }
  }

  _onclose () {
    if (this.closed) return
    this.closed = true
    this.timers.clearTimeout(this._helloTimer)
    try { this.conn.destroy() } catch (_) {}
    this.handlers.onclose(this)
  }

  send (name, value) {
    if (this.closed || !this.identity || !this.channel) return false
    const index = MESSAGES.findIndex(m => m.name === name)
    if (index < 0) throw new Error('peer: unknown message ' + name)
    this.channel.messages[index].send(value)
    return true
  }

  destroy () {
    if (this.channel) {
      try { this.channel.close() } catch (_) {}
    }
    try { this.conn.destroy() } catch (_) {}
    this._onclose()
  }
}

module.exports = { PeerChannel, HELLO_TIMEOUT_MS }
