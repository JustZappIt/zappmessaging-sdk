'use strict'

/**
 * The v3 messenger wired to its browser seams, for W8's chat worker:
 *
 *   const web = createWebMessenger({
 *     identity,                                   // the chat key pair (from the wallet worker)
 *     storage: { key, name?, indexedDB?, locks?, onerror? },
 *     relay: { links: () => new RelayConnection({ url, route, open, onChange }) },
 *     http: { request: (req) => transport.request(req) },
 *     blindPeer: { publicKey, stamp, powBits? },  // optional; null runs without one. stamp({ core, budget, ts }, { bits }?): the hold PoW (pow.js stampHold) at its own bits, powBits (default pow.js DEFAULT_BITS)
 *     push: { enabled: true },                    // optional: the P1 push client (web.push, for W15)
 *     sessions: { max: 4 },                       // conversations online at once
 *     media: { allowed: () => boolean },          // photos may travel now: false on the private route
 *     isContact: (identityHex) => boolean         // W12's address book; may return a promise
 *   })
 *   await web.open({ onprogress })                // lazily, when chats are first needed
 *   await web.messenger.online.open(conversationId)
 *
 * Seams and what fills them in a browser:
 * - storage: the Corestore on M6's IdbStorage, plus the messenger's key-value
 *   state in a second sealed database (idb-kv.js). Nothing is opened until
 *   open(), which reports progress: decrypting a large store's index takes
 *   seconds (plan n).
 * - DHT/swarm: relaySwarmFactory over `relay.links`, a new link source per
 *   session (relay-swarm.js).
 * - HTTP: mailbox and blind-peer calls through `http.request`, route-classed
 *   (http.js). Mailbox deposits are stamped with pow.js stampDeposit at
 *   `mailbox.powBits` (M7's server refuses them unstamped) unless W8 passes
 *   its own `mailbox.stamp` (e.g. one that runs in another worker). A stamp
 *   seam takes an optional third `{ bits }`: the bits a mailbox asked for in
 *   a refusal (v3/pow-bits.js), and `blindPeer.stamp` a second, likewise.
 * - push (P1): with `push.enabled`, a PushClient (v3/push-client.js) whose
 *   calls go through the same HTTP seam (jsonCall) under the push-register
 *   and push-ping classes, with its state in the sealed KV. `web.push` is it,
 *   for W15 (vapidKey, register, status, unregister). Without it, `push`
 *   passes through as the messenger's raw push seams.
 * - blind peer: hold/ack over HTTP, links over their own relay connections
 *   (blind-peer-link.js); `blindPeer.links` defaults to `relay.links`.
 * - crypto and randomness: sodium-universal resolves to lib/browser/sodium.js
 *   in the bundle; this checks for a CSPRNG up front.
 * - timers, clock, random: `timers`, `now`, `random`, passed to every part.
 *
 * Photos (media-manager.js): `web.messenger.media`. `media.allowed` must
 * return false while the relay link goes over Nym (Settings › Chats ›
 * Private route): that route carries text only, and media never falls back
 * to a direct route. It defaults to always allowed, for hosts without one.
 *
 * Sessions are active-only (online.js): none start until the app brings a
 * conversation online, and at most `sessions.max` are online at once.
 *
 * Requests (SR M3, W12): an invite from someone `isContact` doesn't know is
 * held, not opened: it waits in messenger.pendingInvites() with reason
 * 'request', with no core, no session and no reply, until the app calls
 * acceptPending(id) or declinePending(id). "Contact" is whatever the app's
 * `isContact(senderHex)` says (W12's address book: people the person added
 * or started a chat with); without it every new conversation is a request.
 * For a group the sender is its owner. An app `acceptInvite` replaces this
 * default entirely.
 *
 * Group links (W13b): web.messenger.links (v3/links.js). A group invite that
 * answers the person's own join request opens whatever `isContact` says; the
 * app's `acceptInvite` is still asked (with `joinRequest` set), and only a
 * `false` drops it.
 */

const Corestore = require('corestore')
const sodium = require('sodium-universal')
const IdbStorage = require('../idb-storage')
const retention = require('../idb-storage/retention')
const { Messenger } = require('../v3/messenger')
const { DEFAULT_MAX_ONLINE } = require('../v3/online')
const { IdbKV } = require('./idb-kv')
const { relaySwarmFactory } = require('./relay-swarm')
const { relayBlindPeer } = require('./blind-peer-link')
const { corePost, jsonCall, LINK_ROUTE_CLASSES } = require('./http')
const { stampDeposit } = require('../v3/pow')
const { PushClient } = require('../v3/push-client')

const DEFAULT_DB = 'zapp-chat'

function requireRandom () {
  if (typeof sodium.requireRandom === 'function') sodium.requireRandom()
  else if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== 'function') {
    throw new Error('No secure random number generator in this context')
  }
}

/** The web default: contacts open at once, everyone else waits as a request. */
function holdStrangers (isContact) {
  return async ({ sender }) => (typeof isContact === 'function' && (await isContact(sender)) === true) ? true : 'hold'
}

function createWebMessenger (opts = {}) {
  const {
    identity, storage = {}, relay = {}, http = {}, blindPeer = null, mailbox = {}, push = {},
    sessions = {}, media = {}, timers, now = Date.now, random, hooks, acceptInvite, isContact, options = {}
  } = opts
  if (!storage.key) throw new Error('createWebMessenger: storage.key is required')
  if (typeof relay.links !== 'function') throw new Error('createWebMessenger: relay.links() is required')
  if (typeof http.request !== 'function') throw new Error('createWebMessenger: http.request() is required')
  requireRandom()

  const name = storage.name || DEFAULT_DB
  // Ends HTTP calls still queued at close: W7 holds a call that waits for
  // the private route until Nym is back or the person says Yes, and the
  // messenger's close waits for delivery's pending hold.
  const calls = new AbortController()
  const post = corePost(http.request, { signal: calls.signal })
  const base = { key: storage.key, indexedDB: storage.indexedDB, locks: storage.locks, onerror: storage.onerror }

  const web = {
    messenger: null,
    push: null,
    store: null,
    kv: null,
    opened: false,
    _opening: null,

    /** Open storage and start the messenger. Resolves with the messenger. */
    open ({ onprogress = null } = {}) {
      if (!this._opening) this._opening = this._open(onprogress)
      return this._opening
    },

    async _open (onprogress) {
      const report = (stage) => (p) => {
        if (typeof onprogress === 'function') onprogress({ stage, ...p })
      }
      this.kv = new IdbKV(name + '.kv', { ...base, onprogress: report('state') })
      await this.kv.ready()
      const backend = new IdbStorage(name, { ...base, onprogress: report('cores') })
      await backend.ready()
      this.store = new Corestore(backend)
      await this.store.ready()

      const t = timers || { setTimeout, clearTimeout, setInterval, clearInterval }
      let pushSeams = push
      if (push && push.enabled === true) {
        this.push = new PushClient({ call: jsonCall(http.request, { signal: calls.signal }), kv: this.kv, now, timers: t, delay: push.delay })
        await this.push.ready()
        pushSeams = this.push.seams()
      }
      const blind = blindPeer
        ? relayBlindPeer({ publicKey: blindPeer.publicKey, links: blindPeer.links || relay.links, post, stamp: blindPeer.stamp, powBits: blindPeer.powBits, timers: t })
        : null
      this.messenger = new Messenger({
        identity,
        store: this.store,
        kv: this.kv,
        createSwarm: relaySwarmFactory({ links: relay.links, timers: t, startDelay: relay.startDelay }),
        mailbox: {
          post,
          // Group link reads, under their own class (http.js, v3/link-schedule.js).
          linkPost: corePost(http.request, { signal: calls.signal, classes: LINK_ROUTE_CLASSES }),
          stamp: mailbox.stamp || ((box, to, opts) => stampDeposit(box, to, { bits: mailbox.powBits, ...opts })),
          powBits: mailbox.powBits
        },
        blindPeer: blind,
        push: pushSeams,
        hooks,
        now,
        timers: t,
        random,
        acceptInvite: acceptInvite || holdStrangers(isContact),
        // Deleting a conversation purges its cores and compacts both databases now.
        purgeCore: (discoveryKey) => retention.purgeCore(this.store, discoveryKey),
        compact: () => this.kv.db.sweep(),
        media,
        options: { ...options, sessions: { activeOnly: true, max: sessions.max || DEFAULT_MAX_ONLINE } }
      })
      report('messenger')({ phase: 'start', done: 0, total: 0 })
      await this.messenger.ready()
      report('messenger')({ phase: 'done', done: 0, total: 0 })
      this.opened = true
      return this.messenger
    },

    /** Drop blocks [start, end) of a core and their records now (the caller's retention). */
    clearBlocks (core, start, end) {
      return retention.clearBlocks(this.store, core, start, end)
    },

    /**
     * Delete one conversation on this device, for good (W11's delete, and
     * W8's pass for conversations the person was removed from): offline,
     * sending stopped, cores and records purged, never re-created from
     * mailbox or peer traffic unless the person starts or accepts it again
     * (v3/deletion.js). Opens storage if it isn't open yet.
     */
    async deleteConversation (conversationId) {
      const messenger = await this.open()
      return messenger.deleteConversation(conversationId)
    },

    /** Delete one core's storage; every session of it must be closed first. */
    purgeCore (discoveryKey) {
      return retention.purgeCore(this.store, discoveryKey)
    },

    async close () {
      calls.abort()
      if (this.push) this.push.close()
      if (this._opening) await this._opening.catch(() => {})
      if (this.messenger) await this.messenger.close()
      if (this.store) await this.store.close()
      if (this.kv) await this.kv.close()
    },

    /** Close and delete both databases (sign-out, or the user deleting chats). */
    async purge () {
      await this.close()
      const factory = { indexedDB: storage.indexedDB }
      await IdbStorage.purge(name, factory)
      await IdbStorage.purge(name + '.kv', factory)
    }
  }
  return web
}

module.exports = { createWebMessenger, DEFAULT_DB }
