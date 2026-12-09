'use strict'

/**
 * What the v3 API keeps, in its own RocksDB next to the blind peer's
 * storage. Every entry is keyed by a core key and nothing else: no identity,
 * no IP, no session key is ever written here.
 *
 *   h:<core>  hold: { seq, ts, start, budget, tokens, acks, createdAt,
 *             heldAt, aged, floor }          until acked or aged out
 *   s:<core>  stub after a purge: { lastSeq, at, floor }       30 days
 *   a:<core>  arrival checkpoints: { cp: [[length, at], …] }   with the core
 *   t:<core>  v2 tombstone: { lastSeen }    30 days after the last register
 *   m:<name>  this module's own markers (deployedAt)
 *
 * `floor` in a stub is a block count, the length aging had cleared: a hold
 * that comes back after a purge can't make the blind peer fetch blocks that
 * already aged out.
 */

const fs = require('fs')
const RocksDB = require('rocksdb-native')

const KINDS = new Set(['h', 's', 'a', 't'])
const HEX32 = /^[0-9a-f]{64}$/

function keyOf (kind, core) {
  if (!KINDS.has(kind)) throw new Error('state: unknown kind ' + kind)
  if (typeof core !== 'string' || !HEX32.test(core)) throw new Error('state: bad core key')
  return kind + ':' + core
}

class BlindApiState {
  constructor (directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.db = new RocksDB(directory)
    this.closed = false
  }

  ready () {
    return this.db.ready()
  }

  async get (kind, core) {
    const raw = await this.db.get(keyOf(kind, core))
    return raw ? JSON.parse(raw.toString()) : null
  }

  async put (kind, core, value) {
    await this.db.put(keyOf(kind, core), JSON.stringify(value))
  }

  async del (kind, core) {
    await this.db.delete(keyOf(kind, core))
  }

  /** Every entry of one kind: [core, value]. */
  async * scan (kind) {
    if (!KINDS.has(kind)) throw new Error('state: unknown kind ' + kind)
    for await (const { key, value } of this.db.iterator({ gte: kind + ':', lt: kind + ';' })) {
      if (this.closed) return
      yield [key.toString().slice(2), JSON.parse(value.toString())]
    }
  }

  async getMeta (name) {
    const raw = await this.db.get('m:' + name)
    return raw ? JSON.parse(raw.toString()) : null
  }

  async putMeta (name, value) {
    await this.db.put('m:' + name, JSON.stringify(value))
  }

  async close () {
    if (this.closed) return
    this.closed = true
    await this.db.close()
  }
}

module.exports = { BlindApiState }
