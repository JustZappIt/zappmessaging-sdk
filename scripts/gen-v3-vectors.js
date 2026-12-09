'use strict'

/**
 * Writes test/v3-vectors.json: fixed inputs and the outputs of every v3
 * derivation and wire format. core/tests/v3-vectors.test.js recomputes them,
 * so a change to any byte of the protocol fails loudly. Another
 * implementation (the web worker in M5, or a port) checks itself against the
 * same file.
 *
 *   node scripts/gen-v3-vectors.js
 */

const fs = require('fs')
const path = require('path')
const { buildVectors } = require('../test/v3-vectors-build')

const out = path.join(__dirname, '..', 'test', 'v3-vectors.json')
const existing = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null
fs.writeFileSync(out, JSON.stringify(buildVectors({ fresh: true, existing }), null, 2) + '\n')
console.log('wrote ' + out)
