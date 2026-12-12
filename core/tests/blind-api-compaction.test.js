'use strict'

/**
 * RocksDB compaction after the retention sweep (plan b3; the M8 review's
 * "deletion is logical only"): a purge only writes tombstones, and the
 * compaction is what takes the purged bytes off the disk. The proof scans
 * the database files themselves, against the real blind peer (server/,
 * blind-peer 3.12.2, rocksdb-native 3.17.2). The schedule runs on the API's
 * injected clock.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const crypto = require('hypercore-crypto')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { until } = require('./helpers/blind-peer-net')
const { DAY, hex, tempStore, signed, upload, ackOf } = require('./helpers/blind-api-fixtures')
const { Compaction, FULL } = require('../../server/blind-api/compaction')
const config = require('../../server/blind-api/config')
const RocksDB = require('../../server/node_modules/rocksdb-native')
const Corestore = require('../../server/node_modules/corestore')

const { constants } = RocksDB

const token = () => crypto.randomBytes(32)

/**
 * Every file under `dirs` whose bytes contain `needle`. RocksDB's own
 * background compactions may delete a file between the listing and the
 * read: it is skipped.
 */
function filesWith (dirs, needle) {
  const hits = []
  for (const dir of dirs) {
    for (const name of fs.readdirSync(dir, { recursive: true })) {
      let bytes
      try {
        const file = path.join(dir, name)
        if (!fs.statSync(file).isFile()) continue
        bytes = fs.readFileSync(file)
      } catch (err) {
        if (err.code === 'ENOENT') continue
        throw err
      }
      if (bytes.includes(needle)) hits.push(name)
    }
  }
  return hits
}

/** Present somewhere: listed again if a background compaction moved it mid-scan. */
async function onDisk (dirs, needle) {
  await until(async () => filesWith(dirs, needle).length > 0, 2000)
  return true
}

/**
 * A writer core of random blocks: small ones land in SST files, those of
 * 4 KiB or more in blob files (hypercore-storage's minBlobSize). The needles
 * are a slice of each block: random, so compression leaves them literal.
 */
async function randomCore (t, sizes) {
  const store = tempStore(t, 'zapp-compaction-w-')
  const core = store.get({ name: 'writer' })
  await core.ready()
  const needles = []
  for (const size of sizes) {
    const block = crypto.randomBytes(size)
    needles.push(block.subarray(size - 48, size - 16))
    await core.append(block)
  }
  return { core, key: hex(core.key), needles }
}

async function stored (bp, key, n) {
  await until(async () => (await bp.storedBlocks(key)) === n, 8000)
}

const SIZES = [200, 300, 8000, 200, 9000, 6000]

for (const flushed of [true, false]) {
  const where = flushed ? 'in SST and blob files' : 'still in the write-ahead log'
  test('compaction: a purged core\'s bytes are on disk after the purge and gone after the sweep\'s compaction (' + where + ')', async t => {
    const bp = await startRealBlindPeer(t)
    const dirs = [bp.blindPeer.rocks.path, bp.api.state.db.path]
    const gone = await randomCore(t, SIZES)
    // Held and never acked: shares the SST and blob files, and must survive.
    const kept = await randomCore(t, [8000, 8000, 200])
    const tokens = [token(), token()]
    await bp.post('v3/blind/hold', await signed(bp, gone.core, { tokens }))
    await bp.post('v3/blind/hold', await signed(bp, kept.core, { tokens: [token()] }))
    await upload(bp, gone.core)
    await upload(bp, kept.core)
    await stored(bp, gone.key, SIZES.length)
    await stored(bp, kept.key, 3)
    const holdRecord = await bp.api.state.get('h', gone.key)
    if (flushed) {
      await bp.blindPeer.store.storage.db.flush()
      await bp.blindPeer.rocks.flush()
      await bp.api.state.db.flush()
    }

    for (const tk of tokens) await bp.post('v3/blind/ack', ackOf(gone.core, SIZES.length, tk))
    await until(async () => (await bp.blindPeer.db.getCoreRecord(gone.core.key)) === null)
    assert.equal(await bp.api.state.get('h', gone.key), null, 'purged')

    // Logical deletion only: every purged block, and the hold's token hashes
    // in the API's own database, are still in the files.
    const tokenNeedles = holdRecord.tokens.map(h => Buffer.from(h))
    for (const needle of [...gone.needles, ...tokenNeedles]) {
      assert.ok(await onDisk(dirs, needle), 'present after the purge, before compaction')
    }

    await bp.api.sweep()
    assert.equal(bp.api.metrics().counters.compactions, 1)
    assert.ok(bp.lines.some(line => /^compaction: done in \d+\.\ds$/.test(line)))

    for (const needle of [...gone.needles, ...tokenNeedles]) {
      assert.deepEqual(filesWith(dirs, needle), [], 'gone after compaction')
    }
    // The kept core's blocks were relocated, not lost.
    for (const needle of kept.needles) assert.ok(await onDisk(dirs, needle))
    assert.equal(await bp.storedBlocks(kept.key), 3)

    // Keys at SST file boundaries (a core key, here) stay in the MANIFEST,
    // which RocksDB rewrites only when it opens the database: a restart.
    const storage = bp.blindPeer.rocks.path
    assert.ok(filesWith([storage], gone.core.key).every(name => /^MANIFEST-\d+$/.test(name)), 'no block, record or index: at most a file boundary')
    await bp.api.close()
    await bp.blindPeer.close()
    const rocks = new RocksDB(storage)
    const store = new Corestore(rocks)
    await store.ready()
    await store.close()
    await rocks.close()
    assert.deepEqual(filesWith([storage], gone.core.key), [], 'after a restart, not even the core key')
  })
}

test('compaction: runs after a sweep that follows a delete, at most once per interval, on the API clock', async t => {
  const bp = await startRealBlindPeer(t)
  const runs = () => bp.api.metrics().counters.compactions || 0

  await bp.api.sweep()
  assert.equal(runs(), 1, 'the first sweep after start compacts: a purge before a restart may be pending')
  bp.clock.offset += 2 * DAY
  await bp.api.sweep()
  assert.equal(runs(), 1, 'nothing deleted since: no run, however long ago the last was')

  await bp.api.state.del('h', 'ab'.repeat(32))
  await bp.api.sweep()
  assert.equal(runs(), 2, 'a delete, and over a day since the last run')

  await bp.api.state.del('h', 'cd'.repeat(32))
  bp.clock.offset += DAY - 60 * 1000
  await bp.api.sweep()
  assert.equal(runs(), 2, 'a delete, but under a day since the last run')
  bp.clock.offset += 60 * 1000
  await bp.api.sweep()
  assert.equal(runs(), 3, 'the interval is up: the pending delete is compacted')

  const at = await bp.api.state.getMeta('compactedAt')
  assert.ok(at <= bp.clock.now() && bp.clock.now() - at < 60 * 1000, 'the last run, on the API clock')
  for (const line of bp.lines.filter(l => l.startsWith('compaction'))) assert.match(line, /^compaction: done in \d+\.\ds$/)
})

/** A fake column family: counts its deletes and compactions. */
function fakeDb ({ fail = false, onCompact } = {}) {
  const db = {
    stats: { deletes: 0, rangeDeletes: 0 },
    calls: [],
    async compact (opts) {
      db.calls.push(opts)
      if (onCompact) onCompact()
      if (fail) throw new Error('boom')
    }
  }
  return db
}

function fakeState (meta = {}) {
  return {
    meta,
    async getMeta (name) { return name in meta ? meta[name] : null },
    async putMeta (name, value) { meta[name] = value }
  }
}

function compaction ({ targets, state = fakeState(), intervalMs = DAY, clock = { at: 10 * DAY } }) {
  const counters = {}
  const lines = []
  const c = new Compaction({
    targets: targets.map((db, i) => ({ name: 'db' + i, db })),
    state,
    intervalMs,
    metrics: { inc: (name, by = 1) => { counters[name] = (counters[name] || 0) + by } },
    now: () => clock.at,
    log: line => lines.push(line)
  })
  return { c, counters, lines, state, clock }
}

test('compaction: every column family is compacted whole, bottommost level and blob GC forced', async () => {
  const a = fakeDb()
  const b = fakeDb()
  const { c } = compaction({ targets: [a, b] })
  assert.equal(await c.afterSweep(), true)
  for (const db of [a, b]) assert.deepEqual(db.calls, [FULL])
  assert.equal(FULL.exclusive, false, 'RocksDB\'s own compactions keep running')
  assert.equal(FULL.bottommostLevelCompaction, constants.bottommostLevelCompaction.FORCE)
  assert.equal(FULL.blobGarbageCollectionPolicy, constants.garbageCollectionPolicy.FORCE)
  assert.equal(FULL.blobGarbageCollectionAgeCutoff, 1)
})

test('compaction: a restart inside the interval waits for it; one after it compacts once', async () => {
  const db = fakeDb()
  const clock = { at: 100 * DAY }
  const state = fakeState({ compactedAt: clock.at - 60 * 60 * 1000 })
  const { c } = compaction({ targets: [db], state, clock })
  assert.equal(await c.afterSweep(), false, 'ran an hour before the restart')
  clock.at += DAY
  assert.equal(await c.afterSweep(), true)
  assert.equal(state.meta.compactedAt, clock.at)
  clock.at += 5 * DAY
  assert.equal(await c.afterSweep(), false, 'nothing deleted since')
  db.stats.rangeDeletes++
  assert.equal(await c.afterSweep(), true)
  assert.equal(db.calls.length, 2)
})

test('compaction: a last run stamped in the future (a clock that was ahead) does not hold runs off', async () => {
  const db = fakeDb()
  const clock = { at: 100 * DAY }
  const state = fakeState({ compactedAt: clock.at + 365 * DAY })
  const { c } = compaction({ targets: [db], state, clock })
  assert.equal(await c.afterSweep(), true)
  assert.equal(state.meta.compactedAt, clock.at, 'restamped on the clock as it is now')
})

test('compaction: deletes written during a run are compacted by the next one', async () => {
  const db = fakeDb({ onCompact: () => { db.stats.deletes++ } })
  const { c, clock } = compaction({ targets: [db] })
  assert.equal(await c.afterSweep(), true)
  clock.at += DAY
  assert.equal(await c.afterSweep(), true, 'a delete raced the first run')
})

test('compaction: a failure is counted, logged without detail and retried after the next sweep', async () => {
  const bad = fakeDb({ fail: true })
  const { c, counters, lines, state } = compaction({ targets: [bad] })
  assert.equal(await c.afterSweep(), false)
  assert.equal(counters.compactionErrors, 1)
  assert.deepEqual(lines, ['compaction: failed'])
  assert.equal(state.meta.compactedAt, undefined, 'not marked done')
  assert.equal(await c.afterSweep(), false)
  assert.equal(bad.calls.length, 2, 'retried')
})

test('compaction: an interval of 0 turns it off; a closed one never starts', async () => {
  const db = fakeDb()
  assert.equal(await compaction({ targets: [db], intervalMs: 0 }).c.afterSweep(), false)
  const { c } = compaction({ targets: [db] })
  c.close()
  assert.equal(await c.afterSweep(), false)
  assert.equal(db.calls.length, 0)
})

test('compaction: BLIND_API_COMPACT_INTERVAL_MS, a day by default', () => {
  assert.equal(config.resolve(config.fromEnv({})).compactIntervalMs, DAY)
  assert.equal(config.resolve(config.fromEnv({ BLIND_API_COMPACT_INTERVAL_MS: '0' })).compactIntervalMs, 0)
  assert.equal(config.resolve(config.fromEnv({ BLIND_API_COMPACT_INTERVAL_MS: '604800000' })).compactIntervalMs, 7 * DAY)
  assert.throws(() => config.fromEnv({ BLIND_API_COMPACT_INTERVAL_MS: '-1' }))
  assert.throws(() => config.resolve({ compactIntervalMs: 1.5 }))
})
