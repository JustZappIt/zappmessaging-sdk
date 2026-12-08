'use strict'

/**
 * The full (unredacted) snapshot, as one passphrase-encrypted file the owner
 * keeps off-repo. Node only, so it runs on the host with nothing installed:
 * gzip, then AES-256-GCM under a scrypt key.
 *
 * Layout: "ZSNAP1" | salt(16) | iv(12) | tag(16) | ciphertext
 */

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')

const MAGIC = Buffer.from('ZSNAP1')
// OWASP's scrypt floor (N=2^17, r=8, p=1): the archive holds the VAPID key and
// ntfy credentials behind a human passphrase. Needs 128 MiB for about a second.
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const MIN_PASSPHRASE = 12

function key (passphrase, salt) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new Error('passphrase must be at least ' + MIN_PASSPHRASE + ' characters')
  }
  return crypto.scryptSync(passphrase, salt, 32, SCRYPT)
}

/**
 * @param {Array<{ path: string, mode: number, data: Buffer }>} files
 * @param {string} passphrase
 * @returns {Buffer}
 */
function seal (files, passphrase) {
  const bundle = JSON.stringify({
    version: 1,
    files: files.map(f => ({ path: f.path, mode: f.mode, data: f.data.toString('base64') }))
  })
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key(passphrase, salt), iv)
  const body = Buffer.concat([cipher.update(zlib.gzipSync(bundle)), cipher.final()])
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body])
}

/**
 * @param {Buffer} sealed
 * @param {string} passphrase
 * @returns {Array<{ path: string, mode: number, data: Buffer }>}
 */
function open (sealed, passphrase) {
  if (!sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a snapshot archive')
  let at = MAGIC.length
  const salt = sealed.subarray(at, at += 16)
  const iv = sealed.subarray(at, at += 12)
  const tag = sealed.subarray(at, at += 16)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(passphrase, salt), iv)
  decipher.setAuthTag(tag)
  const bundle = JSON.parse(zlib.gunzipSync(Buffer.concat([decipher.update(sealed.subarray(at)), decipher.final()])))
  return bundle.files.map(f => ({ path: f.path, mode: f.mode, data: Buffer.from(f.data, 'base64') }))
}

/**
 * Writes an opened archive under `outDir`, refusing any path that would land
 * outside it.
 */
function extract (files, outDir) {
  const root = path.resolve(outDir)
  for (const file of files) {
    const target = path.resolve(root, '.' + path.posix.normalize('/' + file.path))
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error('refusing path outside the output directory')
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    fs.writeFileSync(target, file.data, { mode: 0o600 })
  }
}

module.exports = { seal, open, extract, MIN_PASSPHRASE }
