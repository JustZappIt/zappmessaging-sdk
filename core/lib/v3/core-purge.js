'use strict'

/**
 * Deleting one core's storage from a Corestore, on any backend: RocksDB on
 * Node and Bare, or M6's IdbStorage in a browser (idb-storage/retention.js
 * wraps this with its sweep, so the records leave IndexedDB at once).
 *
 * Hypercore's own purge() is broken in the pinned hypercore 11.28 (it calls a
 * method that no longer exists), and hypercore-storage 2.8's deleteCore()
 * removes the core's auth and pointer but leaves its data (blocks, tree,
 * bitfield, head) and the core's name alias behind. This deletes all of it;
 * reopening the name afterwards starts an empty core.
 */

const b4a = require('b4a')
const keys = require('hypercore-storage/lib/keys.js')
const Replicator = require('hypercore/lib/replicator')

/**
 * Last resort for the race settleCore waits out (see there), hypercore
 * 11.39.3's own fix backported: a replicator is destroyed before its core's
 * storage closes, so after that a write that lands (settleCore's bound ran
 * out, or a core was closed on a path that doesn't settle it) must not read
 * the storage. The read would reject from a promise nobody handles, which
 * crashes Node and Bare. Applies to every core in the process; does nothing
 * where the method is gone (v3-close-inflight.test.js fails then).
 */
const resolveBlocksLocally = Replicator.prototype._resolveBlocksLocally
if (typeof resolveBlocksLocally === 'function' && !resolveBlocksLocally.zappGuarded) {
  const guarded = function () {
    return this.destroyed ? Promise.resolve() : resolveBlocksLocally.call(this)
  }
  guarded.zappGuarded = true
  Replicator.prototype._resolveBlocksLocally = guarded
}

/**
 * Delete one core's storage. Every session of the core must be closed first;
 * nothing may reopen it until this resolves. Resolves false if it wasn't stored.
 */
async function purgeStoredCore (store, discoveryKey) {
  const id = b4a.toString(discoveryKey, 'hex')

  // The store keeps an idle core open for a few seconds after its last
  // session closes; close it now so it can't write after the delete.
  const open = store.cores.resume(id)
  if (open) {
    if (open.hasSession()) throw new Error('Close every session of the core before purging it')
    await settleCore(open)
    await open.close()
  }

  const storage = await store.storage.resumeCore(discoveryKey)
  if (storage === null) return false
  const ptr = storage.core
  await storage.close()
  await store.storage.deleteCore(ptr)

  const db = store.storage.db
  const aliases = []
  for await (const { key, value } of db.iterator({ gte: keys.store.coreByAliasStart(), lt: keys.store.coreByAliasEnd() })) {
    if (b4a.equals(value, discoveryKey)) aliases.push(key)
  }

  const batch = db.write({ autoDestroy: true })
  for (const { dataPointer } of [ptr, ...ptr.dependencies]) {
    batch.tryDeleteRange(keys.core.data(dataPointer), keys.core.data(dataPointer + 1))
  }
  for (const key of aliases) batch.tryDelete(key)
  await batch.flush()
  // The store's head names the first core it ever created as its default;
  // nothing here uses it, and it would keep the deleted core's discovery key.
  const first = await store.storage.getDefaultDiscoveryKey()
  if (first && b4a.equals(first, discoveryKey)) await store.storage.setDefaultDiscoveryKey(null)
  return true
}

/**
 * Wait until a core has finished writing the blocks peers already sent it.
 * `core` is Hypercore's shared core: a session's `.core`, or
 * `store.cores.resume()`. Call it once the core's connections are gone and
 * before the core or its store closes.
 *
 * Hypercore 11.28 closes a core without waiting for a block it is still
 * verifying: the block is written, and then hypercore reads the closed
 * storage from a promise nobody handles ("RocksDB session is closed", an
 * unhandled rejection after close; 11.39.3 returns early once the replicator
 * is destroyed, and the guard above backports that). A batch that appends
 * holds the replication lock while it is verified and the core's lock while
 * it is written, so taking each in turn waits out every batch already
 * queued. Bounded to four rounds, so a peer that is still sending can't hold
 * a close open.
 */
async function settleCore (core) {
  const rx = core && core.replicator && core.replicator._rxLock
  const mutex = core && core.state && core.state.mutex
  if (!rx || !mutex) return
  for (let i = 0; i < 4 && !core.closing && !(rx.idle() && mutex.idle()); i++) {
    try {
      await rx.lock()
      rx.unlock()
      await mutex.lock()
      mutex.unlock()
    } catch (_) {
      return // a lock destroyed meanwhile: the core closed
    }
  }
  // The write we waited for handed its lock to us, so its idle check saw the
  // core busy; check again, or the store never closes an idle core.
  if (typeof core.checkIfIdle === 'function') core.checkIfIdle()
}

/** The discovery key stored under a core name of this store, or null (nothing is created). */
async function storedDiscoveryKey (store, name) {
  await store.ready()
  return store.storage.getAlias({ name, namespace: store.ns })
}

module.exports = { purgeStoredCore, storedDiscoveryKey, settleCore }
