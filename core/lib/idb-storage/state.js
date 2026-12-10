/**
 * Shared state behind every session of one IndexedDB-backed database.
 *
 * Storage keys are sealed, so IndexedDB can't order them. The ordered key
 * index lives in memory instead: a sorted array of hex keys plus a map from
 * key to record id, loaded and decrypted once at open. Values stay in
 * IndexedDB and are read on demand through a bounded plaintext cache.
 *
 * Values are immutable records under a random id: a put writes a new record
 * and the old one becomes garbage. Garbage is deleted once no reader that
 * could still see it is active (snapshots, iterators and read batches pin the
 * write epoch they read at), which gives snapshot reads for free. Garbage left
 * at close or after a crash is swept at the next open.
 */

const b4a = require('b4a')
const seal = require('./seal')
const idb = require('./idb')
const { Table, ValueCache } = require('./table')

const { IdbStorageError, CODES, META, IDX, VAL, CHECK_ID } = idb

const TAG_META = 0x6d // 'm'
const TAG_IDX = 0x69 // 'i'
const TAG_VAL = 0x76 // 'v'
const CHECK_PLAINTEXT = b4a.from('zapp-idb-storage/v1/check')
const DEFAULT_CACHE_BYTES = 8 * 1024 * 1024
const GC_DELAY_MS = 250
const LOCK_PREFIX = 'zapp-idb-storage:'

const toHex = (u) => b4a.toString(seal.toBuffer(u), 'hex')
const fromHex = (h) => {
  const out = new Uint8Array(h.length / 2)
  out.set(b4a.from(h, 'hex'))
  return out
}

function ad (tag, id) {
  const bytes = typeof id === 'string' ? b4a.from(id) : id
  const out = new Uint8Array(1 + bytes.byteLength)
  out[0] = tag
  out.set(bytes, 1)
  return out
}

const PROGRESS_EVERY = 4096

class State {
  constructor (name, opts = {}) {
    if (typeof name !== 'string' || name.length === 0) throw new TypeError('IdbStorage needs a database name')
    const keys = seal.deriveKeys(opts.key, name)

    this.name = name
    this.path = 'idb:' + name // hypercore-storage only joins and stats it
    this._factoryOpts = { indexedDB: opts.indexedDB }
    this._encKey = keys.enc
    this._idKey = keys.id
    this._onerror = typeof opts.onerror === 'function' ? opts.onerror : null
    this._onprogress = typeof opts.onprogress === 'function' ? opts.onprogress : null
    // One open copy per database: the in-memory index must be the only writer.
    // The Web Lock does what device-file's lock does for a directory store.
    this._locks = opts.locks !== undefined ? opts.locks : (globalThis.navigator && globalThis.navigator.locks) || null
    this._unlock = noop

    this.db = null
    this.opened = false
    this.closing = false
    this.closed = false
    this.lost = null

    this.table = new Table()
    this.cache = new ValueCache(opts.cacheBytes >= 0 ? opts.cacheBytes : DEFAULT_CACHE_BYTES)
    this.epoch = 0
    this.pins = new Map() // epoch -> active readers pinned at it
    this.garbage = [] // { rid, epoch }: unreferenced from `epoch` on

    this._queue = Promise.resolve()
    this._opening = null
    this._closing = null
    this._gcTimer = null
  }

  ready () {
    if (this._opening === null) this._opening = this._open()
    return this._opening
  }

  async _open () {
    const factory = idb.factoryFrom(this._factoryOpts)
    await this._lock()
    try {
      this.db = await idb.openDatabase(factory, this.name)
      this.db.onversionchange = () => this._lose(new IdbStorageError(CODES.CLOSED, 'The chat database was deleted or upgraded by another tab'))
      await this._checkKey()
      await this._load()
    } catch (err) {
      if (this.db) this.db.close()
      this.db = null
      this._unlock()
      throw idb.mapError(err, 'open')
    }
    this.opened = true
  }

  _lock () {
    if (!this._locks) return
    return new Promise((resolve, reject) => {
      this._locks.request(LOCK_PREFIX + this.name, { ifAvailable: true }, (lock) => {
        if (lock === null) {
          reject(new IdbStorageError(CODES.LOCKED, 'The chat database is already open in another tab or worker'))
          return
        }
        resolve()
        return new Promise((release) => { this._unlock = release })
      }).catch(reject)
    })
  }

  async _checkKey () {
    const tx = this.db.transaction([META, IDX], 'readonly')
    const [check, count] = await Promise.all([
      idb.request(tx.objectStore(META).get(CHECK_ID)),
      idb.request(tx.objectStore(IDX).count())
    ])
    const checkAd = ad(TAG_META, CHECK_ID)

    if (check === undefined) {
      if (count > 0) throw new IdbStorageError(CODES.CORRUPT, 'Chat database has records but no key check')
      const wtx = this.db.transaction(META, 'readwrite')
      wtx.objectStore(META).put(seal.seal(this._encKey, checkAd, CHECK_PLAINTEXT), CHECK_ID)
      await idb.txDone(wtx, 'key check')
      return
    }

    const plain = seal.open(this._encKey, checkAd, check)
    if (plain === null || !b4a.equals(plain, CHECK_PLAINTEXT)) {
      throw new IdbStorageError(CODES.BAD_KEY, 'Chat database does not open with this key')
    }
  }

  async _load () {
    const tx = this.db.transaction([IDX, VAL], 'readonly')
    const idxStore = tx.objectStore(IDX)
    const [ids, records, valIds] = await Promise.all([
      idb.request(idxStore.getAllKeys()),
      idb.request(idxStore.getAll()),
      idb.request(tx.objectStore(VAL).getAllKeys())
    ])

    // Opening decrypts the whole index (seconds for 150k keys, plan n), so
    // the caller can show progress.
    this._progress('decrypt', 0, ids.length)
    const entries = new Array(ids.length)
    for (let i = 0; i < ids.length; i++) {
      if (i > 0 && i % PROGRESS_EVERY === 0) this._progress('decrypt', i, ids.length)
      const kid = seal.toBuffer(ids[i])
      const plain = seal.open(this._encKey, ad(TAG_IDX, kid), records[i])
      if (plain === null || plain.byteLength < seal.ID_BYTES) throw corrupt('an index record does not open')
      const raw = plain.subarray(seal.ID_BYTES)
      if (!b4a.equals(seal.keyId(this._idKey, raw), kid)) throw corrupt('an index record is under the wrong id')
      entries[i] = [toHex(raw), toHex(plain.subarray(0, seal.ID_BYTES))]
    }
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

    const table = new Table(entries.map((e) => e[0]), new Map(entries))
    const stored = new Set(valIds.map(toHex))
    for (const rid of table.map.values()) {
      if (!stored.has(rid)) throw corrupt('a value record is missing')
    }
    this.table = table
    this._progress('done', ids.length, ids.length)

    // Values no index record points at: garbage from before a close or crash.
    const live = new Set(table.map.values())
    const orphans = [...stored].filter((rid) => !live.has(rid))
    if (orphans.length > 0) {
      const wtx = this.db.transaction(VAL, 'readwrite')
      const store = wtx.objectStore(VAL)
      for (const rid of orphans) store.delete(fromHex(rid))
      await idb.txDone(wtx, 'cleanup')
    }
  }

  _progress (phase, done, total) {
    if (this._onprogress === null) return
    try {
      this._onprogress({ phase, done, total })
    } catch (_) {
      // A failing progress callback must not fail the open.
    }
  }

  assertUsable () {
    if (this.lost) throw this.lost
    if (this.closed) throw new IdbStorageError(CODES.CLOSED, 'Chat database is closed')
  }

  // Readers ------------------------------------------------------------------

  pin () {
    const e = this.epoch
    this.pins.set(e, (this.pins.get(e) || 0) + 1)
    return e
  }

  unpin (e) {
    const n = (this.pins.get(e) || 0) - 1
    if (n > 0) this.pins.set(e, n)
    else this.pins.delete(e)
    this._scheduleGc()
  }

  snapshot () {
    this.table.frozen = true
    return { table: this.table, epoch: this.pin(), refs: 0 }
  }

  /** Values for record ids (undefined = absent key), in order; Buffers the caller owns. */
  async getValues (rids) {
    this.assertUsable()
    const out = new Array(rids.length).fill(null)
    const missing = []
    for (let i = 0; i < rids.length; i++) {
      if (rids[i] === undefined) continue
      const cached = this.cache.get(rids[i])
      if (cached !== undefined) out[i] = b4a.from(cached)
      else missing.push(i)
    }
    if (missing.length === 0) return out

    let records
    try {
      const store = this.db.transaction(VAL, 'readonly').objectStore(VAL)
      records = await Promise.all(missing.map((i) => idb.request(store.get(fromHex(rids[i])))))
    } catch (err) {
      throw idb.mapError(this.lost || err, 'read')
    }
    // A close while the read was in flight has wiped the keys: report that as
    // closed, not as a record that does not open.
    this.assertUsable()

    for (let j = 0; j < missing.length; j++) {
      const rid = rids[missing[j]]
      if (records[j] === undefined) throw corrupt('a value record is missing')
      const plain = seal.open(this._encKey, ad(TAG_VAL, fromHex(rid)), records[j])
      if (plain === null) throw corrupt('a value record does not open')
      out[missing[j]] = b4a.from(plain)
      this.cache.set(rid, plain)
    }
    return out
  }

  // Writers ------------------------------------------------------------------

  _enqueue (fn) {
    const p = this._queue.then(fn)
    this._queue = p.catch(() => {})
    return p
  }

  drain () {
    return this._queue
  }

  /**
   * Apply one write batch atomically. ops are { type: 'put', key, value } |
   * { type: 'del', key } | { type: 'range', start, end } with hex keys and
   * owned value Buffers, in batch order.
   */
  write (ops) {
    return this._enqueue(() => this._commit(ops))
  }

  async _commit (ops) {
    this.assertUsable()
    const table = this.table

    const result = new Map() // hex key -> value Buffer | null (deleted)
    for (const op of ops) {
      if (op.type === 'put') result.set(op.key, op.value)
      else if (op.type === 'del') result.set(op.key, null)
      else if (op.end < op.start) {
        throw new Error('end key comes before start key') // as RocksDB: the batch is not applied
      } else if (op.start < op.end) {
        const [lo, hi] = table.range({ gte: op.start, lt: op.end })
        for (let i = lo; i < hi; i++) result.set(table.keys[i], null)
        for (const k of result.keys()) if (k >= op.start && k < op.end) result.set(k, null)
      }
    }

    const collect = this._collectable()
    if (result.size === 0 && collect.length === 0) return

    const puts = []
    const dels = []
    const dropped = []
    let tx
    try {
      tx = this.db.transaction([IDX, VAL], 'readwrite')
      const idxStore = tx.objectStore(IDX)
      const valStore = tx.objectStore(VAL)

      for (const [k, value] of result) {
        const old = table.map.get(k)
        const raw = b4a.from(k, 'hex')
        const kid = seal.keyId(this._idKey, raw)
        if (value === null) {
          if (old === undefined) continue
          idxStore.delete(kid)
          dels.push(k)
          dropped.push(old)
          continue
        }
        const rid = seal.randomId()
        idxStore.put(seal.seal(this._encKey, ad(TAG_IDX, kid), b4a.concat([rid, raw])), kid)
        valStore.put(seal.seal(this._encKey, ad(TAG_VAL, rid), value), rid)
        puts.push([k, toHex(rid), value])
        if (old !== undefined) dropped.push(old)
      }
      for (const g of collect) valStore.delete(fromHex(g.rid))
    } catch (err) {
      if (tx) try { tx.abort() } catch {}
      throw this._fail(idb.mapError(this.lost || err, 'write'))
    }

    try {
      await idb.txDone(tx, 'write')
    } catch (err) {
      throw this._fail(this.lost || err)
    }

    // Committed: make it visible.
    if (table.frozen) this.table = table.clone()
    this.table.remove(dels)
    this.table.insert(puts)
    this.epoch++
    for (const rid of dropped) {
      this.garbage.push({ rid, epoch: this.epoch })
      this.cache.delete(rid)
    }
    this._forget(collect)
    for (const [, rid, value] of puts) this.cache.set(rid, value)
    this._scheduleGc()
  }

  // Garbage ------------------------------------------------------------------

  _collectable () {
    if (this.garbage.length === 0) return []
    let min = Infinity
    for (const e of this.pins.keys()) if (e < min) min = e
    return this.garbage.filter((g) => g.epoch <= min)
  }

  _forget (collected) {
    if (collected.length === 0) return
    const gone = new Set(collected)
    this.garbage = this.garbage.filter((g) => !gone.has(g))
  }

  _scheduleGc () {
    if (this._gcTimer !== null || !this.opened || this.closing || this.lost) return
    if (this._collectable().length === 0) return
    this._gcTimer = setTimeout(() => {
      this._gcTimer = null
      this.collect().catch((err) => this._fail(err))
    }, GC_DELAY_MS)
    if (typeof this._gcTimer.unref === 'function') this._gcTimer.unref()
  }

  /** Delete every unreferenced value record now. Resolves with how many went. */
  collect () {
    return this._enqueue(() => this._collect())
  }

  async _collect () {
    if (this.lost || this.closed) return 0
    const collect = this._collectable()
    if (collect.length === 0) return 0
    try {
      const tx = this.db.transaction(VAL, 'readwrite')
      const store = tx.objectStore(VAL)
      for (const g of collect) store.delete(fromHex(g.rid))
      await idb.txDone(tx, 'cleanup')
    } catch (err) {
      throw idb.mapError(this.lost || err, 'cleanup')
    }
    this._forget(collect)
    return collect.length
  }

  // Lifecycle ----------------------------------------------------------------

  _fail (err) {
    if (this._onerror !== null) {
      try {
        this._onerror(err)
      } catch {}
    }
    return err
  }

  _lose (err) {
    if (this.lost || this.closed) return
    this.lost = err
    if (this.db) this.db.close()
    this._unlock()
    this._fail(err)
  }

  close () {
    if (this._closing === null) this._closing = this._close()
    return this._closing
  }

  async _close () {
    this.closing = true
    if (this._opening !== null) {
      try {
        await this._opening
      } catch {}
    }
    await this._queue
    if (this._gcTimer !== null) clearTimeout(this._gcTimer)
    this._gcTimer = null

    // Nothing reads after close, so every garbage record can go.
    this.pins.clear()
    if (this.db !== null && !this.lost) {
      try {
        await this._collect()
      } catch (err) {
        this._fail(err) // swept at the next open
      }
      this.db.close()
    }
    this._unlock()
    this.cache.clear()
    seal.wipe(this._encKey)
    seal.wipe(this._idKey)
    this.table = new Table()
    this.closed = true
  }

  /** Close, then delete the whole database. */
  async purge () {
    await this.close()
    await idb.deleteDatabase(idb.factoryFrom(this._factoryOpts), this.name)
  }

  stats () {
    return {
      keys: this.table.keys.length,
      garbage: this.garbage.length,
      cachedBytes: this.cache.bytes
    }
  }
}

function noop () {}

function corrupt (what) {
  return new IdbStorageError(CODES.CORRUPT, 'Chat database is damaged: ' + what)
}

module.exports = { State, toHex }
