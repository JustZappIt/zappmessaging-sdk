/**
 * Test helpers for the IndexedDB storage backend: raw dumps of what is
 * actually in IndexedDB, decryption of it with the key, and injected quota
 * failures. Runs on fake-indexeddb under Node.
 */

const fake = require('fake-indexeddb')
const b4a = require('b4a')
const seal = require('../../lib/idb-storage/seal')

const STORES = ['meta', 'idx', 'val']

function openRaw (factory, name) {
  return new Promise((resolve, reject) => {
    const req = factory.open(name)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function req (r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}

const asBuf = (x) => (typeof x === 'string' ? b4a.from(x) : seal.toBuffer(x))

/** Every store, key and value exactly as IndexedDB holds them. */
async function rawDump (factory, name) {
  const db = await openRaw(factory, name)
  const out = { storeNames: [...db.objectStoreNames].sort(), version: db.version }
  const tx = db.transaction(STORES, 'readonly')
  for (const s of STORES) {
    const store = tx.objectStore(s)
    const [keys, values] = await Promise.all([req(store.getAllKeys()), req(store.getAll())])
    out[s] = keys.map((k, i) => ({ key: asBuf(k), value: asBuf(values[i]) }))
  }
  db.close()
  return out
}

/** Every byte IndexedDB holds for the database, concatenated, for searching. */
async function rawBytes (factory, name) {
  const dump = await rawDump(factory, name)
  const parts = [b4a.from(dump.storeNames.join(','))]
  for (const s of STORES) for (const r of dump[s]) parts.push(r.key, r.value)
  return b4a.concat(parts)
}

/** All value plaintexts, decrypted with the key: what a key holder could recover. */
async function decryptedValues (factory, name, key) {
  const { enc } = seal.deriveKeys(key, name)
  const dump = await rawDump(factory, name)
  return dump.val.map((r) => {
    const ad = b4a.concat([b4a.from([0x76]), r.key])
    const plain = seal.open(enc, ad, r.value)
    if (plain === null) throw new Error('value record does not open')
    return plain
  })
}

function contains (haystack, needle) {
  return b4a.indexOf(haystack, typeof needle === 'string' ? b4a.from(needle) : needle) !== -1
}

/**
 * Make readwrite transactions fail as a full browser would. 'throw' throws
 * QuotaExceededError from put() (Chromium with tiny quotas); 'abort' aborts
 * the transaction with tx.error = QuotaExceededError (the usual path).
 * Returns a restore function.
 */
function injectQuota (mode) {
  const quota = () => new DOMException('The quota has been exceeded.', 'QuotaExceededError')
  if (mode === 'throw') {
    const orig = fake.IDBObjectStore.prototype.put
    fake.IDBObjectStore.prototype.put = function () { throw quota() }
    return () => { fake.IDBObjectStore.prototype.put = orig }
  }
  const orig = fake.IDBDatabase.prototype.transaction
  fake.IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
    const tx = orig.call(this, stores, mode, ...rest)
    if (mode === 'readwrite') {
      const err = quota()
      Object.defineProperty(tx, 'error', { get: () => err, set: () => {}, configurable: true })
      queueMicrotask(() => { try { tx.abort() } catch {} })
    }
    return tx
  }
  return () => { fake.IDBDatabase.prototype.transaction = orig }
}

function newFactory () {
  return new fake.IDBFactory()
}

function testKey (fill = 7) {
  return b4a.alloc(32, fill)
}

module.exports = { rawDump, rawBytes, decryptedValues, contains, injectQuota, newFactory, testKey }
