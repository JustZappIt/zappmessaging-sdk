/**
 * Retention hooks for a Corestore on IdbStorage, for the 30-day retention and
 * delete-after-ack rules (plan b3) to call.
 *
 *   clearBlocks(store, core, start, end)  drop blocks [start, end) and their
 *                                         records from IndexedDB now
 *   purgeCore(store, discoveryKey)        drop a whole core: blocks, tree,
 *                                         bitfield, head, auth and name
 *   purgeAll(store)                       close the store and delete the
 *                                         whole database
 *
 * purgeCore is v3/core-purge.js's purgeStoredCore (it explains why Hypercore's
 * own purge() can't be used) followed by a sweep, so the core's records leave
 * IndexedDB at once.
 */

const { purgeStoredCore } = require('../v3/core-purge')

function backendOf (store) {
  const rocks = store.storage && store.storage.rocks
  if (!rocks || typeof rocks.sweep !== 'function') throw new TypeError('This Corestore does not run on IdbStorage')
  return rocks
}

/** Clear blocks and delete their records now (not at the next background sweep). */
async function clearBlocks (store, core, start, end) {
  const backend = backendOf(store)
  await core.clear(start, end)
  await backend.sweep()
}

/**
 * Delete one core's storage. Every session of the core must be closed first;
 * nothing may reopen it until this resolves. Resolves false if it wasn't stored.
 */
async function purgeCore (store, discoveryKey) {
  const backend = backendOf(store)
  const purged = await purgeStoredCore(store, discoveryKey)
  if (purged) await backend.sweep()
  return purged
}

/** Close the store and delete its whole IndexedDB database. */
async function purgeAll (store) {
  const backend = backendOf(store)
  await store.close()
  await backend.purge()
}

module.exports = { clearBlocks, purgeCore, purgeAll }
