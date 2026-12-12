'use strict'

/**
 * The v3 API's hold on the blind peer itself (blind-peer 3.12.2, pinned in
 * package.json because this reaches into the same members its own _gc uses:
 * db, store, activeReplication, lock).
 *
 * - Registration gate. `add-core` (RPC) and `cores` (muxer) both pass through
 *   here. A core the API holds is registered at priority 1, never announced,
 *   with no referrer, stored from its floor. A v3 core that was purged (it has
 *   a stub) is refused until a new hold. Any other core is a v2 core: shipped
 *   phones register freely, but new records carrying a referrer are rate
 *   limited per session key and per referrer (plan g): past the limit the
 *   core is still mirrored, without the referrer.
 *   The server can't tell a fresh v3 core from a new v2 core by its key, so
 *   "addCore only after a hold" binds only cores it knows are v3; the per-host
 *   byte cap below is what bounds the rest.
 * - Per-host byte caps (g): bytes the blind peer downloads, per remote host
 *   per day. Over the cap, the host's connection is dropped on its next block
 *   and its registrations are refused until the window slides.
 * - Declared budgets (g): a block of a held core that ends past the budget
 *   its hold declared (by the core's own byte offsets, which is what the
 *   client's budgetFor() rounds up) is dropped, and the download stops below
 *   it until a hold declares more.
 * - Arrival checkpoints for every core (b3), and recent bytes per core and
 *   per host, which rank eviction under storage pressure (g): the largest
 *   recent writers go first, before blind-peer's own oldest-first order.
 * - Clear (a floor below which nothing is stored, raised or lowered), purge
 *   (storage and record gone) and v2 tombstones (storage gone, record kept
 *   with blocksCleared at its length and no referrer).
 *
 * Rule: nothing here waits for a per-core API mutex while it holds the
 * blind-peer lock; eviction hands held cores back through onHeldEvicted.
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { MerkleTree } = require('hypercore/lib/merkle-tree')
const { ByteMeter, BoundedMap, KeyedLimiter } = require('./limits')
const { purgeCore } = require('./purge')

const HELD_PRIORITY = 1
const DAY = 24 * 60 * 60 * 1000

const hexOf = key => b4a.toString(key, 'hex')
const keyOf = hex => b4a.from(hex, 'hex')

function hostOf (stream) {
  const raw = stream && stream.rawStream
  return (raw && typeof raw.remoteHost === 'string' && raw.remoteHost) || 'unknown'
}

/**
 * @param {import('blind-peer')} blindPeer ready, not yet listening
 * @param {object} o
 * @param {object} o.config resolved config
 * @param {Map} o.held core hex -> { budget, limit, floor, kind }
 * @param {object} o.state BlindApiState
 * @param {object} o.growth GrowthBuffer
 * @param {object} o.metrics counters
 * @param {() => number} o.now
 * @param {(core: string) => void} o.onHeldEvicted
 */
function attachPeer (blindPeer, { config, held, state, growth, metrics, now, onHeldEvicted }) {
  const db = blindPeer.db
  const original = {
    addCore: blindPeer._onaddcore,
    addCores: blindPeer._onaddcores,
    gc: blindPeer._gc
  }
  const hostBytes = new ByteMeter({ windowMs: DAY, now, maxKeys: 100000 })
  const coreBytes = new ByteMeter({ windowMs: DAY, now, maxKeys: 200000 })
  const coreHost = new BoundedMap(200000)
  const lastRegistered = new BoundedMap(200000)
  const referrerByKey = new KeyedLimiter({ ratePerMinute: config.referrerAddsPerKeyPerHour / 60, burst: config.referrerAddsPerKeyPerHour, now })
  const referrerByReferrer = new KeyedLimiter({ ratePerMinute: config.referrerAddsPerReferrerPerHour / 60, burst: config.referrerAddsPerReferrerPerHour, now })
  const hooked = new WeakSet()
  let closed = false

  const ownCap = host => Object.prototype.hasOwnProperty.call(config.hostCaps, host)
  const capFor = host => ownCap(host) ? config.hostCaps[host] : config.hostDailyBytes
  const overCap = host => hostBytes.get(host) >= capFor(host)
  // A host with its own cap fronts many users (the dht-relay), so its cap is
  // shared by everyone behind it. Held cores are paid for with a signed hold
  // and proof of work per MB, and bounded by their budgets; they neither
  // count against such a cap nor are refused by it. Otherwise anyone behind
  // the relay could use the cap up with v2 records (newRecordBytes each) and
  // cut every web user's held cores off for a day.
  const capped = (host, kind) => !(kind === 'held' && ownCap(host)) && overCap(host)
  // Such a host carries only web traffic, and the web registers held cores
  // only (blind-peer-link.js, after a hold). A v2 registration through it is
  // junk or a v3 core slipped in without a hold: v2 has no proof of work and
  // no time limit before v2SweepFrom, and the relay's per-client caps allow
  // ~86 GB a day each, so it is refused.
  const relayedV2 = (host, kind) => kind === 'v2' && ownCap(host)

  async function withLock (fn) {
    while (!(await blindPeer.lock.lock())) {
      if (closed || blindPeer.closing) return undefined
    }
    try {
      if (closed || blindPeer.closing) return undefined
      return await fn()
    } finally {
      blindPeer.lock.unlock()
    }
  }

  async function open (hex) {
    const session = blindPeer.store.get({ key: keyOf(hex) })
    await session.ready()
    const tracker = blindPeer.activeReplication.get(hexOf(session.discoveryKey))
    if (tracker) await tracker.refresh()
    return { session, tracker }
  }

  /** Byte offset where block `i` ends, from the core's own tree. */
  async function endOf (session, i) {
    if (i + 1 >= session.length) return session.byteLength
    try {
      const [offset, size] = await MerkleTree.byteRange(session.state, 2 * i)
      if (Number.isFinite(offset) && Number.isFinite(size)) return offset + size
    } catch (_) {}
    return Math.ceil(session.byteLength * (i + 1) / session.length)
  }

  async function byteOffset (session, n) {
    if (n <= 0 || session.length === 0) return 0
    return endOf(session, Math.min(n, session.length) - 1)
  }

  // ---- registration gate -------------------------------------------------

  function refuse (reason) {
    metrics.inc('addRefused.' + reason)
    return new Error('add-core refused: ' + reason)
  }

  async function classify (hex) {
    if (held.has(hex)) return 'held'
    if (await state.get('s', hex)) return 'stub'
    return 'v2'
  }

  /** Make the blind-peer record of a held core v3-shaped before activation. */
  async function prepareHeld (hex) {
    const entry = held.get(hex)
    const floor = entry ? entry.floor || 0 : 0
    await withLock(async () => {
      if (db.updated()) await db.flush()
      const key = keyOf(hex)
      const record = await db.getCoreRecord(key)
      if (!record) {
        const at = now()
        await db.db.insert('@blind-peer/cores', {
          key, length: 0, bytesAllocated: 0, updated: at, active: at, priority: HELD_PRIORITY,
          announce: false, referrer: null, blocksCleared: floor, bytesCleared: 0
        })
        db.digest.cores++
        await db.db.insert('@blind-peer/digest', db.digest)
        await db.db.flush()
        return
      }
      if (record.referrer || record.priority < HELD_PRIORITY || record.announce) {
        record.referrer = null
        record.priority = Math.max(record.priority, HELD_PRIORITY)
        await db.db.insert('@blind-peer/cores', record)
        await db.db.flush()
      }
    })
    await setFloor(hex, floor)
  }

  /**
   * A v2 registration. Returns false when a new record would carry a
   * referrer past the limits: the H4 listing reads that index, so planting
   * cores under someone else's identity is limited per registering session
   * key and per referrer. Such a core is still mirrored, without the
   * referrer, so a flood aimed at one identity can't stop phones' offline
   * delivery to it.
   *
   * A new record also costs its host newRecordBytes of the daily byte cap.
   * A core registered without a hold is mirrored as v2, with no proof of
   * work or budget, and records are not counted in bytesAllocated, so
   * without this charge one host could mint records without limit.
   */
  async function noteV2 (hex, stream, referrer, host) {
    lastRegistered.set(hex, now())
    const tomb = await state.get('t', hex)
    if (tomb && now() - tomb.lastSeen > 60 * 60 * 1000) await state.put('t', hex, { lastSeen: now() })
    if (await db.getCoreRecord(keyOf(hex))) return true
    hostBytes.add(host, config.newRecordBytes)
    if (!referrer) return true
    return referrerByKey.take(hexOf(stream.remotePublicKey || b4a.alloc(32))) && referrerByReferrer.take(hexOf(referrer))
  }

  async function gatedAddCore (stream, record) {
    const host = hostOf(stream)
    if (overCap(host) && !ownCap(host)) throw refuse('host-cap')
    const hex = hexOf(record.key)
    const kind = await classify(hex)
    if (capped(host, kind)) throw refuse('host-cap')
    if (kind === 'stub') throw refuse('no-hold')
    if (relayedV2(host, kind)) throw refuse('no-hold')
    if (kind === 'held') {
      await prepareHeld(hex)
      metrics.inc('addHeld')
      return original.addCore.call(blindPeer, stream, { key: record.key, priority: 0, announce: false, referrer: null })
    }
    if (!(await noteV2(hex, stream, record.referrer, host))) {
      metrics.inc('referrerStripped')
      record = { ...record, referrer: null }
    }
    return original.addCore.call(blindPeer, stream, record)
  }

  async function gatedAddCores (stream, request) {
    const host = hostOf(stream)
    if (overCap(host) && !ownCap(host)) throw refuse('host-cap')
    const heldCores = []
    const v2Cores = []
    const stripped = []
    for (const core of request.cores || []) {
      const hex = hexOf(core.key)
      const kind = await classify(hex)
      if (capped(host, kind)) {
        metrics.inc('addRefused.host-cap') // the batch's own new records used up the cap
      } else if (kind === 'stub' || relayedV2(host, kind)) {
        metrics.inc('addRefused.no-hold')
      } else if (kind === 'held') {
        await prepareHeld(hex)
        metrics.inc('addHeld')
        heldCores.push(core)
      } else if (await noteV2(hex, stream, request.referrer, host)) {
        v2Cores.push(core)
      } else {
        metrics.inc('referrerStripped')
        stripped.push(core)
      }
    }
    if (heldCores.length) {
      await original.addCores.call(blindPeer, stream, { ...request, cores: heldCores, referrer: null, announce: false, priority: 0 })
    }
    if (v2Cores.length) await original.addCores.call(blindPeer, stream, { ...request, cores: v2Cores })
    if (stripped.length) await original.addCores.call(blindPeer, stream, { ...request, cores: stripped, referrer: null })
    return null
  }

  // ---- downloads: checkpoints, caps, budgets, recent writers -------------

  function hook (tracker) {
    if (!tracker || hooked.has(tracker)) return
    hooked.add(tracker)
    tracker.core.on('download', (index, byteLength, from) => onDownload(tracker, index, byteLength, from))
  }

  function onWatch (core) {
    hook(blindPeer.activeReplication.get(hexOf(core.discoveryKey)))
  }

  function onDownload (tracker, index, byteLength, from) {
    if (closed) return
    const hex = hexOf(tracker.core.key)
    const host = hostOf(from && from.stream)
    growth.add(hex, index + 1)
    coreBytes.add(hex, byteLength)
    coreHost.set(hex, host)
    const entry = held.get(hex)
    if (!(entry && ownCap(host)) && hostBytes.add(host, byteLength) > capFor(host)) {
      metrics.inc('hostCapDrops')
      if (from && from.stream && !from.stream.destroying) from.stream.destroy()
    }
    // A core within its budget needs no per-block check.
    if (!entry || tracker.core.byteLength <= entry.budget) return
    endOf(tracker.core, index).then(end => {
      if (end <= entry.budget || closed) return
      // Every block from here on ends past the budget too: stop the download
      // below it and drop what arrived.
      metrics.inc('budgetRefusedBlocks')
      tracker.core.clear(index, index + 1).catch(() => {})
      if (entry.limit !== null && entry.limit <= index) return
      entry.limit = index
      if (tracker.downloadRange) tracker.downloadRange.destroy()
      tracker.downloadRange = tracker.record ? tracker.core.download({ start: tracker.record.blocksCleared, end: index }) : null
    }, () => {})
  }

  // ---- clear, purge, tombstone -------------------------------------------

  /**
   * Store `hex` only from block `n` on: raise clears below it, lower fetches
   * again. A held core over its budget keeps downloading only below its limit.
   * No-op without a blind-peer record.
   */
  async function setFloor (hex, n, { force = false } = {}) {
    return withLock(async () => {
      if (db.updated()) await db.flush()
      if (!(await db.getCoreRecord(keyOf(hex)))) return false
      const { session, tracker } = await open(hex)
      try {
        if (!tracker || !tracker.record) return false
        const record = tracker.record
        if (record.blocksCleared === n && !force) return true
        const bytes = await byteOffset(session, n)
        if (n > 0) await session.clear(0, n)
        record.blocksCleared = n
        record.bytesCleared = bytes
        record.bytesAllocated = Math.max(0, session.byteLength - bytes)
        if (tracker.downloadRange) tracker.downloadRange.destroy()
        const entry = held.get(hex)
        const end = entry && entry.limit !== null ? Math.max(n, entry.limit) : -1
        tracker.downloadRange = tracker.core.download({ start: n, end })
        db.updateCore(record, tracker.id)
        await db.flush()
        return true
      } finally {
        await session.close().catch(() => {})
      }
    })
  }

  async function purgeLocked (hex) {
    if (db.updated()) await db.flush()
    const key = keyOf(hex)
    const record = await db.getCoreRecord(key)
    if (record && record.announce) return 0
    await purgeCore(blindPeer.store, key)
    if (!record) return 0
    db.deleteCore(key)
    await db.flush()
    return record.bytesAllocated
  }

  /** Storage and record gone. Returns the bytes freed. */
  async function purge (hex) {
    return (await withLock(() => purgeLocked(hex))) || 0
  }

  /**
   * A v2 core whose every block aged out: storage (and its Merkle tree) is
   * purged, the record stays with blocksCleared at its length and without
   * referrer, so a phone re-registering it uploads only new blocks.
   * Resolves false, and leaves the core, if it holds blocks at or past
   * `aged` (the caller decided from a record the blind peer had not yet
   * updated with them).
   */
  async function tombstone (hex, { aged = Infinity } = {}) {
    return withLock(async () => {
      if (db.updated()) await db.flush()
      const key = keyOf(hex)
      const before = await db.getCoreRecord(key)
      if (!before || before.announce) return false
      const session = blindPeer.store.get({ key })
      await session.ready()
      const length = Math.max(session.length, before.length, before.blocksCleared)
      const bytes = Math.max(session.byteLength, before.bytesCleared + before.bytesAllocated)
      await session.close()
      if (length > aged) return false
      await purgeCore(blindPeer.store, key)
      if (db.updated()) await db.flush()
      const record = await db.getCoreRecord(key)
      if (!record) return false
      db.digest.bytesAllocated = Math.max(0, db.digest.bytesAllocated - record.bytesAllocated)
      Object.assign(record, { length, blocksCleared: length, bytesCleared: bytes, bytesAllocated: 0, referrer: null })
      await db.db.insert('@blind-peer/cores', record)
      await db.db.insert('@blind-peer/digest', db.digest)
      await db.db.flush()
      return true
    })
  }

  /** Drop a tombstone's record. */
  async function deleteRecord (hex) {
    return withLock(async () => {
      if (db.updated()) await db.flush()
      const key = keyOf(hex)
      if (!(await db.getCoreRecord(key))) return false
      db.deleteCore(key)
      await db.flush()
      return true
    })
  }

  /** True when the blind peer has a record of `hex`. */
  async function has (hex) {
    return (await db.getCoreRecord(keyOf(hex))) !== null
  }

  /** The length the blind peer knows: live if the core is open, else its record's. */
  async function length (hex) {
    const key = keyOf(hex)
    const tracker = blindPeer.activeReplication.get(hexOf(hcrypto.discoveryKey(key)))
    const record = await db.getCoreRecord(key)
    const live = tracker && !tracker.core.closing ? tracker.core.length : 0
    return Math.max(live, record ? record.length : 0)
  }

  // ---- eviction ------------------------------------------------------------

  /**
   * Largest recent writers first: bytes in the last day for the core plus for
   * its host. A host with its own cap (the connection relay) fronts many
   * users, so its total says nothing about one writer and is left out: with
   * it, every core that came through the relay would outrank any flood.
   */
  function ranked () {
    const hostScore = host => !host || host === 'unknown' || Object.prototype.hasOwnProperty.call(config.hostCaps, host) ? 0 : hostBytes.get(host)
    return coreBytes.ranked()
      .map(({ key, bytes }) => ({ core: key, score: bytes + hostScore(coreHost.get(key)) }))
      .sort((a, b) => b.score - a.score)
  }

  async function gcWholeLocked (hex) {
    const { session, tracker } = await open(hex)
    try {
      if (!tracker || !tracker.record) return 0
      return tracker.gc()
    } finally {
      await session.close().catch(() => {})
    }
  }

  async function evictLocked (core, record) {
    if (held.has(core)) {
      const freed = await purgeLocked(core)
      metrics.inc('evictedHeld')
      setImmediate(() => onHeldEvicted(core))
      return freed
    }
    metrics.inc('evicted')
    return record.bytesAllocated > 0 ? gcWholeLocked(core) : 0
  }

  /**
   * Storage pressure, inside blind-peer's flush (which holds the lock):
   * 1. the largest recent writers, held or not (plan g);
   * 2. then blind-peer's own order (least recently active first), sparing
   *    held cores;
   * 3. held photos (media holds) in that order, sparing held text;
   * 4. held text in that order only if nothing else is left.
   * Announced cores (trusted peers) are never cleared, as in the stock GC.
   */
  async function gc () {
    if (!blindPeer.needsGc()) return
    const toClear = db.digest.bytesAllocated - blindPeer.maxBytes
    let cleared = 0
    const done = () => cleared >= toClear || closed || blindPeer.closing
    for (const { core } of ranked()) {
      if (done()) break
      const record = await db.getCoreRecord(keyOf(core))
      coreBytes.delete(core)
      if (!record || record.announce || record.bytesAllocated === 0) continue
      cleared += await evictLocked(core, record)
    }
    const spared = [
      core => held.has(core),
      core => held.has(core) && held.get(core).kind !== 'media',
      () => false
    ]
    for (const spare of spared) {
      if (done()) break
      for await (const record of db.createGcCandidateReadStream()) {
        if (done()) break
        if (record.announce || record.bytesAllocated === 0) continue
        const core = hexOf(record.key)
        if (spare(core)) continue
        cleared += await evictLocked(core, record)
      }
    }
    if (db.updated()) await db.flush()
  }

  blindPeer._onaddcore = gatedAddCore
  blindPeer._onaddcores = gatedAddCores
  blindPeer._gc = gc
  blindPeer.store.watch(onWatch)
  for (const tracker of blindPeer.activeReplication.values()) hook(tracker)

  return {
    setFloor,
    purge,
    tombstone,
    deleteRecord,
    has,
    length,
    lastRegistered: hex => lastRegistered.get(hex) || null,
    hostBytes: host => hostBytes.get(host),
    ranked,
    close () {
      closed = true
      blindPeer.store.unwatch(onWatch)
      if (blindPeer._onaddcore === gatedAddCore) blindPeer._onaddcore = original.addCore
      if (blindPeer._onaddcores === gatedAddCores) blindPeer._onaddcores = original.addCores
      if (blindPeer._gc === gc) blindPeer._gc = original.gc
    }
  }
}

module.exports = { attachPeer, hostOf, HELD_PRIORITY }
