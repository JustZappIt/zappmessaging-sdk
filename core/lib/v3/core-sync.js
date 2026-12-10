'use strict'

/**
 * The cores of v3 conversations: our writer cores, the members' cores we
 * replicate, and reading records out of them.
 *
 * - Every core is opened from one injected Corestore (M6 brings the sealed
 *   IndexedDB backend), encrypted with the conversation's v2 key (plan D8).
 * - Replication is attached per core and per connection (`core.replicate`),
 *   never `store.replicate`: Corestore would otherwise offer every core it
 *   holds on every connection, and a peer of one conversation would learn
 *   the discovery keys of our others.
 * - Members' cores are downloaded in full and live, so each member holds,
 *   and therefore serves, every member's core: messages spread neighbour to
 *   neighbour (plan b2 point 1).
 * - Records are read in order with a persisted cursor per core.
 */

const b4a = require('b4a')
const { deriveDirectKey, deriveGroupKey } = require('../conversation-keys')
const { validateRecord, signCoreBinding, TYPES, encodeRecord } = require('./records')

const CURSOR_PREFIX = 'v3/cursor/'

class CoreSync {
  /**
   * @param {Object} o
   * @param {Object} o.store a Corestore
   * @param {{publicKey: Buffer, secretKey: Buffer}} o.identity
   * @param {Object} o.kv async key-value store: get(key), put(key, value)
   * @param {(e: Object) => void} o.onRecord called for each valid record read
   * @param {(state: Object) => void} [o.onProgress] called when a member core grows locally
   * @param {() => number} [o.now]
   */
  constructor ({ store, identity, kv, onRecord, onProgress = () => {}, now = Date.now }) {
    this.store = store
    this.identity = identity
    this.self = b4a.toString(identity.publicKey, 'hex')
    this.kv = kv
    this.onRecord = onRecord
    this.onProgress = onProgress
    this.now = now
    this.cores = new Map() // core key hex -> entry
    this.closed = false
  }

  /**
   * The key a core of `epoch` is encrypted with: v2's keys (plan D8). A
   * group's key follows its groupId, so each epoch (rekey.js) has its own.
   * Null for an epoch we no longer know.
   */
  encryptionKey (state, epoch = state.epoch) {
    if (state.kind === 'dm') return deriveDirectKey(this.identity, state.peer, state.id, 0)
    const groupId = state.groupIdOf(epoch)
    return groupId ? deriveGroupKey(groupId, 0) : null
  }

  writerName (state, index) {
    return 'zapp-v3/' + state.id + '/' + index
  }

  /**
   * Open (creating if needed) our writer core for rotation `index`, and make
   * sure the state carries its signed binding as our current core.
   */
  async ensureWriter (state) {
    if (state.deleted) throw new Error('v3: conversation deleted')
    const index = state.rotation.index
    const core = this.store.get({
      name: this.writerName(state, index),
      encryption: { key: this.encryptionKey(state) },
      valueEncoding: 'json'
    })
    await core.ready()
    if (await this._deletedMeanwhile(state, core)) throw new Error('v3: conversation deleted')
    const key = b4a.toString(core.key, 'hex')
    if (!state.rotation.startedAt) state.rotation.startedAt = this.now()
    const entry = this._track(state, key, core, this.self, true)
    const me = state.members.get(this.self)
    if (!me || !me.current || me.current.key !== key) {
      const binding = signCoreBinding(this.identity, state.ctx, core.keyPair)
      if (binding.key !== key) throw new Error('v3: writer core is not a quorum-1 ed25519 core')
      if (state.setCore(this.self, binding) !== 'new') throw new Error('v3: writer core binding refused')
    }
    return entry
  }

  /**
   * Reopen one of our earlier writer cores (rotation `index`, under `epoch`'s
   * key), e.g. to finish uploading it after a restart. Null if it's gone.
   */
  async openWriter (state, index, epoch) {
    if (this.closed || state.deleted) return null
    const encryptionKey = this.encryptionKey(state, epoch)
    if (!encryptionKey) return null
    const core = this.store.get({ name: this.writerName(state, index), encryption: { key: encryptionKey }, valueEncoding: 'json' })
    await core.ready()
    if (await this._deletedMeanwhile(state, core)) return null
    return this._track(state, b4a.toString(core.key, 'hex'), core, this.self, true)
  }

  /** The tracked entry of a core key, or null. */
  entry (keyHex) {
    return this.cores.get(keyHex) || null
  }

  writer (state) {
    const me = state.members.get(this.self)
    const entry = me && me.current ? this.cores.get(me.current.key) : null
    return entry && entry.writable ? entry : null
  }

  /** Open every member core the state knows of, current and previous. */
  async openAll (state) {
    for (const { identity, key } of state.allCores()) {
      if (identity === this.self) continue
      await this.openRemote(state, identity, key)
    }
  }

  async openRemote (state, identity, keyHex) {
    if (this.closed || state.deleted) return null
    const existing = this.cores.get(keyHex)
    if (existing) return existing
    const epoch = state.coreEpoch(keyHex)
    const encryptionKey = this.encryptionKey(state, epoch === null ? state.epoch : epoch)
    if (!encryptionKey) return null
    const core = this.store.get({
      key: b4a.from(keyHex, 'hex'),
      encryption: { key: encryptionKey },
      valueEncoding: 'json'
    })
    await core.ready()
    if (await this._deletedMeanwhile(state, core)) return null
    if (core.writable) {
      // Somebody announced one of our own cores as theirs.
      await core.close()
      return null
    }
    const entry = this._track(state, keyHex, core, identity, false)
    entry.cursor = await this._loadCursor(keyHex)
    core.download({ start: 0, end: -1 })
    core.on('append', () => this._drain(entry))
    core.on('download', () => {
      this._drain(entry)
      this.onProgress(state, entry)
    })
    this._drain(entry)
    return entry
  }

  /**
   * The conversation was deleted while this core opened: close it untracked,
   * or the delete's purge finds a session open (and it would stay open).
   */
  async _deletedMeanwhile (state, core) {
    if (!state.deleted) return false
    await core.close().catch(() => {})
    return true
  }

  _track (state, key, core, writer, writable) {
    let entry = this.cores.get(key)
    if (!entry) {
      entry = { state, key, core, writer, writable, cursor: 0, draining: false, again: false }
      this.cores.set(key, entry)
    }
    return entry
  }

  /** Attach replication of every core of `state` to one connection. */
  replicateTo (state, conn) {
    for (const { key } of state.allCores()) {
      const entry = this.cores.get(key)
      if (entry) entry.core.replicate(conn)
    }
  }

  /** What we hold of each member's current core, in roster order (claims). */
  lengths (state) {
    return state.roster().map(({ coreKey }) => {
      const entry = coreKey ? this.cores.get(coreKey) : null
      if (!entry) return 0
      return entry.writable ? entry.core.length : entry.core.contiguousLength
    })
  }

  async append (state, record) {
    const entry = this.writer(state)
    if (!entry) throw new Error('v3: no writer core for ' + state.id)
    const normalized = encodeRecord(record)
    const { length } = await entry.core.append(normalized)
    return { coreKey: entry.key, seq: length - 1, length, record: normalized }
  }

  /**
   * Start a new writer core (every 30 days): the old core ends with a
   * `next-core` record pointing at the new one, so members reading the old
   * core follow the chain, even from the blind peer while we are offline
   * (plan b2 point 5).
   *
   * With `link: false` (a group re-key, rekey.js) the old core gets no
   * `next-core`: the old core is readable by the member who was just removed,
   * and the new core's key must never reach it.
   */
  async rotate (state, { link = true } = {}) {
    const old = this.writer(state)
    state.rotation = { index: state.rotation.index + 1, startedAt: this.now() }
    const next = await this.ensureWriter(state)
    const binding = signCoreBinding(this.identity, state.ctx, next.core.keyPair)
    let appended = null
    if (old && link) {
      const { length } = await old.core.append(encodeRecord({ v: 3, t: TYPES.NEXT_CORE, ts: this.now(), core: binding }))
      appended = { coreKey: old.key, length }
    }
    return { binding, old: old ? old.key : null, appended }
  }

  async _drain (entry) {
    if (entry.draining) {
      entry.again = true
      return
    }
    entry.draining = true
    const start = entry.cursor
    try {
      do {
        entry.again = false
        while (!this.closed && entry.cursor < entry.core.length) {
          let value
          try {
            value = await entry.core.get(entry.cursor, { wait: false })
          } catch (err) {
            if (this.closed || entry.core.closing) return
            value = undefined // undecodable: wrong key, or not JSON; skip it
          }
          if (value === null) break // not downloaded yet; 'download' wakes us
          this._deliver(entry, entry.cursor, value)
          entry.cursor++
        }
      } while (entry.again && !this.closed)
    } finally {
      entry.draining = false
      if (entry.cursor !== start && !this.closed && !entry.state.deleted) await this._saveCursor(entry)
    }
  }

  _deliver (entry, seq, value) {
    let record
    try {
      record = validateRecord(value)
    } catch (_) {
      return
    }
    try {
      this.onRecord({ state: entry.state, writer: entry.writer, coreKey: entry.key, seq, record })
    } catch (_) {
      // One bad record must not stall the core.
    }
  }

  async _loadCursor (key) {
    const value = await this.kv.get(CURSOR_PREFIX + key)
    return Number.isSafeInteger(value) && value >= 0 ? value : 0
  }

  async _saveCursor (entry) {
    await this.kv.put(CURSOR_PREFIX + entry.key, entry.cursor)
  }

  /** Stop replicating and reading these cores (a removed member's). */
  async closeCores (keys) {
    for (const key of keys) {
      const entry = this.cores.get(key)
      if (!entry || entry.writable) continue
      this.cores.delete(key)
      await entry.core.close().catch(() => {})
    }
  }

  /**
   * Close the members' cores of `state` that are no longer listed as anyone's
   * current or previous core (pushed past MAX_PREVIOUS_CORES, or by an epoch
   * switch), so a member changing cores never leaves old ones replicating.
   * Their storage stays, in `state.dropped`, for deleting the conversation.
   */
  async closeUnlisted (state) {
    const listed = new Set(state.allCores().map(c => c.key))
    const gone = []
    for (const [key, entry] of this.cores) {
      if (entry.state.id === state.id && !entry.writable && !listed.has(key)) gone.push(key)
    }
    await this.closeCores(gone)
  }

  /**
   * A deleted conversation: close every core of it we track, ours included,
   * and drop the read cursors of `keys` (every core it ever knew). Returns
   * the discovery keys of the cores that were open.
   */
  async forget (state, keys) {
    const closed = []
    for (const [key, entry] of [...this.cores]) {
      if (entry.state.id !== state.id) continue
      this.cores.delete(key)
      closed.push(entry.core.discoveryKey)
      await entry.core.close().catch(() => {})
    }
    for (const key of keys) await this.kv.del(CURSOR_PREFIX + key)
    return closed
  }

  async close () {
    this.closed = true
    const closing = []
    for (const entry of this.cores.values()) closing.push(entry.core.close().catch(() => {}))
    await Promise.all(closing)
    this.cores.clear()
  }
}

module.exports = { CoreSync }
