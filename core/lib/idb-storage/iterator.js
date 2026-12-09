/**
 * Range iterator with the rocksdb-native 3.x surface: a streamx Readable of
 * { key, value } over gt / gte / lt / lte, reverse, limit and values.
 *
 * The key range and record ids are fixed when the stream opens (a consistent
 * view, as a RocksDB iterator gives), the epoch is pinned until the stream
 * ends, and values are read from IndexedDB a page at a time.
 */

const { Readable } = require('streamx')
const b4a = require('b4a')
const { keyHex } = require('./batch')

const PAGE = 32

class Iterator extends Readable {
  constructor (db, opts = {}) {
    super()
    const { gt = null, gte = null, lt = null, lte = null, reverse = false, values = true, limit = Infinity } = opts

    this._db = db
    this._range = {
      gt: gt ? keyHex(gt) : null,
      gte: gte ? keyHex(gte) : null,
      lt: lt ? keyHex(lt) : null,
      lte: lte ? keyHex(lte) : null
    }
    this._reverse = !!reverse
    this._values = values !== false
    this._limit = limit < 0 ? Infinity : limit
    this._entries = null
    this._next = 0
    this._pin = null

    db._ref()
  }

  async _open (cb) {
    const db = this._db
    const state = db._state
    try {
      if (!state.opened) await state.ready()
      state.assertUsable()
      let table
      if (db._snapshot !== null) {
        table = db._snapshot.table
      } else {
        table = state.table
        this._pin = state.pin()
      }
      const [lo, hi] = table.range(this._range)
      let keys = table.keys.slice(lo, hi)
      if (this._reverse) keys.reverse()
      if (this._limit !== Infinity) keys = keys.slice(0, this._limit)
      this._entries = keys.map((k) => [k, table.map.get(k)])
      cb(null)
    } catch (err) {
      cb(err)
    }
  }

  async _read (cb) {
    try {
      const page = this._entries.slice(this._next, this._next + PAGE)
      this._next += page.length
      if (page.length === 0) {
        this.push(null)
        return cb(null)
      }
      const values = this._values ? await this._db._state.getValues(page.map((e) => e[1])) : null
      for (let i = 0; i < page.length; i++) {
        this.push({ key: b4a.from(page[i][0], 'hex'), value: values === null ? null : values[i] })
      }
      if (this._next >= this._entries.length) this.push(null)
      cb(null)
    } catch (err) {
      cb(err)
    }
  }

  _destroy (cb) {
    if (this._pin !== null) {
      this._db._state.unpin(this._pin)
      this._pin = null
    }
    this._entries = null
    if (this._db !== null) {
      this._db._unref()
      this._db = null
    }
    cb(null)
  }
}

module.exports = Iterator
