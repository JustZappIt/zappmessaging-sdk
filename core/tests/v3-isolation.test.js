'use strict'

/**
 * v3 runs beside v2 without touching it: nothing the phone worklet loads
 * (core/index.js and everything under core/lib outside v3/) requires the v3
 * modules, so the phones' wire behaviour and bundles can't change through
 * them. The same holds for the browser seams (M5): core/browser.js,
 * core/lib/browser/ and the IndexedDB backend are for the web only, and the
 * phone bundles carry none of them or their dependencies. M10b's import
 * session (core/lib/v2-import/) is web only too: it reads the phones' v2
 * modules, and no phone module reads it.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

test('no v2 module requires protocol v3', () => {
  const core = path.join(__dirname, '..')
  const files = [path.join(core, 'index.js')]
  for (const name of fs.readdirSync(path.join(core, 'lib'))) {
    if (name.endsWith('.js')) files.push(path.join(core, 'lib', name))
  }
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(src, /require\([^)]*v3[^)]*\)/, path.relative(core, file) + ' requires v3')
    assert.doesNotMatch(src, /require\([^)]*(browser|idb-storage|dht-relay|sodium-javascript|@noble|v2-import)[^)]*\)/, path.relative(core, file) + ' requires browser code')
  }
})

test('the browser seams require nothing Bare-only', () => {
  const core = path.join(__dirname, '..')
  const dirs = [path.join(core, 'lib', 'browser'), path.join(core, 'lib', 'browser', 'stubs'), path.join(core, 'lib', 'v3'), path.join(core, 'lib', 'idb-storage'), path.join(core, 'lib', 'v2-import')]
  const files = [path.join(core, 'browser.js')]
  for (const dir of dirs) for (const name of fs.readdirSync(dir)) if (name.endsWith('.js')) files.push(path.join(dir, name))
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    for (const [, spec] of src.matchAll(/require\('([^']+)'\)/g)) {
      // bare-events is plain JavaScript; every other bare-* module is Bare-only.
      assert.ok(!/^bare-/.test(spec) || spec === 'bare-events', path.relative(core, file) + ' requires ' + spec)
      assert.ok(!['sodium-native', 'udx-native', 'rocksdb-native', 'hyperdht', 'fs', 'os', 'net', 'crypto'].includes(spec) || file.includes('browser-aliases'), path.relative(core, file) + ' requires ' + spec)
    }
  }
})

test('the phone worklet bundles carry no v3 code', () => {
  const root = path.join(__dirname, '..', '..')
  const bundles = [
    path.join(root, 'android', 'src', 'main', 'assets', 'worklet.bundle'),
    path.join(root, 'ios', 'Resources', 'worklet.bundle')
  ].filter(f => fs.existsSync(f))
  assert.ok(bundles.length > 0, 'the committed Android bundle is missing')
  const markers = [
    'core/lib/v3', 'zapp-chat/v3', 'zapp-hello:v3', 'zapp-have:v2', 'zapp-hold:v1', 'zapp-ack:v1', 'v3/blind/hold', 'group-rekey',
    // the browser seams (M5) and what only they use
    'core/browser.js', 'core/lib/browser', 'core/lib/idb-storage', 'zapp-idb-storage', '/node_modules/@zapp/',
    '/node_modules/sodium-javascript/', '/node_modules/@noble/', 'crypto_scalarmult_ed25519_noclamp failed', 'relaySwarmFactory', 'mailbox-deposit',
    // the import session (M10b)
    'core/lib/v2-import', 'ImportSession', 'v2-import'
  ]
  for (const file of bundles) {
    const src = fs.readFileSync(file, 'latin1')
    // Control: the path markers above have the form the bundles use.
    assert.ok(src.includes('/node_modules/sodium-native/'), path.relative(root, file) + ' has no module paths to check')
    for (const marker of markers) assert.ok(!src.includes(marker), path.relative(root, file) + ' contains ' + marker)
  }
})
