/**
 * Read and write batches with the rocksdb-native 3.x surface that
 * hypercore-storage 2.x uses: get / tryFlush / flush / destroy on reads,
 * try{Put,Delete,DeleteRange} / put / delete / deleteRange / flush on writes.
 *
 * Keys are copied (as hex) and values copied when they are added: callers
 * such as hypercore-storage encode keys into a shared slab and reuse it.
 */

const b4a = require('b4a')
const { toHex } = require('./state')

const EMPTY = b4a.alloc(0)

function keyHex (key) {
  return typeof key === 'string' ? b4a.toString(b4a.from(key), 'hex') : toHex(key)
}

function ownValue (value) {
  if (value === null || value === undefined) return b4a.from(EMPTY)
  if (typeof value === 'string') return b4a.from(value)
  return b4a.from(value) // copies
}

class Batch {
  constructor (db, opts = {}) {
    this._db = db
    this._autoDestroy = !!opts.autoDestroy
    this._destroyed = false
    this._request = null
    this._db._ref()
  }

  ready () {
    return this._db._state.ready()
  }

  _check () {
    if (this._request) throw new Error('Request already in progress')
    if (this._destroyed) throw new Error('Batch is destroyed')
  }

  flush () {
    this._check()
    this._request = this._run().finally(() => {
      this._request = null
      if (this._autoDestroy) this.destroy()
    })
    return this._request
  }

  tryFlush () {
    this.flush().catch(noop) // each queued promise carries its own error
  }

  destroy () {
    if (this._destroyed) return
    this._destroyed = true
    this._abort(new Error('Batch is destroyed'))
    this._db._unref()
  }
}

class ReadBatch extends Batch {
  constructor (db, opts) {
    super(db, opts)
    this._gets = []
  }

  get (key) {
    this._check()
    return new Promise((resolve, reject) => {
      this._gets.push({ key: keyHex(key), resolve, reject })
    })
  }

  _abort (err) {
    const gets = this._gets
    this._gets = []
    for (const g of gets) g.reject(err)
  }

  async _run () {
    const gets = this._gets
    this._gets = []
    if (gets.length === 0) return
    const db = this._db
    const state = db._state
    let pin = null
    try {
      if (!state.opened) await state.ready()
      // Resolve record ids now, against the snapshot or the live table, and
      // pin the epoch so none of them is deleted before it is read.
      let table
      if (db._snapshot !== null) {
        table = db._snapshot.table
      } else {
        table = state.table
        pin = state.pin()
      }
      const rids = gets.map((g) => table.map.get(g.key))
      const values = await state.getValues(rids)
      for (let i = 0; i < gets.length; i++) gets[i].resolve(values[i])
    } catch (err) {
      for (const g of gets) g.reject(err)
      throw err
    } finally {
      if (pin !== null) state.unpin(pin)
    }
  }
}

class WriteBatch extends Batch {
  constructor (db, opts) {
    super(db, opts)
    this._ops = []
    this._waiters = []
  }

  tryPut (key, value) {
    this._check()
    this._ops.push({ type: 'put', key: keyHex(key), value: ownValue(value) })
  }

  tryDelete (key) {
    this._check()
    this._ops.push({ type: 'del', key: keyHex(key) })
  }

  tryDeleteRange (start, end) {
    this._check()
    this._ops.push({ type: 'range', start: keyHex(start), end: keyHex(end) })
  }

  put (key, value) {
    this.tryPut(key, value)
    return this._wait()
  }

  delete (key) {
    this.tryDelete(key)
    return this._wait()
  }

  deleteRange (start, end) {
    this.tryDeleteRange(start, end)
    return this._wait()
  }

  _wait () {
    return new Promise((resolve, reject) => this._waiters.push({ resolve, reject }))
  }

  _abort (err) {
    this._ops = []
    const waiters = this._waiters
    this._waiters = []
    for (const w of waiters) w.reject(err)
  }

  async _run () {
    const db = this._db
    if (db._snapshot !== null) throw new Error('Cannot write to a snapshot')
    const ops = this._ops
    const waiters = this._waiters
    this._ops = []
    this._waiters = []
    try {
      if (!db._state.opened) await db._state.ready()
      if (ops.length > 0) await db._state.write(ops)
    } catch (err) {
      for (const w of waiters) w.reject(err)
      throw err
    }
    for (const w of waiters) w.resolve()
  }
}

function noop () {}

module.exports = { ReadBatch, WriteBatch, keyHex }
