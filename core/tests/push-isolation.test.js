'use strict'

/**
 * P1 stays out of the phones: no v2 module loads the push client or the push
 * server, the push server loads nothing outside its directory but Node's own
 * modules, and the committed phone bundles carry none of P1's markers.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..', '..')

test('no v2 module requires the push client or the push server', () => {
  const core = path.join(root, 'core')
  const files = [path.join(core, 'index.js')]
  for (const name of fs.readdirSync(path.join(core, 'lib'))) if (name.endsWith('.js')) files.push(path.join(core, 'lib', name))
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(src, /require\([^)]*(push-client|push-token|ping-scheduler|server\/push)[^)]*\)/, path.relative(root, file))
  }
})

test('the push server needs only Node built-ins and its own files', () => {
  const dir = path.join(root, 'server', 'push')
  const files = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name))
      else if (e.name.endsWith('.js')) files.push(path.join(d, e.name))
    }
  }
  walk(dir)
  const builtins = new Set(require('module').builtinModules)
  for (const file of files) {
    for (const [, spec] of fs.readFileSync(file, 'utf8').matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec)
        assert.ok(target.startsWith(dir), path.relative(root, file) + ' reaches outside server/push: ' + spec)
      } else {
        assert.ok(builtins.has(spec.replace(/^node:/, '')), path.relative(root, file) + ' requires a package: ' + spec)
      }
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.dependencies, undefined, 'no dependencies')
})

test('the phone worklet bundles carry no push-sender or push-client code', () => {
  const bundles = [
    path.join(root, 'android', 'src', 'main', 'assets', 'worklet.bundle'),
    path.join(root, 'ios', 'Resources', 'worklet.bundle')
  ].filter(f => fs.existsSync(f))
  assert.ok(bundles.length > 0)
  for (const file of bundles) {
    const src = fs.readFileSync(file, 'latin1')
    for (const marker of ['zapp-push-token:v1', '/v1/push/', 'server/push', 'push-client', 'ping-scheduler', 'vapid t=']) {
      assert.ok(!src.includes(marker), path.relative(root, file) + ' contains ' + marker)
    }
  }
})
