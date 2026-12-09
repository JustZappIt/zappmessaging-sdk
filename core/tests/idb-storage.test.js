/**
 * Unit tests for the IndexedDB storage backend (core/lib/idb-storage):
 * sealing, behaviour against rocksdb-native itself, snapshots, garbage,
 * tamper and wrong-key handling, quota errors and purge. fake-indexeddb.
 */

const { test } = require('node:test')
const assert = require('node:assert')
const os = require('os')
const path = require('path')
const fs = require('fs')
const b4a = require('b4a')
const RocksDB = require('rocksdb-native')
const IdbStorage = require('../lib/idb-storage')
const seal = require('../lib/idb-storage/seal')
const { rawDump, rawBytes, contains, injectQuota, newFactory, testKey } = require('./helpers/idb-test-utils')

const B = (s) => b4a.from(s)
const hex = (b) => (b === null ? null : b4a.toString(b, 'hex'))

function open (factory, name = 'db', key = testKey(), extra = {}) {
  return new IdbStorage(name, { key, indexedDB: factory, ...extra })
}

async function collect (ite) {
  const out = []
  for await (const { key, value } of ite) out.push([hex(key), hex(value)])
  return out
}

// Deterministic PRNG so a failure is reproducible.
function prng (seed) {
  let s = seed >>> 0
  return () => {
    s ^= s << 13; s >>>= 0
    s ^= s >>> 17
    s ^= s << 5; s >>>= 0
    return s / 0x100000000
  }
}

test('seal: round trip, AD, key and tamper checks', () => {
  const { enc } = seal.deriveKeys(testKey(), 'db')
  const ad = B('v-record-1')
  const msg = B('hello sealed world')
  const sealed = seal.seal(enc, ad, msg)
  assert.ok(b4a.equals(seal.open(enc, ad, sealed), msg))
  assert.strictEqual(seal.open(enc, B('v-record-2'), sealed), null, 'moved record must not open')
  assert.strictEqual(seal.open(seal.deriveKeys(testKey(8), 'db').enc, ad, sealed), null, 'wrong key')
  assert.strictEqual(seal.open(seal.deriveKeys(testKey(), 'other').enc, ad, sealed), null, 'other database')
  const bad = b4a.from(sealed)
  bad[bad.length - 1] ^= 1
  assert.strictEqual(seal.open(enc, ad, bad), null, 'tampered')
  assert.ok(b4a.equals(seal.open(enc, ad, seal.seal(enc, ad, b4a.alloc(0))), b4a.alloc(0)), 'empty value')
  assert.ok(!b4a.equals(seal.seal(enc, ad, msg), sealed), 'fresh nonce each time')
  assert.throws(() => seal.deriveKeys(b4a.alloc(16), 'db'), /32 bytes/)
})

test('seal: lengths are padded into Padmé buckets', () => {
  const { enc } = seal.deriveKeys(testKey(), 'db')
  const len = (n) => seal.seal(enc, B('a'), b4a.alloc(n)).byteLength
  assert.strictEqual(len(0), len(20), 'short values share the 32-byte floor')
  assert.strictEqual(len(1000), len(1001))
  for (const n of [0, 1, 31, 32, 100, 1000, 5000, 65536]) {
    const padded = seal.paddedLength(n)
    assert.ok(padded > n && padded <= Math.max(32, Math.ceil((n + 1) * 1.12)), 'overhead within 12% for ' + n)
  }
})

test('behaves like rocksdb-native for random batches, ranges and reopen', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-idb-conf-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const rocks = new RocksDB(dir)
  const factory = newFactory()
  let idb = open(factory)
  await rocks.ready()
  await idb.ready()

  const rand = prng(0x5eed)
  const rkey = () => {
    const n = 1 + Math.floor(rand() * 3)
    const k = b4a.alloc(n)
    for (let i = 0; i < n; i++) k[i] = Math.floor(rand() * 6)
    return k
  }
  const rval = () => {
    const v = b4a.alloc(Math.floor(rand() * 40))
    for (let i = 0; i < v.length; i++) v[i] = Math.floor(rand() * 256)
    return v
  }

  async function compareAll (label) {
    assert.deepStrictEqual(await collect(idb.iterator({})), await collect(rocks.iterator({})), label + ': full scan')
    for (let q = 0; q < 25; q++) {
      const range = {}
      // One lower and one upper bound at most: RocksDB's answer when gt and gte
      // (or lt and lte) are both given is an artefact, and nothing passes both.
      if (rand() < 0.5) range[rand() < 0.5 ? 'gt' : 'gte'] = rkey()
      if (rand() < 0.5) range[rand() < 0.5 ? 'lt' : 'lte'] = rkey()
      const opts = { reverse: rand() < 0.5 }
      if (rand() < 0.3) opts.limit = Math.floor(rand() * 5)
      assert.deepStrictEqual(await collect(idb.iterator(range, opts)), await collect(rocks.iterator(range, opts)), label + ': range ' + q)
    }
    const r1 = idb.read({ autoDestroy: true })
    const r2 = rocks.read({ autoDestroy: true })
    const keys = Array.from({ length: 20 }, rkey)
    const p1 = keys.map((k) => r1.get(k))
    const p2 = keys.map((k) => r2.get(k))
    r1.tryFlush()
    r2.tryFlush()
    assert.deepStrictEqual((await Promise.all(p1)).map(hex), (await Promise.all(p2)).map(hex), label + ': gets')
  }

  for (let round = 0; round < 120; round++) {
    const w1 = idb.write({ autoDestroy: true })
    const w2 = rocks.write({ autoDestroy: true })
    const n = 1 + Math.floor(rand() * 8)
    for (let i = 0; i < n; i++) {
      const p = rand()
      if (p < 0.6) {
        const k = rkey()
        const v = rand() < 0.05 ? null : rval()
        w1.tryPut(k, v)
        w2.tryPut(k, v)
      } else if (p < 0.85) {
        const k = rkey()
        w1.tryDelete(k)
        w2.tryDelete(k)
      } else {
        let a = rkey()
        let b = rkey()
        if (b4a.compare(a, b) > 0) [a, b] = [b, a]
        w1.tryDeleteRange(a, b)
        w2.tryDeleteRange(a, b)
      }
    }
    await Promise.all([w1.flush(), w2.flush()])
    if (round % 10 === 9) await compareAll('round ' + round)
  }

  // Big batches take the bulk merge and filter paths of the key index.
  for (const step of ['put', 'delete']) {
    const w1 = idb.write({ autoDestroy: true })
    const w2 = rocks.write({ autoDestroy: true })
    if (step === 'put') {
      for (let i = 0; i < 200; i++) {
        const k = rkey()
        const v = rval()
        w1.tryPut(k, v)
        w2.tryPut(k, v)
      }
    } else {
      w1.tryDeleteRange(B([1]), B([4]))
      w2.tryDeleteRange(B([1]), B([4]))
    }
    await Promise.all([w1.flush(), w2.flush()])
    await compareAll('bulk ' + step)
  }

  // A backwards range fails the whole batch in both.
  for (const db of [idb, rocks]) {
    const w = db.write({ autoDestroy: true })
    w.tryPut(B('never'), B('written'))
    w.tryDeleteRange(B([3]), B([1]))
    await assert.rejects(w.flush(), (err) => /end key comes before start key/.test(err.message + (err.cause && err.cause.message)))
  }

  await idb.close()
  idb = open(factory)
  await idb.ready()
  await compareAll('after reopen')
  await idb.close()
  await rocks.close()
})

test('read batches: missing keys, empty values, destroy, read-your-writes', async () => {
  const db = open(newFactory())
  await db.put(B('a'), B('1'))
  await db.put(B('empty'), null)
  const r = db.read()
  const pa = r.get(B('a'))
  const pm = r.get(B('missing'))
  const pe = r.get('empty')
  await r.flush()
  assert.strictEqual(b4a.toString(await pa), '1')
  assert.strictEqual(await pm, null)
  assert.strictEqual((await pe).byteLength, 0)

  const r2 = db.read()
  const pending = r2.get(B('a'))
  r2.destroy()
  await assert.rejects(pending, /destroyed/)

  const got = await db.get(B('a'))
  got.fill(0) // the caller owns returned buffers
  assert.strictEqual(b4a.toString(await db.get(B('a'))), '1')
  await db.close()
})

test('snapshots keep their view; garbage goes once released', async () => {
  const factory = newFactory()
  const db = open(factory)
  const w = db.write()
  for (let i = 0; i < 10; i++) w.tryPut(B('k' + i), B('v' + i))
  await w.flush()

  const snap = db.snapshot()
  await db.put(B('k1'), B('changed'))
  await db.deleteRange(B('k5'), B('k8'))
  await db.put(B('k99'), B('new'))
  await db.compactRange()

  assert.strictEqual(b4a.toString(await snap.get(B('k1'))), 'v1')
  assert.strictEqual(b4a.toString(await snap.get(B('k6'))), 'v6')
  assert.strictEqual(await snap.get(B('k99')), null)
  assert.strictEqual((await collect(snap.iterator({}))).length, 10)
  assert.strictEqual(b4a.toString(await db.get(B('k1'))), 'changed')
  assert.strictEqual((await collect(db.iterator({}))).length, 8)
  await assert.rejects(snap.write().flush(), /snapshot/)

  // The snapshot pins 4 superseded records.
  assert.strictEqual(db.stats().garbage, 4)
  await snap.close()
  const swept = await db.sweep()
  assert.strictEqual(swept.deleted, 4)
  assert.strictEqual(swept.garbage, 0)

  await db.close()
  const dump = await rawDump(factory, 'db')
  assert.strictEqual(dump.idx.length, 8)
  assert.strictEqual(dump.val.length, 8, 'one value record per live key')
})

test('an open iterator keeps the records it will read', async () => {
  const db = open(newFactory())
  const w = db.write()
  for (let i = 0; i < 100; i++) w.tryPut(B('k' + String(i).padStart(3, '0')), B('v' + i))
  await w.flush()

  const ite = db.iterator({ gte: B('k') })
  const seen = []
  for await (const { key, value } of ite) {
    if (seen.length === 0) {
      await db.deleteRange(B('k'), B('l'))
      await db.compactRange()
    }
    seen.push(b4a.toString(key) + '=' + b4a.toString(value))
  }
  assert.strictEqual(seen.length, 100)
  assert.strictEqual(seen[99], 'k099=v99')
  assert.strictEqual((await collect(db.iterator({}))).length, 0)
  assert.strictEqual((await db.sweep()).garbage, 0)
  await db.close()
})

test('nothing readable sits in IndexedDB: keys, values and lengths are sealed', async () => {
  const factory = newFactory()
  const db = open(factory)
  await db.put(B('alias/secret-conversation-name'), B('MARKER-plaintext-message-body'))
  await db.put(B('another-key-MARKERK'), B('x'.repeat(3)))
  await db.close()

  const bytes = await rawBytes(factory, 'db')
  for (const s of ['secret-conversation-name', 'MARKER', 'alias', 'xxx']) {
    assert.ok(!contains(bytes, s), s + ' must not be stored in the clear')
  }
  const dump = await rawDump(factory, 'db')
  assert.deepStrictEqual(dump.storeNames, ['idx', 'meta', 'val'])
  assert.deepStrictEqual(dump.meta.map((r) => b4a.toString(r.key)), ['check'])
  for (const r of [...dump.idx, ...dump.val]) assert.strictEqual(r.key.byteLength, 16, 'ids are 16 opaque bytes')
  assert.strictEqual(dump.val[0].value.byteLength, dump.val[1].value.byteLength, 'short values share a length bucket')
})

test('wrong key, tampering and missing records are refused', async () => {
  const factory = newFactory()
  const db = open(factory)
  await db.put(B('a'), B('1'))
  await db.put(B('b'), B('2'))
  await db.close()

  await assert.rejects(open(factory, 'db', testKey(9)).ready(), { code: 'STORAGE_BAD_KEY' })

  // Swap two value records: the AD binds each to its own id, so neither opens.
  const raw = await rawDump(factory, 'db')
  await rewrite(factory, 'val', [[raw.val[0].key, raw.val[1].value], [raw.val[1].key, raw.val[0].value]])
  const db2 = open(factory)
  await assert.rejects(db2.get(B('a')), { code: 'STORAGE_CORRUPT' })
  await db2.close()

  // An index record copied under another id fails at open.
  await rewrite(factory, 'idx', [[raw.idx[0].key, raw.idx[1].value]])
  await assert.rejects(open(factory).ready(), { code: 'STORAGE_CORRUPT' })
})

async function rewrite (factory, store, pairs) {
  const db = await new Promise((resolve, reject) => {
    const r = factory.open('db')
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
  const tx = db.transaction(store, 'readwrite')
  for (const [k, v] of pairs) tx.objectStore(store).put(new Uint8Array(v), new Uint8Array(k))
  await new Promise((resolve) => { tx.oncomplete = resolve })
  db.close()
}

for (const mode of ['abort', 'throw']) {
  test('quota exceeded (' + mode + '): clean error, nothing half-written, recovers', async () => {
    const factory = newFactory()
    const errors = []
    const db = open(factory, 'db', testKey(), { onerror: (e) => errors.push(e) })
    await db.put(B('a'), B('old'))

    const restore = injectQuota(mode)
    try {
      const w = db.write()
      w.tryPut(B('a'), B('new'))
      w.tryPut(B('b'), B('new'))
      await assert.rejects(w.flush(), (err) => {
        assert.strictEqual(err.code, 'STORAGE_QUOTA_EXCEEDED')
        assert.strictEqual(err.name, 'IdbStorageError')
        assert.strictEqual(err.cause.name, 'QuotaExceededError')
        return true
      })
    } finally {
      restore()
    }
    assert.ok(errors.some((e) => e.code === 'STORAGE_QUOTA_EXCEEDED'), 'onerror hears about it')
    assert.strictEqual(b4a.toString(await db.get(B('a'))), 'old')
    assert.strictEqual(await db.get(B('b')), null)

    await db.put(B('b'), B('after'))
    await db.close()
    const again = open(factory)
    assert.strictEqual(b4a.toString(await again.get(B('a'))), 'old')
    assert.strictEqual(b4a.toString(await again.get(B('b'))), 'after')
    await again.close()
  })
}

test('purge deletes the database; another tab deleting it closes this one', async () => {
  const factory = newFactory()
  const db = open(factory)
  await db.put(B('a'), B('1'))
  await db.purge()
  assert.deepStrictEqual((await factory.databases()).map((d) => d.name), [])

  const errors = []
  const live = open(factory, 'db', testKey(), { onerror: (e) => errors.push(e) })
  await live.put(B('a'), B('1'))
  await IdbStorage.purge('db', { indexedDB: factory }) // no key needed
  assert.deepStrictEqual((await factory.databases()).map((d) => d.name), [])
  assert.strictEqual(errors[0] && errors[0].code, 'STORAGE_CLOSED')
  await assert.rejects(live.put(B('b'), B('2')), { code: 'STORAGE_CLOSED' })
  await live.close()
})

test('closed sessions and missing IndexedDB fail clearly', async () => {
  const db = open(newFactory())
  const session = db.session()
  await session.close()
  assert.throws(() => session.read(), /closed/)
  await db.close()
  assert.throws(() => db.write(), /closed/)
  await assert.rejects(new IdbStorage('x', { key: testKey(), indexedDB: null }).ready(), { code: 'STORAGE_UNAVAILABLE' })

  // A read still in flight when the store closes reports CLOSED, not CORRUPT.
  const racing = open(newFactory(), 'db', testKey(), { cacheBytes: 0 })
  await racing.put(B('a'), B('1'))
  const pending = racing.get(B('a'))
  const closing = racing.close()
  await assert.rejects(pending, { code: 'STORAGE_CLOSED' })
  await closing
})

test('a second open of the same database is refused while the first is open', async () => {
  // Minimal LockManager (navigator.locks is missing on older Node).
  const held = new Set()
  const locks = {
    async request (name, opts, cb) {
      if (held.has(name)) return cb(null)
      held.add(name)
      try {
        return await cb({ name })
      } finally {
        held.delete(name)
      }
    }
  }
  const factory = newFactory()
  const first = open(factory, 'db', testKey(), { locks })
  await first.put(B('a'), B('1'))
  await assert.rejects(open(factory, 'db', testKey(), { locks }).ready(), { code: 'STORAGE_LOCKED' })
  await first.close()
  const second = open(factory, 'db', testKey(), { locks })
  assert.strictEqual(b4a.toString(await second.get(B('a'))), '1')
  await assert.rejects(open(factory, 'db', testKey(9), { locks }).ready(), { code: 'STORAGE_LOCKED' })
  await second.close()
  await assert.rejects(open(factory, 'db', testKey(9), { locks }).ready(), { code: 'STORAGE_BAD_KEY' })
  assert.strictEqual(held.size, 0, 'a failed open gives the lock back')
})
