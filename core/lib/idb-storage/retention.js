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
 * Hypercore's own purge() is broken in the pinned hypercore 11.28 (it calls a
 * method that no longer exists), and hypercore-storage 2.8's deleteCore()
 * removes the core's auth and pointer but leaves its data (blocks, tree,
 * bitfield, head) and the core's name alias behind. purgeCore deletes all
 * of it; reopening the name afterwards starts an empty core.
 */

const b4a = require('b4a')
const keys = require('hypercore-storage/lib/keys.js')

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
  const id = b4a.toString(discoveryKey, 'hex')

  // The store keeps an idle core open for a few seconds after its last
  // session closes; close it now so it can't write after the delete.
  const open = store.cores.resume(id)
  if (open) {
    if (open.hasSession()) throw new Error('Close every session of the core before purging it')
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
  await backend.sweep()
  return true
}

/** Close the store and delete its whole IndexedDB database. */
async function purgeAll (store) {
  const backend = backendOf(store)
  await store.close()
  await backend.purge()
}

module.exports = { clearBlocks, purgeCore, purgeAll }
