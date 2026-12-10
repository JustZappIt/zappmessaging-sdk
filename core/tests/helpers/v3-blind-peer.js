'use strict'

/**
 * An in-process stand-in for the v3 blind peer (M8 builds the real one). It
 * enforces the spec's checks with the same code the server will share
 * (hold.js), so the client is tested against them:
 *
 * - `hold`: the manifest hashes to the core and is quorum 1 with one ed25519
 *   signer; the signature; `ts` within 10 minutes; `seq` above the last one,
 *   which survives a purge as a stub (T-15). An empty token list purges.
 * - `ack`: only with a token whose hash the current hold lists; acked
 *   prefixes are cleared, and a core every recipient acked is purged.
 * - `addCore`: only after a valid hold, and blocks beyond the declared
 *   budget are refused. Blocks are stored from the current hold's `start`.
 * - Links are NoiseSecretStreams under the client's key, so the client sees
 *   the blind peer's key as the remote key, as with the real one.
 *
 * Everything it saw is logged for assertions. Nothing here touches a network.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const Corestore = require('corestore')
const NoiseSecretStream = require('@hyperswarm/secret-stream')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const hold = require('../../lib/v3/hold')

function refused (message) {
  const err = new Error(message)
  err.status = 403
  return err
}

class FakeBlindPeer {
  constructor ({ now = Date.now } = {}) {
    this.now = now
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-v3-bp-'))
    this.store = new Corestore(this.dir)
    this.keyPair = crypto.keyPair()
    this.records = new Map() // core hex -> { seq, start, budget, tokens: Set, acks: Map }
    this.stubs = new Map() // core hex -> lastSeq after a purge
    this.cores = new Map() // core hex -> Hypercore we pull
    this.links = []
    this.log = { holds: [], acks: [], refused: [], adds: [] }
    this.offline = false
  }

  transport () {
    return {
      publicKey: this.keyPair.publicKey,
      post: (route, body) => this.post(route, body),
      connect: ({ keyPair }) => this.connect(keyPair)
    }
  }

  async post (route, body) {
    if (this.offline) throw new Error('network down')
    if (route === hold.PATHS.HOLD) return this._hold(body)
    if (route === hold.PATHS.ACK) return this._ack(body)
    throw new Error('unknown route ' + route)
  }

  async _hold (body) {
    const record = this.records.get(body && body.core)
    let parsed
    try {
      parsed = hold.verifyHold(body, { now: this.now(), lastSeq: record ? record.seq : (this.stubs.get(body && body.core) ?? null) })
    } catch (err) {
      this.log.refused.push({ route: 'hold', reason: err.message, at: this.now() })
      throw refused(err.message)
    }
    this.log.holds.push({ ...parsed, at: this.now() })
    if (parsed.tokens.length === 0) {
      await this._purge(parsed.core, parsed.seq)
      return { ok: true, purged: true }
    }
    const acks = new Map()
    if (record) for (const t of parsed.tokens) if (record.acks.has(t)) acks.set(t, record.acks.get(t))
    this.records.set(parsed.core, { seq: parsed.seq, start: parsed.start, budget: parsed.budget, tokens: new Set(parsed.tokens), acks })
    this.stubs.delete(parsed.core)
    // Each hold says where to store from; a later one may start earlier.
    const core = this.cores.get(parsed.core)
    if (core) core.download({ start: parsed.start, end: -1 })
    await this._clear(parsed.core)
    return { ok: true }
  }

  async _ack (body) {
    let parsed
    try {
      parsed = hold.verifyAck(body)
    } catch (err) {
      this.log.refused.push({ route: 'ack', reason: err.message, at: this.now() })
      throw refused(err.message)
    }
    const record = this.records.get(parsed.core)
    if (!record || !record.tokens.has(parsed.tokenHash)) {
      this.log.refused.push({ route: 'ack', reason: 'token not held', core: parsed.core, at: this.now() })
      throw refused('ack: token not held')
    }
    record.acks.set(parsed.tokenHash, Math.max(record.acks.get(parsed.tokenHash) || 0, parsed.length))
    this.log.acks.push({ ...parsed, at: this.now() })
    await this._clear(parsed.core)
    return { ok: true }
  }

  /** Clear what every held token acked; purge when that is everything. */
  async _clear (coreHex) {
    const record = this.records.get(coreHex)
    const core = this.cores.get(coreHex)
    if (!record) return
    let min = Infinity
    for (const t of record.tokens) min = Math.min(min, record.acks.get(t) || 0)
    min = Math.max(min === Infinity ? 0 : min, record.start)
    if (!core) return
    await core.update({ wait: false }).catch(() => {})
    if (core.length > 0 && [...record.tokens].every(t => (record.acks.get(t) || 0) >= core.length)) {
      await this._purge(coreHex, record.seq)
      return
    }
    if (min > 0) await core.clear(0, Math.min(min, core.length)).catch(() => {})
  }

  async _purge (coreHex, lastSeq) {
    const core = this.cores.get(coreHex)
    this.records.delete(coreHex)
    this.stubs.set(coreHex, lastSeq)
    if (core) {
      this.cores.delete(coreHex)
      if (core.length) await core.clear(0, core.length).catch(() => {})
      await core.close().catch(() => {})
    }
  }

  /** Blocks of `coreHex` the blind peer still stores. */
  async storedBlocks (coreHex) {
    const core = this.cores.get(coreHex)
    if (!core) return 0
    let n = 0
    for (let i = 0; i < core.length; i++) if (await core.has(i)) n++
    return n
  }

  async connect (keyPair) {
    if (this.offline) throw new Error('network down')
    const client = new NoiseSecretStream(true, null, { keyPair })
    const server = new NoiseSecretStream(false, null, { keyPair: this.keyPair })
    client.rawStream.pipe(server.rawStream).pipe(client.rawStream)
    client.on('error', () => {})
    server.on('error', () => {})
    this.store.replicate(server)
    const link = { publicKey: b4a.toString(keyPair.publicKey, 'hex'), cores: [] }
    this.links.push(link)
    return {
      stream: client,
      addCore: (coreKey) => this._addCore(link, coreKey, server),
      close: async () => {
        client.destroy()
        server.destroy()
      }
    }
  }

  /** blind-peering's add-core for one link: pull `coreKey` over `stream`, after a valid hold. */
  async _addCore (link, coreKey, stream) {
    const hex = b4a.toString(coreKey, 'hex')
    const record = this.records.get(hex)
    if (!record) {
      this.log.refused.push({ route: 'add-core', reason: 'no hold', core: hex, at: this.now() })
      throw refused('add-core: no valid hold for this core')
    }
    link.cores.push(hex)
    this.log.adds.push({ core: hex, link: link.publicKey, at: this.now() })
    let core = this.cores.get(hex)
    if (!core) {
      core = this.store.get({ key: coreKey })
      await core.ready()
      this.cores.set(hex, core)
      core.on('download', () => {
        const r = this.records.get(hex)
        if (r && core.byteLength > r.budget) {
          this.log.refused.push({ route: 'add-core', reason: 'over budget', core: hex, at: this.now() })
          core.clear(0, core.length).catch(() => {})
        }
      })
    }
    core.download({ start: record.start, end: -1 })
    core.replicate(stream)
  }

  /**
   * Serve links that arrive over a DHT, as the real blind peer does (M8):
   * each connection replicates, and its `add-core` RPC requests are
   * add-cores. A refusal goes back as 'add-core refused: no-hold'.
   */
  serve (conn) {
    const c = require('compact-encoding')
    const ProtomuxRPC = require('protomux-rpc')
    const { AddCoreEncoding } = require('../../lib/browser/blind-peer-wire')
    conn.on('error', () => {})
    this.store.replicate(conn)
    const link = { publicKey: b4a.toString(conn.remotePublicKey, 'hex'), cores: [] }
    this.links.push(link)
    const rpc = new ProtomuxRPC(conn, { id: this.keyPair.publicKey, valueEncoding: c.none })
    rpc.respond('add-core', AddCoreEncoding, async (req) => {
      try {
        await this._addCore(link, req.key, conn)
      } catch (err) {
        throw new Error('add-core refused: no-hold')
      }
      const core = this.cores.get(b4a.toString(req.key, 'hex'))
      return { key: req.key, length: core.length, bytesAllocated: core.byteLength, updated: this.now(), active: this.now(), priority: 1, announce: false }
    })
  }

  async close () {
    for (const core of this.cores.values()) await core.close().catch(() => {})
    await this.store.close().catch(() => {})
    fs.rmSync(this.dir, { recursive: true, force: true })
  }
}

module.exports = { FakeBlindPeer }
