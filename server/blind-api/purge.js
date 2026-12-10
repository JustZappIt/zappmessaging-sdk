'use strict'

/**
 * Remove a core from the blind peer's Corestore completely: blocks, Merkle
 * tree, bitfield, auth and the discovery-key entry (plan b2 point 10, b3).
 *
 * Hypercore's own purge() can't be used: in both 11.28.0 and 11.35.1 it
 * calls `this._closeAllSessions()` and `this.core.purge()`, neither of which
 * exists, so it throws. This does the same with the pieces that do exist,
 * pinned with the rest of blind-peer 3.12.2's tree:
 *
 * 1. close every session of the core (replication and weak ones included);
 * 2. close the core itself and drop it from Corestore's cache, so a later
 *    get() opens fresh storage rather than reviving the in-memory state;
 * 3. delete its storage: hypercore-storage's deleteCore() removes the core's
 *    entry, auth and named sessions; the default data range (blocks, tree
 *    nodes, bitfield) is deleted here.
 */

const { core: keys } = require('hypercore-storage/lib/keys.js')

/**
 * @param {import('corestore')} store the blind peer's store
 * @param {Buffer} key core key
 */
async function purgeCore (store, key) {
  const session = store.get({ key })
  await session.ready()
  const internal = session.core
  const { corePointer, dataPointer } = session.state.storage.core
  await internal.closeAllSessions(null)
  await internal.close().catch(() => {})
  store.cores._gcing.delete(internal)
  store.cores._gc(internal)

  await store.storage.deleteCore({ corePointer, dataPointer, dependencies: [] })
  const tx = store.storage.db.write({ autoDestroy: true })
  tx.tryDeleteRange(keys.data(dataPointer), keys.data(dataPointer + 1))
  await tx.flush()
}

module.exports = { purgeCore }
