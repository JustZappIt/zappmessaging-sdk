'use strict'

/**
 * The receive side of a v2 connection, and nothing else (plan c2 option b).
 *
 * A shipped phone that finds the session on a DM or group topic treats it as
 * the person's phone: it flushes the messages it queued for them, sends the
 * keys of its own cores (`__core_keys`, p2p-manager.js _sendCoreKeys), may
 * write a re-sent group invite live, and pings every 45 s. It drops a
 * connection that hasn't answered a ping for 90 s.
 *
 * V2Reader parses the phones' framing (socket-framing.js: uint32 BE length,
 * a type byte, the payload) and writes exactly one thing back: the 5-byte
 * pong to a ping, which keeps the connection open while the contact is
 * online so their live messages arrive too. It never writes a JSON frame, a
 * media request or a chunk, so the session sends no v2 message, receipt,
 * presence or core key: the phone keeps its queue (no delivery receipt ever
 * comes) and shows nothing beyond the connection itself. Frames from peers
 * that predate framing (raw JSON lines) aren't read; shipped phones frame.
 *
 * classify() turns one JSON frame into what the session acts on, with the
 * phones' own rules: a chat message's author is the Noise-authenticated
 * peer (HIGH-01), a group message must come from a member of a group the
 * session was admitted to, and controls never become messages.
 */

const b4a = require('b4a')
const { toMessage } = require('../v3/history-match')

const TYPE_JSON = 0x01
const TYPE_PING = 0x04
const TYPE_PONG = 0x05
// A record with its thumbnail is at most ~1.5 MiB (history-match MAX_RECORD);
// media chunks are 256 KiB. Anything bigger ends the connection.
const MAX_FRAME = 4 * 1024 * 1024
const PONG = Object.freeze([0, 0, 0, 1, TYPE_PONG])
const HEX32 = /^[0-9a-f]{64}$/
const MAX_CORE_KEYS = 64

const decoder = new TextDecoder('utf-8', { fatal: true })

class V2Reader {
  /**
   * @param {object} socket a Hyperswarm connection (data, close, write, destroy)
   * @param {(value: object) => void} onJSON each JSON frame, parsed
   */
  constructor (socket, onJSON) {
    this.socket = socket
    this.onJSON = onJSON
    this.pongs = 0
    this.frames = 0
    this._buf = b4a.alloc(0)
    this._dead = false
    this._ondata = (data) => this._data(data)
    socket.on('data', this._ondata)
  }

  _data (data) {
    if (this._dead) return
    if (this._buf.byteLength === 0 && data.byteLength > 0 && data[0] === 0x7b) return this._fail() // unframed legacy JSON
    this._buf = this._buf.byteLength ? b4a.concat([this._buf, data]) : data
    while (this._buf.byteLength >= 4) {
      const len = ((this._buf[0] << 24) >>> 0) + (this._buf[1] << 16) + (this._buf[2] << 8) + this._buf[3]
      if (len > MAX_FRAME) return this._fail()
      if (this._buf.byteLength < 4 + len) break
      const frame = this._buf.subarray(4, 4 + len)
      this._buf = this._buf.subarray(4 + len)
      if (len > 0) this._frame(frame)
      if (this._dead) return
    }
  }

  _frame (frame) {
    this.frames++
    const type = frame[0]
    if (type === TYPE_PING) {
      this.pongs++
      this.socket.write(b4a.from(PONG))
      return
    }
    if (type !== TYPE_JSON) return // media chunks and requests, pongs: nothing to do
    let value
    try {
      value = JSON.parse(decoder.decode(frame.subarray(1)))
    } catch (_) {
      return
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) this.onJSON(value)
  }

  _fail () {
    this._dead = true
    this._buf = b4a.alloc(0)
    this.socket.destroy()
  }

  detach () {
    this._dead = true
    this.socket.removeListener('data', this._ondata)
  }
}

/**
 * What one JSON frame from `peer` is.
 * @param {object} value
 * @param {string} peer the authenticated remote key (hex)
 * @param {(topicHex: string) => ({ topic: string, members: string[] } | null)} groupOf
 * @returns {{ kind: 'message', target: object, record: object }
 *   | { kind: 'core-keys', cores: { wireId: string, key: string }[] }
 *   | { kind: 'invite', invite: object }
 *   | { kind: 'ignore', reason: string }}
 */
function classify (value, peer, groupOf) {
  if (value.type === '__core_keys') {
    if (!value.cores || typeof value.cores !== 'object' || Array.isArray(value.cores)) return { kind: 'ignore', reason: 'invalid' }
    const cores = []
    for (const [wireId, key] of Object.entries(value.cores).slice(0, MAX_CORE_KEYS)) {
      const k = typeof key === 'string' ? key.toLowerCase() : ''
      if (wireId.length > 0 && wireId.length <= 256 && HEX32.test(k)) cores.push({ wireId: wireId.toLowerCase(), key: k })
    }
    return { kind: 'core-keys', cores }
  }
  if (value.type === 'group_invite') return { kind: 'invite', invite: value }
  if (value.type != null) return { kind: 'ignore', reason: 'control' }
  if (value.groupTopicHex != null) {
    const topic = typeof value.groupTopicHex === 'string' ? value.groupTopicHex.toLowerCase() : ''
    const group = HEX32.test(topic) ? groupOf(topic) : null
    if (!group) return { kind: 'ignore', reason: 'unknown-group' }
    if (!group.members.includes(peer)) return { kind: 'ignore', reason: 'not-member' }
    const { record, reject } = toMessage({ ...value, groupTopicHex: null, senderId: peer }, peer)
    if (!record) return { kind: 'ignore', reason: reject }
    return { kind: 'message', target: { type: 'group', topic: group.topic }, record }
  }
  // Pinned to the authenticated peer, as the phones do (HIGH-01).
  const { record, reject } = toMessage({ ...value, senderId: peer }, peer)
  if (!record) return { kind: 'ignore', reason: reject }
  return { kind: 'message', target: { type: 'direct', contact: peer }, record }
}

module.exports = { V2Reader, classify, MAX_FRAME, PONG, TYPE_JSON, TYPE_PING, TYPE_PONG }
