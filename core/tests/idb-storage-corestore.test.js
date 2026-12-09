/**
 * Corestore / Hypercore on the IndexedDB storage backend (fake-indexeddb):
 * persistence, replication with a RocksDB-backed peer, what reaches
 * IndexedDB, the retention hooks (clear, purge, sweep) and quota errors.
 */

const { test } = require('node:test')
const assert = require('node:assert')
const os = require('os')
const path = require('path')
const fs = require('fs')
const b4a = require('b4a')
const Corestore = require('corestore')
const IdbStorage = require('../lib/idb-storage')
const { clearBlocks, purgeCore, purgeAll } = require('../lib/idb-storage/retention')
const { rawDump, rawBytes, decryptedValues, contains, injectQuota, newFactory, testKey } = require('./helpers/idb-test-utils')

const NAME = 'zapp-chat'
const KEY = testKey(3)

function idbStore (factory, extra = {}) {
  return new Corestore(new IdbStorage(NAME, { key: KEY, indexedDB: factory, ...extra }))
}

const block = (i) => b4a.from('MSG-' + String(i).padStart(4, '0') + '-' + 'body '.repeat(8))

async function appendN (core, from, to) {
  for (let i = from; i < to; i++) await core.append(block(i))
}

async function plaintextBlocksHeld (factory) {
  const plain = b4a.concat(await decryptedValues(factory, NAME, KEY))
  const held = []
  for (let i = 0; i < 100; i++) if (contains(plain, 'MSG-' + String(i).padStart(4, '0'))) held.push(i)
  return held
}

test('a named core persists across reopen, with the same key', async () => {
  const factory = newFactory()
  let store = idbStore(factory)
  let core = store.get({ name: 'conversation-dm-alice' })
  await core.ready()
  await appendN(core, 0, 30)
  const key = core.key
  await store.close()

  store = idbStore(factory)
  core = store.get({ name: 'conversation-dm-alice' })
  await core.ready()
  assert.ok(b4a.equals(core.key, key))
  assert.strictEqual(core.length, 30)
  assert.ok(b4a.equals(await core.get(17), block(17)))
  await core.append(block(30))
  assert.strictEqual(core.length, 31)
  await store.close()
})

test('IndexedDB holds no core names, keys or block plaintext', async () => {
  const factory = newFactory()
  const store = idbStore(factory)
  const core = store.get({ name: 'conversation-dm-alice' })
  await core.ready()
  await appendN(core, 0, 5)
  const { key, discoveryKey } = core
  await store.close()

  const bytes = await rawBytes(factory, NAME)
  assert.ok(!contains(bytes, 'conversation-dm-alice'), 'core name')
  assert.ok(!contains(bytes, key), 'core public key')
  assert.ok(!contains(bytes, discoveryKey), 'discovery key')
  assert.ok(!contains(bytes, 'MSG-0001'), 'block plaintext')
  assert.ok(!contains(bytes, 'body body'), 'block plaintext')

  // With the key, all of it is there: the sealing is the only thing hiding it.
  const plain = b4a.concat(await decryptedValues(factory, NAME, KEY))
  assert.ok(contains(plain, 'MSG-0001'))
})

test('replicates both ways with a RocksDB-backed peer', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-idb-repl-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const factory = newFactory()
  const browser = idbStore(factory)
  const native = new Corestore(dir)

  const writer = native.get({ name: 'phone-core' })
  await writer.ready()
  await appendN(writer, 0, 12)
  const mine = browser.get({ name: 'web-core' })
  await mine.ready()
  await appendN(mine, 50, 60)

  const s1 = browser.replicate(true)
  const s2 = native.replicate(false)
  s1.pipe(s2).pipe(s1)

  const fromPhone = browser.get({ key: writer.key })
  await fromPhone.ready()
  assert.ok(b4a.equals(await fromPhone.get(11, { timeout: 5000 }), block(11)))
  await fromPhone.download({ start: 0, end: 12 }).done()
  const fromWeb = native.get({ key: mine.key })
  await fromWeb.ready()
  assert.ok(b4a.equals(await fromWeb.get(9, { timeout: 5000 }), block(59)))

  s1.destroy()
  s2.destroy()
  await browser.close()
  await native.close()

  // The downloaded blocks survive a reopen, verified by Hypercore on read.
  const again = idbStore(factory)
  const copy = again.get({ key: writer.key })
  await copy.ready()
  assert.strictEqual(copy.contiguousLength, 12)
  assert.ok(b4a.equals(await copy.get(3, { wait: false }), block(3)))
  await again.close()
})

test('retention: cleared blocks leave IndexedDB at once', async () => {
  const factory = newFactory()
  const store = idbStore(factory)
  const core = store.get({ name: 'old-chat' })
  await core.ready()
  await appendN(core, 0, 40)

  await clearBlocks(store, core, 0, 25)
  assert.strictEqual(store.storage.rocks.stats().garbage, 0, 'nothing left waiting')
  assert.strictEqual(await core.has(0), false)
  assert.ok(b4a.equals(await core.get(30), block(30)))
  await store.close()

  const held = await plaintextBlocksHeld(factory)
  assert.deepStrictEqual(held, Array.from({ length: 15 }, (_, i) => 25 + i), 'only blocks 25..39 remain, even to the key holder')
})

test('retention: a plain core.clear() is swept in the background too', async () => {
  const factory = newFactory()
  const store = idbStore(factory)
  const core = store.get({ name: 'old-chat' })
  await core.ready()
  await appendN(core, 0, 10)
  await core.clear(0, 10)
  const start = Date.now()
  while (store.storage.rocks.stats().garbage > 0 && Date.now() - start < 3000) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.strictEqual(store.storage.rocks.stats().garbage, 0)
  assert.deepStrictEqual(await plaintextBlocksHeld(factory), [])
  await store.close()
})

test('retention: purging a core removes its records; the rest is untouched', async () => {
  const factory = newFactory()
  const store = idbStore(factory)
  const keep = store.get({ name: 'keep' })
  await keep.ready()
  await appendN(keep, 0, 3)
  await store.storage.rocks.compactRange()
  const before = (await rawDump(factory, NAME)).val.length

  const doomed = store.get({ name: 'doomed' })
  await doomed.ready()
  await appendN(doomed, 10, 30)
  const dk = doomed.discoveryKey
  await assert.rejects(purgeCore(store, dk), /Close every session/)
  await doomed.close()
  assert.strictEqual(await purgeCore(store, dk), true)
  assert.strictEqual(await purgeCore(store, dk), false, 'already gone')

  const after = (await rawDump(factory, NAME)).val.length
  assert.strictEqual(after, before, 'every record of the purged core is gone')
  assert.deepStrictEqual(await plaintextBlocksHeld(factory), [0, 1, 2])
  assert.ok(b4a.equals(await keep.get(2), block(2)))

  const reopened = store.get({ name: 'doomed' })
  await reopened.ready()
  assert.strictEqual(reopened.length, 0, 'the name now opens an empty core')
  await store.close()
})

test('retention: purgeAll deletes the database', async () => {
  const factory = newFactory()
  const store = idbStore(factory)
  const core = store.get({ name: 'any' })
  await core.ready()
  await appendN(core, 0, 3)
  await purgeAll(store)
  assert.deepStrictEqual(await factory.databases(), [])
})

test('quota exceeded on append surfaces cleanly and the core stays usable', async () => {
  const factory = newFactory()
  const errors = []
  const store = idbStore(factory, { onerror: (err) => errors.push(err) })
  const core = store.get({ name: 'busy' })
  await core.ready()
  await appendN(core, 0, 5)

  const restore = injectQuota('abort')
  try {
    await assert.rejects(core.append(block(5)), { code: 'STORAGE_QUOTA_EXCEEDED' })
  } finally {
    restore()
  }
  assert.ok(errors.length > 0 && errors.every((e) => e.code === 'STORAGE_QUOTA_EXCEEDED'))
  assert.strictEqual(core.length, 5)

  await core.append(block(5))
  await store.close()

  const again = idbStore(factory)
  const reopened = again.get({ name: 'busy' })
  await reopened.ready()
  assert.strictEqual(reopened.length, 6)
  assert.ok(b4a.equals(await reopened.get(5), block(5)))
  await again.close()
})
