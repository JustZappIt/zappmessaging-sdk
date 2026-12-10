/**
 * IdbStorage: an IndexedDB storage backend for Corestore / Hypercore in a
 * browser, sealed at rest.
 *
 * The pinned Corestore (7.9) stores everything through hypercore-storage 2.x,
 * which talks to rocksdb-native 3.x. That is the seam: hypercore-storage takes
 * an already-open RocksDB-like object in place of a directory, so this class
 * implements the part of the rocksdb-native session API that hypercore-storage
 * and Corestore call, on IndexedDB:
 *
 *   const store = new Corestore(new IdbStorage('zapp-chat', { key }))
 *
 * In a browser bundle, `rocksdb-native` must also resolve to this module (it
 * exports `ColumnFamily` for that) and `device-file` to a stub; that wiring is
 * M5's browser seams. Under Node both resolve to the real packages and only
 * the object passed in is used.
 *
 * Options:
 *   key        32 bytes, required. Everything is sealed under keys derived
 *              from it (see seal.js). The caller owns and supplies it (W8);
 *              it is never stored.
 *   indexedDB  IDBFactory, defaults to globalThis.indexedDB.
 *   onerror    called with every storage error, including background ones;
 *              err.code === 'STORAGE_QUOTA_EXCEEDED' when the browser is full.
 *   onprogress called while ready() decrypts the index, which takes seconds
 *              for a large store: { phase: 'decrypt' | 'done', done, total }
 *              (records), first with done 0, then every 4096, then 'done'.
 *   cacheBytes plaintext value cache size, default 8 MiB.
 *   locks      a Web Locks LockManager, defaults to navigator.locks. A second
 *              open of the same database fails with STORAGE_LOCKED while the
 *              first is open; null turns the check off.
 *
 * Retention hooks: Hypercore's clear() and purge() and Corestore's core
 * deletion arrive here as deletes and range deletes; their records leave
 * IndexedDB once no open reader can still see them (normally within 250 ms).
 * `await db.compactRange()` (or `sweep()`) deletes them now; `purge()` and
 * `IdbStorage.purge(name)` delete the whole database.
 */

const { State } = require('./state')
const { ReadBatch, WriteBatch } = require('./batch')
const Iterator = require('./iterator')
const idb = require('./idb')

class ColumnFamily {
  constructor (name, opts) {
    this.name = name
    this.opts = opts
  }
}

class IdbStorage {
  constructor (name, opts = {}) {
    const { state = null, snapshot = null } = opts
    this._state = state || new State(name, opts)
    this._root = state === null
    this._snapshot = snapshot
    this._index = 0 // -1 once closed; hypercore-storage reads it
    this._refs = 0
    if (snapshot !== null) snapshot.refs++
  }

  static ColumnFamily = ColumnFamily
  static IdbStorageError = idb.IdbStorageError
  static CODES = idb.CODES

  /** Delete a database without opening it (no key needed). */
  static purge (name, opts = {}) {
    return idb.deleteDatabase(idb.factoryFrom(opts), name)
  }

  get opened () {
    return this._state.opened
  }

  get closed () {
    return this._root ? this._state.closed : this._index === -1
  }

  get path () {
    return this._state.path
  }

  get snapshotted () {
    return this._snapshot !== null
  }

  isRoot () {
    return this._root
  }

  session ({ snapshot = this._snapshot !== null } = {}) {
    maybeClosed(this)
    let snap = null
    if (snapshot) snap = this._snapshot || this._state.snapshot()
    return new IdbStorage(null, { state: this._state, snapshot: snap })
  }

  columnFamily () {
    // One namespace: hypercore-storage opens a single column family.
    return this.session()
  }

  snapshot () {
    return this.session({ snapshot: true })
  }

  ready () {
    return this._state.ready()
  }

  async close () {
    if (this._index !== -1) {
      this._index = -1
      this._releaseSnapshot()
    }
    if (this._root) await this._state.close()
  }

  _releaseSnapshot () {
    const snap = this._snapshot
    if (snap === null) return
    if (--snap.refs === 0) this._state.unpin(snap.epoch)
  }

  suspend () {
    maybeClosed(this)
    return this._state.drain()
  }

  resume () {
    maybeClosed(this)
    return Promise.resolve()
  }

  isIdle () {
    return this._refs === 0
  }

  idle () {
    return this._state.drain()
  }

  flush () {
    maybeClosed(this)
    return this._state.drain()
  }

  /** RocksDB reclaims space here; this deletes every collectable record now. */
  async compactRange () {
    maybeClosed(this)
    await this._state.ready()
    await this._state.drain()
    await this._state.collect()
  }

  /** Retention hook: like compactRange, and reports how many records went. */
  async sweep () {
    maybeClosed(this)
    await this._state.ready()
    return { deleted: await this._state.collect(), ...this._state.stats() }
  }

  /** Close every session and delete the whole database. Root only. */
  async purge () {
    if (!this._root) throw new Error('purge() is only available on the root session')
    this._index = -1
    await this._state.purge()
  }

  stats () {
    return this._state.stats()
  }

  iterator (range, opts) {
    maybeClosed(this)
    return new Iterator(this, { ...range, ...opts })
  }

  read (opts) {
    maybeClosed(this)
    return new ReadBatch(this, opts)
  }

  write (opts) {
    maybeClosed(this)
    return new WriteBatch(this, opts)
  }

  get (key) {
    const batch = this.read({ autoDestroy: true })
    const value = batch.get(key)
    batch.tryFlush()
    return value
  }

  async put (key, value) {
    const batch = this.write({ autoDestroy: true })
    batch.tryPut(key, value)
    await batch.flush()
  }

  async delete (key) {
    const batch = this.write({ autoDestroy: true })
    batch.tryDelete(key)
    await batch.flush()
  }

  async deleteRange (start, end) {
    const batch = this.write({ autoDestroy: true })
    batch.tryDeleteRange(start, end)
    await batch.flush()
  }

  _ref () {
    this._refs++
  }

  _unref () {
    this._refs--
  }
}

function maybeClosed (db) {
  if (db._state.closing || db._index === -1) throw new Error('RocksDB session is closed')
}

module.exports = IdbStorage
