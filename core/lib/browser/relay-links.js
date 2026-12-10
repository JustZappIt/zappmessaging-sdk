'use strict'

/**
 * A link source: one relay connection that comes back by itself. It is the
 * DHT seam's transport contract, the same shape as zapp-web's W7
 * RelayConnection (src/chat/transport/relay.ts), so W8 can hand either in:
 *
 *   interface LinkSource {
 *     use (hook: (socket) => (() => void) | undefined): () => void
 *                     // hook gets each new open link; its cleanup runs when that link goes.
 *                     // Returns the hook's removal.
 *     start (): void  // connect, and keep reconnecting
 *     stop (): void   // drop the link and stop
 *     reconnect (delayMs?: number): void
 *                     // drop the link and come back after delayMs
 *   }
 *
 * `socket` is WebSocket-shaped and open when handed over: binaryType,
 * readyState, send, close, and open/message/close/error events, which is
 * what the relay client's WebSocket stream (@zapp/dht-relay/ws) uses.
 *
 * RelayLinks is the plain implementation, for contexts without W7 (tests,
 * other hosts): `open()` returns a WebSocket (a browser's, or `ws` in Node).
 * - A link that doesn't open within `openTimeoutMs` (25 s, as W7) fails.
 * - Any inbound frame is liveness. Nothing for `silenceMs` (45 s; the relay
 *   fork's client pings every 15 s) and the link is dropped and reopened, as
 *   when it closes or errors.
 * - Reconnects back off 1, 2, 5, 10, then every 30 s, ±20 %, so tabs that
 *   lost the relay together don't come back together.
 * All timing goes through the injected timers and random seams.
 */

const DEFAULT_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000]

class RelayLinks {
  /**
   * @param {Object} o
   * @param {() => Object | Promise<Object>} o.open a new WebSocket(-like) per call
   * @param {Object} [o.timers] { setTimeout, clearTimeout }
   * @param {() => number} [o.now]
   * @param {(n: number) => number} [o.random] uniform integer in [0, n)
   * @param {number} [o.silenceMs]
   * @param {number} [o.openTimeoutMs]
   * @param {number[]} [o.backoffMs]
   */
  constructor ({ open, timers, now = Date.now, random = null, silenceMs = 45000, openTimeoutMs = 25000, backoffMs = DEFAULT_BACKOFF_MS }) {
    if (typeof open !== 'function') throw new TypeError('RelayLinks: open() is required')
    this._open = open
    this.timers = timers || { setTimeout, clearTimeout }
    this.now = now
    this.random = random || ((n) => Math.floor(Math.random() * n))
    this.silenceMs = silenceMs
    this.openTimeoutMs = openTimeoutMs
    this.backoffMs = backoffMs
    this.state = 'off' // off | connecting | open | retrying
    this.lost = 0
    this._hooks = new Set()
    this._link = null
    this._token = 0
    this._attempts = 0
    this._retry = null
  }

  use (hook) {
    this._hooks.add(hook)
    if (this._link) this._attach(this._link, hook)
    return () => this._hooks.delete(hook)
  }

  start () {
    if (this.state !== 'off') return
    this._connect()
  }

  stop () {
    this._clearRetry()
    this._drop()
    this._token++
    this.state = 'off'
  }

  reconnect (delayMs = 0) {
    if (this.state === 'off') return
    this._clearRetry()
    this._drop()
    const token = ++this._token
    this.state = 'retrying'
    this._retry = this.timers.setTimeout(() => {
      if (token === this._token) this._connect()
    }, delayMs)
  }

  async _connect () {
    this._clearRetry()
    const token = ++this._token
    this.state = 'connecting'
    let raw = null
    let socket = null
    try {
      raw = await this._open()
      if (token !== this._token) return close(raw)
      // Listen from the start: a relay's first frames can arrive in the same
      // task as 'open' (Node's ws does that), before any hook is attached.
      socket = new LinkSocket(raw)
      await this._opened(raw)
    } catch (_) {
      if (socket) socket._detach()
      if (raw) close(raw)
      if (token === this._token) this._scheduleReconnect()
      return
    }
    if (token !== this._token) {
      socket._detach()
      return close(raw)
    }

    const link = { token, socket, cleanups: [], silence: null }
    socket._onframe = () => this._armSilence(link)
    socket._onend = () => {
      if (this._link === link) this._lose()
    }
    this._link = link
    this._attempts = 0
    this.state = 'open'
    this._armSilence(link)
    for (const hook of this._hooks) this._attach(link, hook)
    socket._flush()
    if (socket.readyState > 1 && this._link === link) this._lose()
  }

  _opened (raw) {
    if (raw.readyState === 1) return Promise.resolve()
    if (raw.readyState > 1) return Promise.reject(new Error('relay socket closed'))
    return new Promise((resolve, reject) => {
      const done = (err) => {
        this.timers.clearTimeout(timer)
        raw.removeEventListener('open', onOpen)
        raw.removeEventListener('close', onFail)
        raw.removeEventListener('error', onFail)
        if (err) reject(err)
        else resolve()
      }
      const onOpen = () => done(null)
      const onFail = () => done(new Error('relay socket failed to open'))
      const timer = this.timers.setTimeout(() => done(new Error('relay socket open timed out')), this.openTimeoutMs)
      raw.addEventListener('open', onOpen)
      raw.addEventListener('close', onFail)
      raw.addEventListener('error', onFail)
    })
  }

  _attach (link, hook) {
    try {
      const cleanup = hook(link.socket)
      if (typeof cleanup === 'function') link.cleanups.push(cleanup)
    } catch (_) {
      // One failing hook doesn't take the link from the others.
    }
  }

  _armSilence (link) {
    this.timers.clearTimeout(link.silence)
    link.silence = this.timers.setTimeout(() => {
      if (this._link === link) this._lose()
    }, this.silenceMs)
  }

  _lose () {
    this.lost++
    this._drop()
    this._scheduleReconnect()
  }

  _drop () {
    const link = this._link
    if (!link) return
    this._link = null
    this.timers.clearTimeout(link.silence)
    for (const cleanup of link.cleanups.splice(0)) {
      try { cleanup() } catch (_) {}
    }
    link.socket._end()
  }

  _scheduleReconnect () {
    this._clearRetry()
    const base = this.backoffMs[Math.min(this._attempts, this.backoffMs.length - 1)]
    this._attempts++
    const spread = Math.floor(base * 0.4)
    const delay = Math.round(base * 0.8) + (spread > 0 ? this.random(spread + 1) : 0)
    const token = ++this._token
    this.state = 'retrying'
    this._retry = this.timers.setTimeout(() => {
      if (token === this._token) this._connect()
    }, delay)
  }

  _clearRetry () {
    if (this._retry !== null) this.timers.clearTimeout(this._retry)
    this._retry = null
  }
}

/**
 * What a hook gets: the link as a WebSocket-shaped object, open when handed
 * over (like W7's RelaySocket). Frames that arrive before the hooks are
 * attached are held and delivered right after.
 */
class LinkSocket {
  constructor (raw) {
    this._raw = raw
    this._listeners = { open: new Set(), message: new Set(), close: new Set(), error: new Set() }
    this._held = []
    this._holding = true
    this._ended = false
    this._onframe = null
    this._onend = null
    this._handlers = {
      message: (event) => {
        if (this._onframe) this._onframe()
        if (this._holding) this._held.push(event)
        else this._emit('message', event)
      },
      close: (event) => this._closed('close', event),
      error: (event) => this._closed('error', event)
    }
    raw.binaryType = 'arraybuffer'
    for (const type of ['message', 'close', 'error']) raw.addEventListener(type, this._handlers[type])
  }

  get binaryType () {
    return 'arraybuffer'
  }

  set binaryType (_) {
    // Always arraybuffer, as the relay client asks.
  }

  get readyState () {
    return this._ended ? 3 : this._raw.readyState
  }

  send (data) {
    if (this.readyState === 1) this._raw.send(data)
  }

  /** The client gave up on the link: treated as a lost link. */
  close () {
    if (this._ended) return
    if (this._onend) this._onend()
    else this._end()
  }

  addEventListener (type, fn) {
    if (this._listeners[type]) this._listeners[type].add(fn)
  }

  removeEventListener (type, fn) {
    if (this._listeners[type]) this._listeners[type].delete(fn)
  }

  _emit (type, event) {
    for (const fn of [...this._listeners[type]]) fn(event)
  }

  _flush () {
    this._holding = false
    for (const event of this._held.splice(0)) this._emit('message', event)
  }

  _closed (type, event) {
    if (this._holding) return // not handed over yet: the open check sees it
    if (this._onend) this._onend()
  }

  /** Stop listening to the raw socket (a link that never got handed over). */
  _detach () {
    for (const type of ['message', 'close', 'error']) this._raw.removeEventListener(type, this._handlers[type])
  }

  /** The link is over: the hooks see it close, and the raw socket is closed. */
  _end () {
    if (this._ended) return
    this._ended = true
    this._detach()
    close(this._raw)
    this._emit('close', { type: 'close', code: 1006, reason: 'link lost', wasClean: false })
  }
}

function close (socket) {
  try {
    if (socket.readyState < 2) socket.close()
  } catch (_) {}
}

module.exports = { RelayLinks, LinkSocket, DEFAULT_BACKOFF_MS }
