#!/usr/bin/env node
'use strict'

/**
 * Make a VAPID key pair for the push sender (RFC 8292): a P-256 private key in
 * a PKCS#8 PEM file, mode 0600, never overwritten. Prints only the public key
 * (base64url), which is not secret; the web app fetches it from /v1/push/vapid.
 *
 *   node server/push/scripts/generate-vapid-key.js /etc/zapp-push/vapid-<date>.pem
 *
 * Rotation (README.md): generate a new file, point PUSH_VAPID_KEY_FILE at it and
 * PUSH_VAPID_PREVIOUS_KEY_FILE at the old one, restart. Once the old key's
 * subscriptions have moved (or after 30 days), unset the previous key and
 * delete its file.
 */

const fs = require('fs')
const path = require('path')
const { VapidKey } = require('../vapid')

function generate (file) {
  if (!file) throw new Error('usage: generate-vapid-key.js <output.pem>')
  const key = VapidKey.generate()
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 })
  // 'wx': fail rather than overwrite an existing key.
  fs.writeFileSync(file, key.toPem(), { mode: 0o600, flag: 'wx' })
  return key
}

if (require.main === module) {
  try {
    const key = generate(process.argv[2])
    console.log('wrote private key (0600): ' + process.argv[2])
    console.log('public key: ' + key.publicKeyText)
    console.log('key id: ' + key.id)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}

module.exports = { generate }
