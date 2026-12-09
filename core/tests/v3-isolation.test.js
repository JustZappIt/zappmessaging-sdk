'use strict'

/**
 * v3 runs beside v2 without touching it: nothing the phone worklet loads
 * (core/index.js and everything under core/lib outside v3/) requires the v3
 * modules, so the phones' wire behaviour and bundles can't change through
 * them.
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
  }
})

test('the phone worklet bundles carry no v3 code', () => {
  const root = path.join(__dirname, '..', '..')
  const bundles = [
    path.join(root, 'android', 'src', 'main', 'assets', 'worklet.bundle'),
    path.join(root, 'ios', 'Resources', 'worklet.bundle')
  ].filter(f => fs.existsSync(f))
  assert.ok(bundles.length > 0, 'the committed Android bundle is missing')
  const markers = ['core/lib/v3', 'zapp-chat/v3', 'zapp-hello:v3', 'zapp-have:v2', 'zapp-hold:v1', 'zapp-ack:v1', 'v3/blind/hold', 'group-rekey']
  for (const file of bundles) {
    const src = fs.readFileSync(file, 'latin1')
    for (const marker of markers) assert.ok(!src.includes(marker), path.relative(root, file) + ' contains ' + marker)
  }
})
