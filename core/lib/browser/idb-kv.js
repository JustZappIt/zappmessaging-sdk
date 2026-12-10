'use strict'

/**
 * The messenger's key-value store in a browser: conversation state, the
 * delivery and ack queues, push capabilities (the same get/put/del contract
 * as v3/memory-kv.js), kept in its own sealed IndexedDB database (M6's
 * IdbStorage), next to the Corestore's.
 *
 * A database of its own, not a key range inside the Corestore's: the two
 * never collide, the small KV opens fast while the block store may take
 * seconds (plan n), and the sealing binds the database name, so records
 * can't be moved from one to the other.
 */

const b4a = require('b4a')
const IdbStorage = require('../idb-storage')

const PREFIX = 'kv/'

class IdbKV {
  /**
   * @param {string} name IndexedDB database name
   * @param {Object} opts IdbStorage options: key (32 bytes), indexedDB, onerror, locks, onprogress
   */
  constructor (name, opts) {
    this.db = new IdbStorage(name, opts)
  }

  ready () {
    return this.db.ready()
  }

  async get (key) {
    const value = await this.db.get(b4a.from(PREFIX + key))
    if (value === null || value === undefined) return null
    return JSON.parse(b4a.toString(value))
  }

  async put (key, value) {
    await this.db.put(b4a.from(PREFIX + key), b4a.from(JSON.stringify(value)))
  }

  async del (key) {
    await this.db.delete(b4a.from(PREFIX + key))
  }

  close () {
    return this.db.close()
  }

  /** Close and delete the whole database. */
  purge () {
    return this.db.purge()
  }
}

module.exports = { IdbKV }
