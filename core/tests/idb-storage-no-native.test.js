/**
 * Corestore on IdbStorage with `rocksdb-native` resolved to IdbStorage and
 * `device-file` to a stub, the aliases a browser bundle (M5) will use. Proves
 * the backend covers everything hypercore-storage needs from rocksdb-native,
 * including ColumnFamily, and that the native addon is never loaded.
 */

const Module = require('module')
const path = require('path')

const ALIASES = {
  'rocksdb-native': path.join(__dirname, '..', 'lib', 'idb-storage', 'index.js'),
  'device-file': path.join(__dirname, 'helpers', 'device-file-stub.js')
}
const resolve = Module._resolveFilename
Module._resolveFilename = function (request, ...rest) {
  return resolve.call(this, ALIASES[request] || request, ...rest)
}

const { test } = require('node:test')
const assert = require('node:assert')
const b4a = require('b4a')
const Corestore = require('corestore')
const IdbStorage = require('../lib/idb-storage')
const { newFactory, testKey } = require('./helpers/idb-test-utils')

test('Corestore runs with rocksdb-native aliased to IdbStorage', async () => {
  const factory = newFactory()
  const key = testKey(5)
  let store = new Corestore(new IdbStorage('aliased', { key, indexedDB: factory }))
  let core = store.get({ name: 'c' })
  await core.ready()
  for (let i = 0; i < 10; i++) await core.append(b4a.from('block ' + i))
  await store.close()

  store = new Corestore(new IdbStorage('aliased', { key, indexedDB: factory }))
  core = store.get({ name: 'c' })
  await core.ready()
  assert.strictEqual(core.length, 10)
  assert.strictEqual(b4a.toString(await core.get(9)), 'block 9')
  await store.close()

  const loaded = Object.keys(require.cache)
  assert.ok(!loaded.some((p) => p.includes(path.join('node_modules', 'rocksdb-native'))), 'native rocksdb never loaded')
  assert.ok(!loaded.some((p) => p.includes(path.join('node_modules', 'device-file'))), 'device-file never loaded')
})
