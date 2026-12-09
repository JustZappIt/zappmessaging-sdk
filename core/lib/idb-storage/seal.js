/**
 * Sealing for the IndexedDB storage backend: key derivation, padding and an
 * AEAD with random 192-bit nonces.
 *
 * The AEAD is ChaCha20-Poly1305 (IETF) from sodium-universal, the crypto the
 * SDK already ships. It is the one AEAD that both sodium-native (Bare, Node)
 * and sodium-javascript (the browser build) provide. Its 96-bit nonce is too
 * short to pick at random for millions of records under one key, so every
 * record gets a fresh 24-byte random nonce and its own subkey, the same shape
 * as XChaCha20-Poly1305 with keyed BLAKE2b in the place of HChaCha20:
 *
 *   n       = 24 random bytes
 *   subkey  = BLAKE2b-256(key = encKey, msg = "zapp-idb-storage/v1/record" || n[0..16])
 *   nonce   = 0x00000000 || n[16..24]
 *   sealed  = 0x01 || n || ChaCha20-Poly1305(subkey, nonce, ad, pad(plaintext))
 *
 * Overhead is 41 bytes per record before padding. Every record's AD names the
 * record it belongs to (store tag plus its IndexedDB key), so a ciphertext
 * moved to another record does not open.
 *
 * Padding is Padmé (Nikitin et al., PETS 2019) over ISO/IEC 7816-4 framing
 * (0x80 then zeros): stored lengths leak at most O(log log n) bits of the real
 * length, for at most 12% overhead, with a floor of MIN_PADDED bytes.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')

const FORMAT = 1
const MASTER_KEY_BYTES = 32
const NONCE_BYTES = 24
const SUBKEY_NONCE_BYTES = 16
const ABYTES = sodium.crypto_aead_chacha20poly1305_ietf_ABYTES
const IETF_NONCE_BYTES = sodium.crypto_aead_chacha20poly1305_ietf_NPUBBYTES
const HEADER_BYTES = 1 + NONCE_BYTES
const OVERHEAD = HEADER_BYTES + ABYTES
const ID_BYTES = 16
const MIN_PADDED = 32

const LABEL_ENC = 'zapp-idb-storage/v1/enc'
const LABEL_ID = 'zapp-idb-storage/v1/id'
const LABEL_RECORD = b4a.from('zapp-idb-storage/v1/record')

/**
 * Derive the two working keys from the caller's 32-byte key. The database
 * name is bound in, so one master key used for two databases gives unrelated
 * keys and records can't be moved between them.
 *
 * @param {Uint8Array} masterKey 32 bytes, handed in by the caller (W8)
 * @param {string} name IndexedDB database name
 * @returns {{ enc: Buffer, id: Buffer }}
 */
function deriveKeys (masterKey, name) {
  if (!masterKey || typeof masterKey.byteLength !== 'number' || masterKey.byteLength !== MASTER_KEY_BYTES) {
    throw new TypeError('IdbStorage key must be ' + MASTER_KEY_BYTES + ' bytes')
  }
  const master = b4a.from(masterKey.buffer, masterKey.byteOffset, masterKey.byteLength)
  return {
    enc: kdf(master, LABEL_ENC, name),
    id: kdf(master, LABEL_ID, name)
  }
}

function kdf (master, label, name) {
  const out = b4a.alloc(32)
  sodium.crypto_generichash(out, b4a.concat([b4a.from(label), b4a.from([0]), b4a.from(name, 'utf8')]), master)
  return out
}

/**
 * The IndexedDB key for a storage key: keyed BLAKE2b-128, so equal keys map
 * to the same record and the key itself is never stored in the clear.
 */
function keyId (idKey, rawKey) {
  const out = new Uint8Array(ID_BYTES)
  sodium.crypto_generichash(out, rawKey, idKey)
  return out
}

function padmeLength (len) {
  if (len < 2) return len
  const e = Math.floor(Math.log2(len))
  const s = Math.floor(Math.log2(e)) + 1
  const step = Math.pow(2, e - s)
  return Math.ceil(len / step) * step
}

function paddedLength (len) {
  return Math.max(MIN_PADDED, padmeLength(len + 1))
}

/**
 * @param {Buffer} encKey
 * @param {Uint8Array} ad
 * @param {Uint8Array} plaintext
 * @returns {Uint8Array} a fresh Uint8Array that owns its whole ArrayBuffer
 *   (IndexedDB clones the entire backing buffer of a view, so never hand it a
 *   slice of a pooled Buffer)
 */
function seal (encKey, ad, plaintext) {
  const padLen = paddedLength(plaintext.byteLength)
  const padded = b4a.alloc(padLen)
  padded.set(plaintext, 0)
  padded[plaintext.byteLength] = 0x80

  const out = new Uint8Array(OVERHEAD + padLen)
  out[0] = FORMAT
  const n = out.subarray(1, HEADER_BYTES)
  sodium.randombytes_buf(n)

  const subkey = recordKey(encKey, n)
  const nonce = ietfNonce(n)
  sodium.crypto_aead_chacha20poly1305_ietf_encrypt(out.subarray(HEADER_BYTES), padded, ad, null, nonce, subkey)
  sodium.sodium_memzero(subkey)
  sodium.sodium_memzero(padded)
  return out
}

/**
 * @returns {Buffer|null} the plaintext, or null if the record does not open
 *   under this key and AD (wrong key, moved or tampered record)
 */
function open (encKey, ad, sealed) {
  const buf = toBuffer(sealed)
  if (buf.byteLength < OVERHEAD + 1 || buf[0] !== FORMAT) return null
  const n = buf.subarray(1, HEADER_BYTES)
  const subkey = recordKey(encKey, n)
  const nonce = ietfNonce(n)
  const padded = b4a.alloc(buf.byteLength - OVERHEAD)
  let ok = false
  try {
    ok = sodium.crypto_aead_chacha20poly1305_ietf_decrypt(padded, null, buf.subarray(HEADER_BYTES), ad, nonce, subkey) !== false
  } catch {
    ok = false
  }
  sodium.sodium_memzero(subkey)
  if (!ok) return null

  let end = padded.byteLength - 1
  while (end >= 0 && padded[end] === 0) end--
  if (end < 0 || padded[end] !== 0x80) return null
  return padded.subarray(0, end)
}

function recordKey (encKey, n) {
  const subkey = b4a.alloc(32)
  sodium.crypto_generichash(subkey, b4a.concat([LABEL_RECORD, n.subarray(0, SUBKEY_NONCE_BYTES)]), encKey)
  return subkey
}

function ietfNonce (n) {
  const nonce = b4a.alloc(IETF_NONCE_BYTES)
  nonce.set(n.subarray(SUBKEY_NONCE_BYTES), IETF_NONCE_BYTES - (NONCE_BYTES - SUBKEY_NONCE_BYTES))
  return nonce
}

function toBuffer (u) {
  if (u instanceof ArrayBuffer) return b4a.from(u)
  return b4a.from(u.buffer, u.byteOffset, u.byteLength)
}

function randomId () {
  const id = new Uint8Array(ID_BYTES)
  sodium.randombytes_buf(id)
  return id
}

function wipe (key) {
  if (key) sodium.sodium_memzero(key)
}

module.exports = {
  deriveKeys,
  keyId,
  seal,
  open,
  randomId,
  wipe,
  toBuffer,
  paddedLength,
  ID_BYTES,
  OVERHEAD
}
