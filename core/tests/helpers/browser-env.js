'use strict'

/**
 * Runs the browser path under Node, resolving modules as a browser bundle
 * does:
 * - core/browser-aliases.js, which W8's bundle applies;
 * - each package's `browser` field (hyperdht → its stub, quickbit and simdle
 *   → their JavaScript fallbacks, ...), which bundlers apply on their own.
 * It records every module request so a test can assert that nothing Bare- or
 * Node-only was loaded.
 *
 * Require this before anything else in the test file. It changes resolution
 * for the whole process (test files and helpers excepted), so a test that
 * also needs the native stack (a DHT testnet, the relay server) runs that in
 * a child process (browser-net.js).
 */

const Module = require('module')
const fs = require('fs')
const path = require('path')
const { BROWSER_ALIASES, FORBIDDEN } = require('../../browser-aliases')

const TESTS = path.join(__dirname, '..') + path.sep
const EMPTY = path.join(__dirname, 'empty-module.js')
const requested = new Set()
const loadedForbidden = new Set()
const forbidden = new Set(FORBIDDEN)
const pkgCache = new Map()

/** The nearest package.json above `file`: { dir, json } or null. */
function packageOf (file) {
  let dir = path.dirname(file)
  while (dir !== path.dirname(dir)) {
    if (pkgCache.has(dir)) return pkgCache.get(dir)
    const p = path.join(dir, 'package.json')
    if (fs.existsSync(p)) {
      let json = null
      try { json = JSON.parse(fs.readFileSync(p, 'utf8')) } catch (_) {}
      const found = json && json.name ? { dir, json } : null
      if (found) {
        pkgCache.set(dir, found)
        return found
      }
    }
    dir = path.dirname(dir)
  }
  return null
}

function browserField (pkg) {
  return pkg && pkg.json.browser !== undefined ? pkg.json.browser : null
}

/** A module-name replacement from the requiring package's browser field. */
function mappedRequest (request, parentFile) {
  const field = browserField(parentFile ? packageOf(parentFile) : null)
  if (!field || typeof field !== 'object' || !(request in field)) return undefined
  return field[request]
}

/** A file replacement from the resolved file's own package's browser field. */
function mappedFile (file) {
  const pkg = packageOf(file)
  const field = browserField(pkg)
  if (!field) return file
  const main = path.resolve(pkg.dir, pkg.json.main || 'index.js')
  if (typeof field === 'string') {
    return file === main || file === main + '.js' ? path.resolve(pkg.dir, field) : file
  }
  const rel = './' + path.relative(pkg.dir, file).split(path.sep).join('/')
  for (const key of [rel, rel.replace(/\.js$/, '')]) {
    if (key in field) return field[key] === false ? EMPTY : path.resolve(pkg.dir, field[key])
  }
  return file
}

const resolve = Module._resolveFilename
Module._resolveFilename = function (request, parent, ...rest) {
  const parentFile = parent && parent.filename
  if (parentFile && parentFile.startsWith(TESTS)) return resolve.call(this, request, parent, ...rest)

  const bare = request.startsWith('node:') ? request.slice(5) : request
  requested.add(bare)
  if (BROWSER_ALIASES[bare]) return BROWSER_ALIASES[bare]

  const mapped = mappedRequest(bare, parentFile)
  if (mapped === false) return EMPTY
  const target = typeof mapped === 'string' ? mapped : request
  if (forbidden.has(target)) loadedForbidden.add(target + ' (from ' + (parentFile || '?') + ')')
  const file = resolve.call(this, target, parent, ...rest)
  return path.isAbsolute(file) ? mappedFile(file) : file
}

/** Forbidden modules requested by non-test code since this helper loaded. */
function forbiddenLoads () {
  return [...loadedForbidden]
}

/** Files of native-addon packages now in the require cache. */
function nativeFilesLoaded () {
  const natives = ['sodium-native', 'udx-native', 'rocksdb-native', 'device-file', 'fs-native-extensions', 'require-addon', 'quickbit-native', 'simdle-native']
  return Object.keys(require.cache).filter((p) => natives.some((n) => p.includes(path.sep + path.join('node_modules', n) + path.sep)))
}

module.exports = { forbiddenLoads, nativeFilesLoaded, requested }
