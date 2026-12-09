'use strict'

/**
 * The default key-value store: in memory, values copied through JSON so a
 * caller can't mutate stored state by accident. Platforms inject their own
 * with the same two async methods (M6 brings the sealed IndexedDB one).
 */
class MemoryKV {
  constructor () {
    this._map = new Map()
  }

  async get (key) {
    const value = this._map.get(key)
    return value === undefined ? null : JSON.parse(value)
  }

  async put (key, value) {
    this._map.set(key, JSON.stringify(value))
  }

  async del (key) {
    this._map.delete(key)
  }
}

module.exports = { MemoryKV }
