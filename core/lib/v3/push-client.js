'use strict'

/**
 * The client of the push sender (P1, plan e). It gives the Messenger its
 * `push` seams and gives W15 registration. In the browser,
 * createWebMessenger({ push: { enabled: true } }) builds it on M5's HTTP
 * seam and exposes it as `web.push`; by hand:
 *
 *   const push = new PushClient({ call, kv })
 *   await push.ready()
 *   new Messenger({ ..., push: push.seams() })
 *   // W15, once the browser has a PushSubscription for push.vapidKey():
 *   await push.register({ endpoint, keys: { p256dh, auth }, vapidKey })
 *   // on open: push.status() → 'ok' | 'gone' | 'stale-key' | 'none';
 *   // re-subscribe on anything but 'ok' while notifications are on.
 *
 * `call(cls, path, body) → Promise<Object>` is the HTTP seam (M5's
 * jsonCall over W7's route-classed transport): a JSON POST that rejects with
 * err.status on a non-2xx answer. Registration calls use class
 * 'push-register', pings 'push-ping'.
 *
 * Tokens:
 * - `issue` mints a token for one (conversation, member) locally, with the
 *   token key the server gave this subscription: the server never sees how
 *   many there are or for whom. They last 30 days and are re-issued once less
 *   than half of that is left, or after a re-subscription (`valid`).
 * - `revoke` (a member was removed) queues the token; `flush` sends the queue.
 *   The Messenger flushes at its next append and on reconnect (plan e:
 *   "at its next append or reconnect"). Failed revocations stay queued.
 * - A replaced or turned-off subscription is unregistered at the server; if
 *   that fails it is retried at each flush, so its tokens die there too.
 *
 * Pings go through PingScheduler (0–15 s random delay, at most 5 in flight).
 * A 410 answer means the token is dead; `onGone` tells the Messenger to
 * forget it.
 */

const b4a = require('b4a')
const sodium = require('sodium-universal')
const pushToken = require('./push-token')
const { PingScheduler } = require('./ping-scheduler')

const STATE_KEY = 'v3/push-client'
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const TOKEN_TTL_MS = 30 * DAY_MS
const MAX_PENDING_REVOCATIONS = 1024
const MAX_RETIRED = 8
const REVOKE_BATCH = 64

const PATHS = Object.freeze({
  VAPID: '/v1/push/vapid',
  REGISTER: '/v1/push/register',
  STATUS: '/v1/push/status',
  UNREGISTER: '/v1/push/unregister',
  REVOKE: '/v1/push/revoke',
  PING: '/v1/push/ping'
})
const CLASS = Object.freeze({ REGISTER: 'push-register', PING: 'push-ping' })

function toB64url (buf) {
  return b4a.toString(buf, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromB64url (text, length) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null
  const buf = b4a.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (length !== undefined && buf.byteLength !== length) return null
  return toB64url(buf) === text ? buf : null
}

function goneKind (err) {
  if (!err || err.status !== 410) return null
  return /stale-key/.test(err.message || '') ? 'stale-key' : 'gone'
}

class PushClient {
  /**
   * @param {Object} o
   * @param {(cls: string, path: string, body: Object) => Promise<Object>} o.call
   * @param {Object} o.kv async key-value store
   * @param {() => number} [o.now]
   * @param {Object} [o.timers]
   * @param {() => number} [o.delay] ping delay in [0, 15 s]
   * @param {number} [o.tokenTtlMs]
   */
  constructor ({ call, kv, now = Date.now, timers, delay, maxInFlight, tokenTtlMs = TOKEN_TTL_MS }) {
    if (typeof call !== 'function') throw new Error('push client: call required')
    this.call = call
    this.kv = kv
    this.now = now
    this.tokenTtlMs = tokenTtlMs
    this.state = { sub: null, retired: [], revocations: [] }
    this._gone = null
    this._flushing = null
    this.stats = { pinged: 0, gone: 0, failed: 0 }
    this.scheduler = new PingScheduler({
      send: (e) => this.call(CLASS.PING, PATHS.PING, { token: toB64url(e.token) }),
      onResult: (e, err) => this._pinged(e, err),
      timers,
      delay,
      maxInFlight
    })
  }

  async ready () {
    const saved = await this.kv.get(STATE_KEY)
    if (saved && typeof saved === 'object') {
      this.state = {
        sub: saved.sub || null,
        retired: Array.isArray(saved.retired) ? saved.retired.slice(-MAX_RETIRED) : [],
        revocations: Array.isArray(saved.revocations) ? saved.revocations.slice(-MAX_PENDING_REVOCATIONS) : []
      }
    }
  }

  get registered () {
    return !!this.state.sub
  }

  /** The current VAPID public key (base64url), for PushManager.subscribe. */
  async vapidKey () {
    const res = await this.call(CLASS.REGISTER, PATHS.VAPID, {})
    if (!res || !fromB64url(res.key, 65)) throw new Error('push: bad VAPID key from the server')
    return res.key
  }

  /**
   * Register the browser's PushSubscription. A previous one is retired and
   * unregistered: its tokens stop working, and members get fresh ones as they
   * reconnect.
   */
  async register ({ endpoint, keys, vapidKey }) {
    const res = await this.call(CLASS.REGISTER, PATHS.REGISTER, { endpoint, keys: { p256dh: keys && keys.p256dh, auth: keys && keys.auth }, vapidKey })
    const id = res && fromB64url(res.id, pushToken.ID_BYTES)
    const secret = res && fromB64url(res.secret, 32)
    const tokenKey = res && fromB64url(res.tokenKey, pushToken.KEY_BYTES)
    if (!id || !secret || !tokenKey) throw new Error('push: bad registration answer')
    const maxTtl = Number.isSafeInteger(res.maxTokenTtlMs) && res.maxTokenTtlMs > DAY_MS ? res.maxTokenTtlMs - DAY_MS : this.tokenTtlMs
    this._retire()
    // Tokens of the retired subscription die when it is unregistered.
    this.state.revocations = []
    this.state.sub = { id: res.id, secret: res.secret, tokenKey: res.tokenKey, vapidKey, ttl: Math.min(this.tokenTtlMs, maxTtl) }
    await this._save()
    this.flush().catch(() => {})
    return true
  }

  /** 'ok', 'gone' (re-register), 'stale-key' (re-subscribe with the new key) or 'none'. Throws when unreachable. */
  async status () {
    const sub = this.state.sub
    if (!sub) return 'none'
    try {
      await this.call(CLASS.REGISTER, PATHS.STATUS, { id: sub.id, secret: sub.secret })
      return 'ok'
    } catch (err) {
      const kind = goneKind(err)
      if (!kind) throw err
      if (kind === 'stale-key') this._retire()
      else this.state.sub = null
      this.state.revocations = []
      await this._save()
      return kind
    }
  }

  /** Notifications turned off: forget the subscription here and at the server. */
  async unregister () {
    this._retire()
    this.state.revocations = []
    await this._save()
    await this.flush()
  }

  // ── Messenger seams ───────────────────────────────────────────────────────

  seams () {
    return {
      issue: (o) => this.issue(o),
      revoke: (token) => this.revoke(token),
      ping: (e) => this.ping(e),
      cancel: (conversationId) => this.scheduler.cancel(conversationId),
      valid: (token) => this.valid(token),
      flush: () => this.flush(),
      onGone: (handler) => { this._gone = handler }
    }
  }

  /** A fresh token for one member of one conversation, or null when not registered. */
  async issue () {
    const sub = this.state.sub
    if (!sub) return null
    const tokenId = b4a.alloc(pushToken.TOKEN_ID_BYTES)
    sodium.randombytes_buf(tokenId)
    // Rounded down to the hour: the server reads every token's expiry, and a
    // to-the-second one would date its minting and group the tokens minted
    // together (one conversation's members) for it.
    const expiresAt = Math.floor((this.now() + sub.ttl) / HOUR_MS) * HOUR_MS
    const token = pushToken.mint({ id: fromB64url(sub.id), tokenKey: fromB64url(sub.tokenKey), tokenId, expiresAt })
    return { token, expiresAt }
  }

  /** Whether an issued token can still be handed out as is. */
  valid (token) {
    const sub = this.state.sub
    const parsed = pushToken.parse(token)
    if (!sub || !parsed || toB64url(parsed.id) !== sub.id) return false
    return parsed.expiresAt - this.now() > sub.ttl / 2
  }

  /** Queue the revocation of a token we issued; sent at the next flush. */
  async revoke (token) {
    const sub = this.state.sub
    const parsed = pushToken.parse(token)
    // A token of a retired subscription dies with it; an expired one already has.
    if (!sub || !parsed || toB64url(parsed.id) !== sub.id || parsed.expiresAt <= this.now()) return false
    const text = toB64url(token)
    if (this.state.revocations.includes(text)) return true
    this.state.revocations.push(text)
    if (this.state.revocations.length > MAX_PENDING_REVOCATIONS) this.state.revocations.shift()
    await this._save()
    return true
  }

  /** Send queued revocations and retired unregistrations. Single-flight. */
  flush () {
    if (!this._flushing) this._flushing = this._flush().finally(() => { this._flushing = null })
    return this._flushing
  }

  ping (entry) {
    return this.scheduler.add(entry)
  }

  close () {
    this.scheduler.close()
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  async _flush () {
    for (const old of this.state.retired.slice()) {
      try {
        await this.call(CLASS.REGISTER, PATHS.UNREGISTER, old)
      } catch (err) {
        if (err.status !== 410 && err.status !== 403) continue
      }
      this.state.retired = this.state.retired.filter(r => r !== old)
      await this._save()
    }
    while (this.state.sub && this.state.revocations.length) {
      const sub = this.state.sub
      const batch = this.state.revocations.slice(0, REVOKE_BATCH)
      try {
        await this.call(CLASS.REGISTER, PATHS.REVOKE, { id: sub.id, secret: sub.secret, tokens: batch })
      } catch (err) {
        if (err.status === 410 || err.status === 403) {
          // The subscription is gone: every token it issued is dead.
          if (err.status === 410) this.state.sub = null
          this.state.revocations = []
          await this._save()
        }
        return
      }
      this.state.revocations = this.state.revocations.filter(t => !batch.includes(t))
      await this._save()
    }
  }

  _retire () {
    const sub = this.state.sub
    if (!sub) return
    this.state.retired.push({ id: sub.id, secret: sub.secret })
    if (this.state.retired.length > MAX_RETIRED) this.state.retired.shift()
    this.state.sub = null
  }

  _pinged (entry, err) {
    if (!err) {
      this.stats.pinged++
      return
    }
    if (err.status === 410) {
      this.stats.gone++
      if (this._gone) {
        Promise.resolve()
          .then(() => this._gone({ conversationId: entry.conversationId, member: entry.member, token: entry.token }))
          .catch(() => {})
      }
      return
    }
    this.stats.failed++
  }

  async _save () {
    await this.kv.put(STATE_KEY, this.state)
  }
}

module.exports = { PushClient, PUSH_PATHS: PATHS, PUSH_CLASSES: CLASS, PUSH_TOKEN_TTL_MS: TOKEN_TTL_MS }
