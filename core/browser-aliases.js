'use strict'

/**
 * Module aliases a browser bundle of core/browser.js needs (W8's Vite or
 * esbuild config), as absolute paths. This file is for build tools under
 * Node; it is not part of any bundle.
 *
 *   const { BROWSER_ALIASES } = require('zappmessaging/core/browser-aliases.js')
 *   // vite:    resolve: { alias: BROWSER_ALIASES }
 *   // esbuild: alias: BROWSER_ALIASES
 *
 * Each entry replaces a Bare/Node-only module that something on the browser
 * path requires:
 * - sodium-universal → the sodium-javascript build plus the fills the stack
 *   needs (lib/browser/sodium.js);
 * - rocksdb-native → IdbStorage (M6), which exports the ColumnFamily
 *   hypercore-storage asks for;
 * - device-file, udx-native → stubs that throw if constructed (the browser
 *   store is IdbStorage, and the DHT is reached through the relay);
 * - fs, path → the little hypercore-storage touches with IdbStorage.
 *
 * The same map is applied to Node's resolver by the tests that run the
 * browser path in Node (core/tests/helpers/browser-env.js), so the tests and
 * the bundle resolve the same files.
 */

const path = require('path')

const lib = path.join(__dirname, 'lib')

const BROWSER_ALIASES = Object.freeze({
  'sodium-universal': path.join(lib, 'browser', 'sodium.js'),
  'rocksdb-native': path.join(lib, 'idb-storage', 'index.js'),
  'device-file': path.join(lib, 'browser', 'stubs', 'device-file.js'),
  'udx-native': path.join(lib, 'browser', 'stubs', 'udx-native.js'),
  fs: path.join(lib, 'browser', 'stubs', 'fs.js'),
  path: path.join(lib, 'browser', 'stubs', 'path.js')
})

/**
 * Modules that must never load on the browser path: native addons, Bare
 * modules, and Node built-ins with no browser equivalent. (bare-events is
 * plain JavaScript and runs in browsers; `events`, `buffer` and `process`
 * come from the bundler's polyfills.)
 */
const FORBIDDEN = Object.freeze([
  'sodium-native', 'udx-native', 'rocksdb-native', 'device-file', 'fs-native-extensions',
  'bare-fs', 'bare-path', 'bare-os', 'bare-crypto', 'bare-ipc', 'bare-pipe', 'bare-tcp', 'bare-dns',
  'fs', 'path', 'os', 'net', 'dgram', 'tls', 'http', 'https', 'http2', 'dns', 'child_process',
  'worker_threads', 'cluster', 'crypto', 'module', 'v8', 'vm', 'readline', 'tty', 'zlib'
])

module.exports = { BROWSER_ALIASES, FORBIDDEN }
