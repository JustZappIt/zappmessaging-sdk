'use strict'

/**
 * The one-time, receive-only v2 import session (plan c2 option b, PR M10b).
 *
 * For up to 7 days after someone moves to the web, it lets them receive
 * what their contacts' phone apps still send over v2, and import it. It runs
 * once: when it ends (the person ends it, or 7 days pass) it never runs
 * again. It needs no phone change: to the phones it looks like the person's
 * own phone coming online.
 *
 *   const session = new ImportSession({
 *     identity,                                  // the v2 identity key pair (the chat key)
 *     kv,                                        // W8's sealed IdbKV
 *     relay: { links },                          // () => a link source that is Nym or waits (W7)
 *     http: { request },                         // W7's transport.request
 *     blindPeer: { publicKey },                  // where phones' cores are read from (M9)
 *     store,                                     // a Corestore, for M9's reads
 *     importer: async (target, records, meta) => {}   // W16: insert-if-absent by id
 *   })
 *   session.on('status', s => ...)               // ImportStatus
 *   session.on('progress', p => ...)             // ImportProgress
 *   await session.start({ contacts, links, name })
 *   await session.addContacts([...]); await session.addLink(link)
 *   await session.end()                          // for good
 *   await session.close()                        // the app closing; resumes within the window
 *
 * What it does, and nothing more:
 * - Lookups only: it joins the v2 DM topic of each contact the person
 *   re-added (H1) and the topic of each group it is admitted to through a
 *   pasted link (H5) as a client (`server: false`). It never announces, never
 *   listens, never joins the personal topic.
 * - Receive only (receiver.js): it sends no v2 message, receipt, presence or
 *   core key; the only bytes it writes on a v2 connection are pongs.
 * - Requests it does make (all over Nym, nym-only.js): the link-join request
 *   (H5) into the link's mailbox, and the signed list/ack of the identity's
 *   v2 mailbox, which is where the creator's phone re-sends the group invite.
 * - Nym only: the relay link and every call go over Nym; if Nym is down the
 *   session waits, and it never falls back to direct.
 * - What arrives goes to `importer`: live frames as they come (via 'live'),
 *   and the cores the phones name (`__core_keys`, direct invites, the
 *   creator's core) through M9's HistoryRecovery (via 'core'), all tagged
 *   origin 'session'.
 */

const EventEmitter = require('bare-events')
const b4a = require('b4a')
const { RelaySwarm } = require('../browser/relay-swarm')
const { deriveDirectChatTopic } = require('../rooms')
const { ImportWindow, ImportSessionError } = require('./window')
const { nymOnlyLinks, nymOnlyCall, MisrouteError } = require('./nym-only')
const { V2Reader, classify } = require('./receiver')
const links = require('./links')

const MINUTE = 60 * 1000
const HEX32 = /^[0-9a-f]{64}$/

const DEFAULTS = Object.freeze({
  tickMs: MINUTE, // the window's clock, link resends and drains are checked this often
  drainMs: 5 * MINUTE, // the mailbox, normally
  fastDrainMs: 30 * 1000, // ... and for a while after a link request went out
  fastWindowMs: 10 * MINUTE,
  recoverDelayMs: 2000, // cores named close together go in one run
  recoverRetryMs: MINUTE,
  refusedRetryMs: 30 * 1000, // a link that wasn't over Nym: ask the source again after this
  rescanMs: 6 * 60 * MINUTE, // a core named again after this is read again
  maxContacts: 200,
  maxCores: 200,
  maxSeenIds: 50000,
  maxInvites: 50
})

/**
 * @typedef {'new' | 'running' | 'waiting' | 'paused' | 'ended'} ImportState
 *   new: never started; running: up, over a Nym link; waiting: up, but no Nym
 *   link yet (or Nym is down); paused: closed within the window; ended: final.
 * @typedef {object} ImportStatus
 * @property {ImportState} state
 * @property {number|null} startedAt
 * @property {number|null} endsAt
 * @property {number|null} endedAt
 * @property {'user'|'limit'|'clock'|'corrupt'|null} endReason
 * @property {number} remainingMs
 * @property {'misrouted'|null} error a call came back over something other than Nym; the network is stopped
 * @property {{ links: number, refused: number }} route Nym links open; links refused for not being Nym
 * @property {number} contacts
 * @property {number} peers phones connected now
 * @property {{ linkId: string, nameHint: string|null, status: string }[]} links
 *   status: requested | pending_approval | joined | expired | inactive | full | declined | malformed | ...
 * @property {{ topic: string, name: string|null, members: number }[]} groups
 * @property {{ kind: 'direct'|'group', from: string, name: string|null }[]} invites v2 invites seen in the mailbox that no link asked for
 * @property {{ live: number, fromCores: number, coresQueued: number, coresRead: number, drains: number }} counts
 *
 * @typedef {{ type: 'direct', contact: string }
 *   | { type: 'group', topic: string, name: string|null, creatorKey: string, members: string[] }} ImportTarget
 * @typedef {{ origin: 'session', via: 'live'|'core', peer: string, core?: string }} ImportMeta
 * @typedef {{ phase: 'cores', done: number, total: number }} ImportProgress
 */

class ImportSession extends EventEmitter {
  constructor ({ identity, kv, relay = {}, http = {}, blindPeer = null, store = null, importer, recovery = null, now = Date.now, monotonic, timers, options = {} }) {
    super()
    if (!identity || !b4a.isBuffer(identity.publicKey) || !b4a.isBuffer(identity.secretKey)) throw new TypeError('import session: identity is required')
    if (typeof relay.links !== 'function') throw new TypeError('import session: relay.links() is required')
    if (typeof http.request !== 'function') throw new TypeError('import session: http.request() is required')
    if (typeof importer !== 'function') throw new TypeError('import session: importer() is required')
    if (!recovery && (!blindPeer || !store)) throw new TypeError('import session: blindPeer and store are required')
    this.identity = identity
    this.self = b4a.toString(identity.publicKey, 'hex')
    this.importer = importer
    this.now = now
    this.timers = timers || { setTimeout, clearTimeout, setInterval, clearInterval }
    this.options = { ...DEFAULTS, ...options }
    this.window = new ImportWindow({ kv, now, monotonic, limitMs: options.limitMs })
    this._links = relay.links
    this._request = http.request
    this._blindPeer = blindPeer
    this._store = store
    this._recovery = recovery
    this._ownsRecovery = !recovery
    this._net = null // { swarm, abort, call, tick, endTimer }
    this._op = Promise.resolve()
    this._importing = Promise.resolve()
    this._error = null
    this._nymLinks = 0
    this._refused = 0
    this._peers = new Map() // connection -> peer hex
    this._seenIds = new Set()
    this._groupCores = new Map() // topic -> [{ peer, key }], named before the session was admitted
    this._draining = false
    this._sending = false
    this._lastDrain = 0
    this._fastUntil = 0
    this._recovering = false
    this._recoverTimer = null
    this.counts = { live: 0, fromCores: 0, coresRead: 0, drains: 0 }
  }

  get data () {
    return this.window.state ? this.window.state.data : null
  }

  /** @returns {Promise<ImportStatus>} */
  async status () {
    if (!this.window.started) await this.window.load()
    return this._snapshot()
  }

  /**
   * Start it, or resume it within its window. Throws ImportSessionError
   * 'ENDED' once it has ended. Persisted before anything touches the network.
   * @param {{ contacts?: string[], links?: string[], name?: string }} [o]
   * @returns {Promise<ImportStatus>}
   */
  start ({ contacts = [], links: pasted = [], name = null } = {}) {
    return this._serial(async () => {
      await this.window.begin({ contacts: [], links: [], groups: [], cores: [], seen: {}, invites: [], name: null })
      if (name && typeof name === 'string') this.data.name = name.slice(0, 64)
      const added = this._addContacts(contacts)
      await this.window.save()
      if (!this._net) this._open()
      else for (const contact of added) this._join(deriveDirectChatTopic(this.self, contact))
      for (const link of pasted) await this._addLink(link)
      this._emitStatus()
      return this._snapshot()
    })
  }

  /** More contacts copied from the old app (H1), while it runs. */
  addContacts (contacts) {
    return this._serial(async () => {
      this._requireRunning()
      const added = this._addContacts(contacts)
      await this.window.save()
      for (const contact of added) this._join(deriveDirectChatTopic(this.self, contact))
      this._emitStatus()
      return added.length
    })
  }

  /**
   * Ask to join a group through a link someone else shared (H5).
   * @returns {Promise<{ status: string, linkId?: string }>} requested, or why not (expired, malformed, ...)
   */
  addLink (link) {
    return this._serial(async () => {
      this._requireRunning()
      const result = await this._addLink(link)
      this._emitStatus()
      return result
    })
  }

  /** End it for good: it can never run again. */
  end () {
    return this._serial(async () => {
      if (!this.window.started) await this.window.load()
      await this.window.end('user')
      await this._shutdown()
      this._emitStatus()
      return this._snapshot()
    })
  }

  /** Stop for now (the app is closing). Within the window, start() resumes it. */
  close () {
    return this._serial(() => this._shutdown())
  }

  _serial (fn) {
    const run = this._op.then(fn)
    this._op = run.catch(() => {})
    return run
  }

  _requireRunning () {
    if (this.window.ended) throw new ImportSessionError('ENDED', 'The import session has ended and cannot run again')
    if (!this._net) throw new ImportSessionError('NOT_RUNNING', 'Start the import session first')
  }

  _addContacts (contacts) {
    const added = []
    for (const raw of contacts || []) {
      const key = typeof raw === 'string' ? raw.toLowerCase().replace(/^0x/, '') : ''
      if (!HEX32.test(key) || key === this.self || this.data.contacts.includes(key)) continue
      if (this.data.contacts.length >= this.options.maxContacts) break
      this.data.contacts.push(key)
      added.push(key)
    }
    return added
  }

  async _addLink (link) {
    const name = this.data.name || this.self.slice(0, 8)
    const prepared = typeof link === 'string' ? links.prepareJoin(link, { identity: this.identity, joinerName: name, now: this.now() }) : { status: 'malformed' }
    if (prepared.status !== 'requested') return { status: prepared.status, linkId: prepared.linkId }
    const record = prepared.record
    const existing = this.data.links.find(r => r.linkId === record.linkId)
    if (existing) return { status: existing.status, linkId: existing.linkId }
    if (this.data.links.length >= links.MAX_LINKS) return { status: 'too_many', linkId: record.linkId }
    this.data.links.push(record)
    await this.window.save()
    // Not awaited: a call can wait for Nym for as long as Nym is down, and
    // nothing serial (end, close) may wait behind it.
    this._sendLinks().catch((err) => this._warn(err))
    return { status: 'requested', linkId: record.linkId }
  }

  // ── Network ───────────────────────────────────────────────────────────────

  _open () {
    const abort = new AbortController()
    const call = nymOnlyCall(this._request, { signal: abort.signal, onMisroute: (err) => this._misrouted(err) })
    const source = nymOnlyLinks(this._links(), {
      timers: this.timers,
      retryMs: this.options.refusedRetryMs,
      onLink: (open) => { this._nymLinks += open ? 1 : -1; this._emitStatus() },
      onRefused: () => { this._refused++; this._emitStatus() }
    })
    const swarm = new RelaySwarm({ source, keyPair: this.identity, firewall: (key) => !this._allowed(b4a.toString(key, 'hex')), timers: this.timers })
    swarm.on('connection', (conn, info) => this._onConnection(conn, info))
    this._net = { swarm, abort, call, tick: null, endTimer: null }
    this._error = null
    for (const contact of this.data.contacts) this._join(deriveDirectChatTopic(this.self, contact))
    for (const group of this.data.groups) this._join(b4a.from(group.topic, 'hex'))
    this._net.tick = this.timers.setInterval(() => this._tick(), this.options.tickMs)
    this._net.endTimer = this.timers.setTimeout(() => this._tick(), Math.max(0, this.window.remaining()) + 1)
    this._lastDrain = 0
    this._tick()
    if (this.data.cores.length) this._scheduleRecover(0)
  }

  _join (topic) {
    if (this._net) this._net.swarm.join(topic, { server: false, client: true })
  }

  async _shutdown () {
    const net = this._net
    if (!net) return
    this._net = null
    net.abort.abort()
    this.timers.clearInterval(net.tick)
    this.timers.clearTimeout(net.endTimer)
    if (this._recoverTimer) this.timers.clearTimeout(this._recoverTimer)
    this._recoverTimer = null
    for (const conn of this._peers.keys()) conn.destroy()
    this._peers.clear()
    await net.swarm.destroy().catch(() => {})
    if (this._recovery && this._ownsRecovery) await this._recovery.close().catch(() => {})
    if (this._ownsRecovery) this._recovery = null
    await this._importing.catch(() => {})
  }

  _misrouted () {
    this._error = 'misrouted'
    this._serial(() => this._shutdown()).then(() => this._emitStatus(), () => {})
  }

  async _tick () {
    if (!this._net) return
    try {
      if (await this.window.check()) {
        await this._serial(() => this._shutdown())
        this._emitStatus()
        return
      }
      this._sendLinks().catch((err) => this._warn(err))
      const every = this.now() < this._fastUntil ? this.options.fastDrainMs : this.options.drainMs
      if (this.now() - this._lastDrain >= every) await this._drain()
    } catch (err) {
      this._warn(err)
    }
  }

  /** A failure worth telling W16 about (a misroute already stopped the network). */
  _warn (err) {
    if (err instanceof MisrouteError || (err && err.name === 'AbortError')) return
    this.emit('warning', err)
  }

  _allowed (peer) {
    if (!this.data) return false
    return this.data.contacts.includes(peer) || this.data.groups.some(g => g.members.includes(peer))
  }

  _onConnection (conn, info) {
    const peer = b4a.toString(info.publicKey, 'hex')
    conn.on('error', () => {})
    if (!this._net || !this._allowed(peer)) return conn.destroy()
    const reader = new V2Reader(conn, (value) => this._onFrame(peer, value))
    this._peers.set(conn, peer)
    conn.once('close', () => {
      reader.detach()
      this._peers.delete(conn)
      this._emitStatus()
    })
    this._emitStatus()
  }

  _groupByTopic (topic) {
    return this.data.groups.find(g => g.topic === topic) || null
  }

  _onFrame (peer, value) {
    if (!this._net) return
    const frame = classify(value, peer, (topic) => this._groupByTopic(topic))
    if (frame.kind === 'message') {
      // A DM only from a contact the person re-added: a group member who
      // isn't one is let in for the group only.
      if (frame.target.type === 'direct' && !this.data.contacts.includes(peer)) return
      frame.record.isFromMe = false
      this._import(frame.target, [frame.record], { via: 'live', peer })
    } else if (frame.kind === 'core-keys') {
      for (const { wireId, key } of frame.cores) this._namedCore(peer, wireId, key)
      this._saveSoon()
    } else if (frame.kind === 'invite') {
      this._serial(() => this._onInvite(frame.invite, peer)).catch(() => {})
    }
  }

  /** A core `peer` named: its DM core, or its core in a group (keyed by topic). */
  _namedCore (peer, wireId, key) {
    if (HEX32.test(wireId)) {
      const group = this._groupByTopic(wireId)
      if (group) {
        if (group.members.includes(peer)) this._queueCore({ contact: peer, key, group: group.groupId })
        return
      }
      // A group we aren't admitted to (yet): kept in memory for if we are.
      const held = this._groupCores.get(wireId) || []
      if (held.length < 16 && this._groupCores.size < 64) held.push({ peer, key })
      this._groupCores.set(wireId, held)
      return
    }
    this._queueCore({ contact: peer, key })
  }

  _queueCore (job) {
    // A DM core only from a contact the person re-added (not a group member,
    // and not a stranger's direct invite in the mailbox).
    if (!job.group && !this.data.contacts.includes(job.contact)) return
    const cores = this.data.cores
    if (cores.some(c => c.key === job.key)) return
    const seen = this.data.seen[job.key]
    if (seen && this.now() - seen < this.options.rescanMs) return
    if (cores.length >= this.options.maxCores) return
    cores.push(job)
    this._scheduleRecover(this.options.recoverDelayMs)
  }

  _saveSoon () {
    this.window.save().catch(() => {})
  }

  // ── Status ────────────────────────────────────────────────────────────────

  _snapshot () {
    const s = this.window.state
    const d = s ? s.data : null
    let state = 'new'
    if (s && s.endedAt !== null) state = 'ended'
    else if (s && !this._net) state = 'paused'
    else if (s) state = this._nymLinks > 0 ? 'running' : 'waiting'
    return {
      state,
      startedAt: s ? s.startedAt : null,
      endsAt: s ? s.endsAt : null,
      endedAt: s ? s.endedAt : null,
      endReason: s ? s.endReason : null,
      remainingMs: this.window.remaining(),
      error: this._error,
      route: { links: Math.max(0, this._nymLinks), refused: this._refused },
      contacts: d ? d.contacts.length : 0,
      peers: new Set(this._peers.values()).size,
      links: d ? d.links.map(r => ({ linkId: r.linkId, nameHint: r.nameHint, status: r.status })) : [],
      groups: d ? d.groups.map(g => ({ topic: g.topic, name: g.name, members: g.members.length })) : [],
      invites: d ? d.invites.map(i => ({ ...i })) : [],
      counts: { ...this.counts, coresQueued: d ? d.cores.length : 0 }
    }
  }

  _emitStatus () {
    this.emit('status', this._snapshot())
  }
}

Object.assign(ImportSession.prototype, require('./importing'), require('./inbox'))

module.exports = { ImportSession, ImportSessionError, DEFAULTS }
