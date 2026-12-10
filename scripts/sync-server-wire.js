'use strict'

/**
 * Copies the v3 wire code the blind-peer server shares with the client
 * (core/lib/v3) into server/blind-api/wire/, so the server directory deploys
 * on its own: the live host vendors server/ without core/ (server/README.md).
 *
 *   node scripts/sync-server-wire.js          copy
 *   node scripts/sync-server-wire.js --check  exit 1 if a copy has drifted
 *
 * core/tests/blind-api-units.test.js runs the check on every `npm test`.
 */

const fs = require('fs')
const path = require('path')

const FILES = ['kdf.js', 'ack-tokens.js', 'hold.js', 'pow.js', 'mailbox.js', 'history.js']
const FROM = path.join(__dirname, '..', 'core', 'lib', 'v3')
const TO = path.join(__dirname, '..', 'server', 'blind-api', 'wire')

function drifted () {
  return FILES.filter(name => {
    const target = path.join(TO, name)
    return !fs.existsSync(target) || !fs.readFileSync(target).equals(fs.readFileSync(path.join(FROM, name)))
  })
}

function sync () {
  fs.mkdirSync(TO, { recursive: true })
  for (const name of FILES) fs.copyFileSync(path.join(FROM, name), path.join(TO, name))
}

if (require.main === module) {
  if (process.argv.includes('--check')) {
    const stale = drifted()
    if (stale.length) {
      process.stderr.write('server wire copies drifted: ' + stale.join(', ') + '; run node scripts/sync-server-wire.js\n')
      process.exitCode = 1
    }
  } else {
    sync()
  }
}

module.exports = { FILES, FROM, TO, drifted, sync }
