/**
 * Thin promise helpers over IndexedDB and the backend's error type.
 *
 * Schema (version 1), three object stores, all keyed by opaque binary ids:
 *   meta  'check' -> sealed key-check record
 *   idx   keyId(storage key) -> sealed (record id || storage key)
 *   val   record id (random) -> sealed value
 */

const SCHEMA_VERSION = 1
const META = 'meta'
const IDX = 'idx'
const VAL = 'val'
const CHECK_ID = 'check'

const CODES = {
  QUOTA: 'STORAGE_QUOTA_EXCEEDED',
  BAD_KEY: 'STORAGE_BAD_KEY',
  CORRUPT: 'STORAGE_CORRUPT',
  CLOSED: 'STORAGE_CLOSED',
  LOCKED: 'STORAGE_LOCKED',
  UNAVAILABLE: 'STORAGE_UNAVAILABLE'
}

class IdbStorageError extends Error {
  constructor (code, message, cause) {
    super(message, cause ? { cause } : undefined)
    this.name = 'IdbStorageError'
    this.code = code
  }
}

function isQuotaError (err) {
  if (!err) return false
  if (err.name === 'QuotaExceededError') return true
  if (err.name === 'NS_ERROR_DOM_QUOTA_REACHED') return true // older Firefox
  return err.code === 22 && typeof err.name === 'string' && /quota/i.test(err.name)
}

/** Map a raw IndexedDB error onto IdbStorageError; quota errors get their own code. */
function mapError (err, what) {
  if (err instanceof IdbStorageError) return err
  if (isQuotaError(err)) {
    return new IdbStorageError(CODES.QUOTA, 'Browser storage is full: ' + what + ' was not saved', err)
  }
  if (err && err.name === 'InvalidStateError') {
    return new IdbStorageError(CODES.CLOSED, 'IndexedDB connection is closed', err)
  }
  const detail = err && err.message ? err.message : String(err && err.name)
  return new IdbStorageError(CODES.UNAVAILABLE, 'IndexedDB ' + what + ' failed: ' + detail, err)
}

function factoryFrom (opts) {
  const factory = (opts && opts.indexedDB) || globalThis.indexedDB
  if (!factory) throw new IdbStorageError(CODES.UNAVAILABLE, 'IndexedDB is not available here')
  return factory
}

function openDatabase (factory, name) {
  return new Promise((resolve, reject) => {
    let req
    try {
      req = factory.open(name, SCHEMA_VERSION)
    } catch (err) {
      reject(mapError(err, 'open'))
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      for (const store of [META, IDX, VAL]) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store)
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(mapError(req.error, 'open'))
    req.onblocked = () => reject(new IdbStorageError(CODES.UNAVAILABLE, 'IndexedDB open is blocked by another connection'))
  })
}

/** Resolves when the transaction commits; rejects (mapped) when it errors or aborts. */
function txDone (tx, what) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    // A failed request aborts the transaction; onabort reports it with tx.error set.
    tx.onabort = () => reject(mapError(tx.error || new Error('transaction aborted'), what))
  })
}

function request (req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/**
 * Delete a whole database. Other open connections are asked to close by the
 * versionchange event (the backend closes on it); resolves once it is gone.
 */
function deleteDatabase (factory, name) {
  return new Promise((resolve, reject) => {
    let req
    try {
      req = factory.deleteDatabase(name)
    } catch (err) {
      reject(mapError(err, 'delete'))
      return
    }
    req.onsuccess = () => resolve()
    req.onerror = () => reject(mapError(req.error, 'delete'))
  })
}

module.exports = {
  SCHEMA_VERSION,
  META,
  IDX,
  VAL,
  CHECK_ID,
  CODES,
  IdbStorageError,
  isQuotaError,
  mapError,
  factoryFrom,
  openDatabase,
  txDone,
  request,
  deleteDatabase
}
