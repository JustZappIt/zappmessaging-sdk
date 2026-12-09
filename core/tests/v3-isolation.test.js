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
