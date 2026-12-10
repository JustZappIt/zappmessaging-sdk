'use strict'

/**
 * Fakes for M10b's session tests: a relay link source the test feeds
 * sockets into, W7's request() in front of a v2 mailbox kept in memory
 * (the phones' signed list and ack, checked), M9's recovery as a recorder,
 * a Hyperswarm connection, and the test clocks.
 */

const EventEmitter = require('events')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const gl = require('../../lib/group-link')
const { encryptInvite, decryptInvite, authBytes } = require('../../lib/invite-mailbox')
const { MemoryKV } = require('../../lib/v3/memory-kv')
const { ImportSession } = require('../../lib/v2-import/session')
const { TYPE_JSON, TYPE_PING } = require('../../lib/v2-import/receiver')
const sodium = require('sodium-universal')

const hex = b => b4a.toString(b, 'hex')
const DAY = 24 * 60 * 60 * 1000

/** A WebSocket-shaped link, as W7's RelaySocket: `route` says how it travels. */
class FakeSocket extends EventEmitter {
  constructor (route) {
    super()
    if (route !== undefined) this.route = route
    this.binaryType = 'arraybuffer'
    this.readyState = 1
    this.sent = []
  }

  send (data) { this.sent.push(data) }
  close () { this.readyState = 3 }
  addEventListener (type, fn) { this.on(type, fn) }
  removeEventListener (type, fn) { this.off(type, fn) }
}

/** A link source (relay-links.js contract) the test hands links to. */
class FakeLinks {
  constructor () {
    this.hooks = new Set()
    this.started = 0
    this.stopped = 0
    this.reconnects = []
    this.cleanups = []
  }

  use (hook) { this.hooks.add(hook); return () => this.hooks.delete(hook) }
  start () { this.started++ }
  stop () { this.stopped++ }
  reconnect (ms) { this.reconnects.push(ms) }
  give (socket) {
    for (const hook of this.hooks) {
      const cleanup = hook(socket)
      if (cleanup) this.cleanups.push(cleanup)
    }
    return socket
  }
}

/** A v2 mailbox behind W7's request(): per-recipient entries; signed list and ack. */
class FakeMailbox {
  constructor () {
    this.boxes = new Map()
    this.calls = []
    this.route = 'nym'
    this.hold = false // true: calls wait, as W7 holds them while Nym is down
    this.held = []
  }

  deposit (sender, recipientHex, record) {
    const list = this.boxes.get(recipientHex) || []
    list.push({ id: hex(crypto.randomBytes(8)), envelope: encryptInvite(record, sender, recipientHex) })
    this.boxes.set(recipientHex, list)
  }

  request () {
    return async ({ cls, path, method, headers, body }, opts = {}) => {
      this.calls.push({ cls, path, body: JSON.parse(body) })
      if (this.hold) {
        return new Promise((resolve, reject) => {
          this.held.push(resolve)
          if (opts.signal) opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
        })
      }
      const json = this.answer(path, JSON.parse(body))
      return { status: 200, headers: [], body: new Uint8Array(b4a.from(JSON.stringify(json))), route: this.route }
    }
  }

  answer (path, body) {
    if (path === '/put') {
      const list = this.boxes.get(body.recipient) || []
      list.push({ id: hex(crypto.randomBytes(8)), envelope: body.envelope })
      this.boxes.set(body.recipient, list)
      return { ok: true }
    }
    const signature = b4a.from(body.signature, 'hex')
    const signed = authBytes(body.action, body.identity, body.timestamp, body.nonce, body.ids)
    if (!sodium.crypto_sign_verify_detached(signature, signed, b4a.from(body.identity, 'hex'))) throw new Error('bad mailbox signature')
    const list = this.boxes.get(body.identity) || []
    if (path === '/list') return { entries: list.map(e => ({ ...e })), more: false }
    if (path === '/ack') {
      this.boxes.set(body.identity, list.filter(e => !body.ids.includes(e.id)))
      return { ok: true }
    }
    throw new Error('unknown path ' + path)
  }

  /** What was deposited for `keyPair`, opened. */
  open (keyPair) {
    return (this.boxes.get(hex(keyPair.publicKey)) || []).map(e => decryptInvite(e.envelope, keyPair))
  }
}

/** M9's recovery, recording what it was asked to read. */
function fakeRecovery () {
  const runs = []
  return {
    runs,
    closed: 0,
    async recover (o) { runs.push(o.named); return { matched: new Map(), counts: {}, truncated: false } },
    async close () { this.closed++ }
  }
}

/** A Hyperswarm connection from `peer`: frames in, writes recorded. */
class FakeConn extends EventEmitter {
  constructor () {
    super()
    this.writes = []
    this.destroyed = false
  }

  write (buf) { this.writes.push(b4a.from(buf)); return true }
  destroy () { if (!this.destroyed) { this.destroyed = true; this.emit('close') } }
  json (value) { this.emit('data', frame(TYPE_JSON, b4a.from(JSON.stringify(value)))) }
  ping () { this.emit('data', frame(TYPE_PING, b4a.alloc(0))) }
}

function frame (type, body) {
  const out = b4a.alloc(5 + body.byteLength)
  const len = 1 + body.byteLength
  out[0] = len >>> 24; out[1] = (len >>> 16) & 255; out[2] = (len >>> 8) & 255; out[3] = len & 255
  out[4] = type
  out.set(body, 5)
  return out
}

/**
 * Test clocks that also follow real time (so the session's timers see time
 * pass), plus whatever a test adds: pass() moves both, `wall` the wall only.
 */
function clocks (wall = Date.UTC(2026, 11, 10)) {
  const origin = Date.now()
  const c = { wall, mono: 0 }
  c.now = () => c.wall + (Date.now() - origin)
  c.monotonic = () => c.mono + (Date.now() - origin)
  c.pass = (ms) => { c.wall += ms; c.mono += ms }
  return c
}

/** A session on the fakes. */
function session (t, { identity = crypto.keyPair(), kv = new MemoryKV(), c = clocks(), options = {}, mailbox = new FakeMailbox(), links = new FakeLinks() } = {}) {
  const imported = []
  const recovery = fakeRecovery()
  const s = new ImportSession({
    identity,
    kv,
    relay: { links: () => links },
    http: { request: mailbox.request() },
    recovery,
    importer: async (target, records, meta) => { imported.push({ target, records, meta }) },
    now: c.now,
    monotonic: c.monotonic,
    options: { tickMs: 20, drainMs: 50, fastDrainMs: 20, recoverDelayMs: 5, ...options }
  })
  const statuses = []
  s.on('status', st => statuses.push(st))
  t.after(() => s.close())
  return { s, identity, self: hex(identity.publicKey), kv, c, mailbox, links, imported, recovery, statuses }
}

/** A group someone else created, its link, and how its creator admits. */
function othersGroup ({ members = [], expiresAt = null, name = 'Hikers' } = {}) {
  const creator = crypto.keyPair()
  const material = gl.createLinkMaterial()
  const groupId = hex(crypto.randomBytes(32))
  const link = gl.buildLink({ secret: material.secret, rendezvousPublicKey: material.rendezvous.publicKey, expiresAt, nameHint: name })
  const linkId = hex(material.linkId)
  return {
    creator,
    creatorHex: hex(creator.publicKey),
    material,
    groupId,
    link,
    linkId,
    name,
    /** The invite the creator's phone re-sends (ipc-handler _ownerGroupInvite + viaLink). */
    invite (joinerHex, extra = {}) {
      const participants = [hex(creator.publicKey), ...members, joinerHex]
      return {
        type: 'group_invite',
        groupId,
        groupName: name,
        creatorKey: hex(creator.publicKey),
        participants,
        senderKey: hex(creator.publicKey),
        localCoreKey: hex(crypto.randomBytes(32)),
        viaLink: { linkId, admitSig: gl.signAdmit(material.rendezvous, { linkId, joinerKey: joinerHex, groupId, creatorKey: hex(creator.publicKey) }) },
        ...extra
      }
    }
  }
}

async function until (fn, { timeout = 5000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for ' + what)
}

module.exports = { FakeSocket, FakeLinks, FakeMailbox, FakeConn, fakeRecovery, clocks, session, othersGroup, until, frame, hex, DAY }
