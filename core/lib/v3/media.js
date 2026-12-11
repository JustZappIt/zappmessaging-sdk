'use strict'

/**
 * v3 media: the descriptor format, the mediaId, and the image checks.
 *
 * A photo travels in a Hypercore of its own (a media core), never in the
 * text writer core: v3 text cores are sized for text (core-sync.js's member
 * budget, hold.js's per-core budget and its proof of work), and one photo
 * would cost what thousands of messages do. The media core:
 *
 * - holds the image's bytes in BLOCK_SIZE blocks, nothing else, and is never
 *   appended to again;
 * - is encrypted with a random key of its own, which travels only inside the
 *   descriptor, so only someone who can read the conversation can read it;
 * - is quorum-1 with a single ed25519 signer, like a writer core, so the
 *   blind peer's `hold` accepts it with its own small budget (one 1 MiB
 *   stamp unit: MAX_BYTES keeps it inside one).
 *
 * The descriptor is an ordinary message body's `media` field, in the
 * sender's text core:
 *
 *   media = {
 *     v: 1,
 *     id:     hex(BLAKE2b-256(bytes))          the mediaId
 *     mime:   'image/jpeg' | 'image/png' | 'image/webp'
 *     size:   bytes, 1..MAX_BYTES
 *     width, height                            as in the image's own header
 *     key:    hex(32 bytes)                    the media core's encryption key
 *     core:   binding                          records.js signCoreBinding over mediaContext()
 *     thumb?: base64                           a small preview, at most THUMB_MAX_BYTES
 *     held?:  true                             the sender put it with the blind peer first
 *   }
 *
 * The binding is signed over a context of its own (mediaContext: the
 * conversation id and the mediaId under a media label), so a media core's
 * binding can never pass as a writer core's (records.js signs those over the
 * conversation's ctx), and it says the media core is the sender's.
 *
 * The receiver checks the descriptor before downloading anything, the
 * core's length and byte size from its signed tree before any block, and the
 * bytes against `id`, `size`, `mime`, `width` and `height` before anything is
 * handed to the app (media-in.js). Only JPEG, PNG and WebP pass, still
 * images only, at most MAX_SIDE pixels a side and MAX_PIXELS in all, so the
 * app can decode what it gets without a decompression bomb.
 */

const b4a = require('b4a')
const sodium = require('sodium-universal')
const { hash, toKey } = require('./kdf')
const { signCoreBinding, verifyCoreBinding, normalizeBinding } = require('./records')

const VERSION = 1
const BLOCK_SIZE = 64 * 1024
// One 1 MiB hold unit (hold.js BUDGET_UNIT), with room for Hypercore's
// 8 bytes of padding per block if the blind peer counts them.
const MAX_BYTES = 1020 * 1024
const MAX_BLOCKS = Math.ceil(MAX_BYTES / BLOCK_SIZE)
const MAX_SIDE = 8192
const MAX_PIXELS = 24 * 1000 * 1000
const THUMB_MAX_BYTES = 3 * 1024
const THUMB_MAX_SIDE = 64
const MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp'])
const CONTEXT_LABEL = 'zapp-media:v1'
const HEX32 = /^[0-9a-f]{64}$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

function mediaError (code, message) {
  const err = new Error(message || code)
  err.code = code
  return err
}

/** The mediaId: BLAKE2b-256 of the bytes, lowercase hex. */
function mediaIdOf (bytes) {
  const out = b4a.alloc(32)
  sodium.crypto_generichash(out, bytes)
  return b4a.toString(out, 'hex')
}

function blockCount (size) {
  return Math.ceil(size / BLOCK_SIZE)
}

/** The bytes cut into BLOCK_SIZE blocks. */
function toBlocks (bytes) {
  const blocks = []
  for (let i = 0; i < bytes.byteLength; i += BLOCK_SIZE) blocks.push(bytes.subarray(i, Math.min(i + BLOCK_SIZE, bytes.byteLength)))
  return blocks
}

/** The context a media binding signs over: the conversation and the mediaId. */
function mediaContext (conversationId, mediaId) {
  return hash([CONTEXT_LABEL, b4a.from(String(conversationId)), toKey(mediaId, 'media id')])
}

function signMediaBinding (identity, conversationId, mediaId, coreKeyPair) {
  return signCoreBinding(identity, mediaContext(conversationId, mediaId), coreKeyPair)
}

function verifyMediaBinding (binding, writer, conversationId, mediaId) {
  try {
    return verifyCoreBinding(binding, writer, mediaContext(conversationId, mediaId))
  } catch (_) {
    return false
  }
}

// ── Image headers ────────────────────────────────────────────────────────────

const u16be = (b, o) => (b[o] << 8) | b[o + 1]
const u16le = (b, o) => b[o] | (b[o + 1] << 8)
const u24le = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)
const u32be = (b, o) => ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3])
const ascii = (b, o, n) => o + n <= b.byteLength ? String.fromCharCode(...b.subarray(o, o + n)) : ''

function jpegInfo (b) {
  if (b.byteLength < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null
  const len = b.byteLength
  let o = 2
  while (o < len) {
    if (b[o] !== 0xff) return null
    while (o < len && b[o] === 0xff) o++ // a marker, after any fill bytes
    if (o >= len) return null
    const marker = b[o++]
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue // no length
    if (marker === 0xd8 || marker === 0xd9 || marker === 0xda) return null // a second start, the end, or scan data before any frame
    if (o + 2 > len) return null
    const length = u16be(b, o)
    if (length < 2) return null
    // SOF0..SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (o + 7 > len) return null
      return { mime: 'image/jpeg', height: u16be(b, o + 3), width: u16be(b, o + 5) }
    }
    o += length
  }
  return null
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function pngInfo (b) {
  if (b.byteLength < 33 || PNG_SIGNATURE.some((v, i) => b[i] !== v) || ascii(b, 12, 4) !== 'IHDR') return null
  const info = { mime: 'image/png', width: u32be(b, 16), height: u32be(b, 20) }
  // An animated PNG declares acTL before its first IDAT: refused, still images only.
  for (let o = 8; o + 8 <= b.byteLength;) {
    const type = ascii(b, o + 4, 4)
    if (type === 'acTL') return { ...info, animated: true }
    if (type === 'IDAT' || type === 'IEND') break
    o += 12 + u32be(b, o)
  }
  return info
}

function webpInfo (b) {
  if (b.byteLength < 30 || ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 4) !== 'WEBP') return null
  const chunk = ascii(b, 12, 4)
  if (chunk === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return { mime: 'image/webp', width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff }
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null
    const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)
    return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8X') {
    const animated = (b[20] & 0x02) !== 0
    return { mime: 'image/webp', width: u24le(b, 24) + 1, height: u24le(b, 27) + 1, animated }
  }
  return null
}

/**
 * What an image's own header says: { mime, width, height, animated? }, or
 * null when it is none of JPEG, PNG or WebP. Reads only the header; it
 * decodes nothing.
 */
function imageInfo (bytes) {
  if (!b4a.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return null
  return jpegInfo(bytes) || pngInfo(bytes) || webpInfo(bytes)
}

function dimensionsOk (width, height, maxSide = MAX_SIDE) {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && width >= 1 && height >= 1 &&
    width <= maxSide && height <= maxSide && width * height <= MAX_PIXELS
}

/**
 * Check `bytes` is a still image of `mime` and `width` × `height` within the
 * limits. Returns the header info, or throws MEDIA_INVALID.
 */
function checkImage (bytes, { mime, width, height, maxSide = MAX_SIDE }) {
  const info = imageInfo(bytes)
  if (!info) throw mediaError('MEDIA_INVALID', 'media: not a JPEG, PNG or WebP image')
  if (info.animated) throw mediaError('MEDIA_INVALID', 'media: animated images are not supported')
  if (info.mime !== mime) throw mediaError('MEDIA_INVALID', 'media: the bytes are ' + info.mime + ', not ' + mime)
  if (info.width !== width || info.height !== height) throw mediaError('MEDIA_INVALID', 'media: the dimensions do not match the image')
  if (!dimensionsOk(width, height, maxSide)) throw mediaError('MEDIA_INVALID', 'media: image too large')
  return info
}

/** A thumbnail's bytes from base64, checked: a small still image. Throws MEDIA_INVALID. */
function thumbBytes (thumb) {
  if (typeof thumb !== 'string' || thumb.length > Math.ceil(THUMB_MAX_BYTES / 3) * 4 || !BASE64.test(thumb)) {
    throw mediaError('MEDIA_INVALID', 'media: bad thumbnail')
  }
  const bytes = b4a.from(thumb, 'base64')
  if (bytes.byteLength === 0 || bytes.byteLength > THUMB_MAX_BYTES) throw mediaError('MEDIA_INVALID', 'media: bad thumbnail')
  const info = imageInfo(bytes)
  if (!info || info.animated || !dimensionsOk(info.width, info.height, THUMB_MAX_SIDE)) {
    throw mediaError('MEDIA_INVALID', 'media: bad thumbnail')
  }
  return bytes
}

// ── Descriptors ──────────────────────────────────────────────────────────────

/**
 * Validate a descriptor's shape and limits (not its binding: that needs the
 * writer, see verifyDescriptor). Returns a normalized copy, or throws
 * MEDIA_INVALID. Unknown fields are dropped.
 */
function validateDescriptor (media) {
  const bad = (what) => mediaError('MEDIA_INVALID', 'media: bad descriptor (' + what + ')')
  if (!media || typeof media !== 'object' || Array.isArray(media)) throw bad('not an object')
  if (media.v !== VERSION) throw bad('version')
  if (typeof media.id !== 'string' || !HEX32.test(media.id)) throw bad('id')
  if (!MIMES.includes(media.mime)) throw bad('mime')
  if (!Number.isSafeInteger(media.size) || media.size < 1 || media.size > MAX_BYTES) throw bad('size')
  if (!dimensionsOk(media.width, media.height)) throw bad('dimensions')
  if (typeof media.key !== 'string' || !HEX32.test(media.key)) throw bad('key')
  const core = normalizeBinding(media.core)
  if (!core) throw bad('core')
  const out = { v: VERSION, id: media.id, mime: media.mime, size: media.size, width: media.width, height: media.height, key: media.key, core }
  if (media.thumb !== undefined) {
    thumbBytes(media.thumb)
    out.thumb = media.thumb
  }
  if (media.held === true) out.held = true
  return out
}

/** validateDescriptor, plus: the media core is `writer`'s, in this conversation, for this mediaId. */
function verifyDescriptor (media, writer, conversationId) {
  const d = validateDescriptor(media)
  if (!verifyMediaBinding(d.core, writer, conversationId, d.id)) {
    throw mediaError('MEDIA_INVALID', 'media: the descriptor\'s core is not the sender\'s')
  }
  return d
}

/** The descriptor of a body, or null when the body carries none. Never throws. */
function descriptorOf (body) {
  return body && typeof body === 'object' && body.media && typeof body.media === 'object' ? body.media : null
}

module.exports = {
  VERSION,
  BLOCK_SIZE,
  MAX_BYTES,
  MAX_BLOCKS,
  MAX_SIDE,
  MAX_PIXELS,
  THUMB_MAX_BYTES,
  THUMB_MAX_SIDE,
  MIMES,
  mediaError,
  mediaIdOf,
  blockCount,
  toBlocks,
  mediaContext,
  signMediaBinding,
  verifyMediaBinding,
  imageInfo,
  checkImage,
  thumbBytes,
  validateDescriptor,
  verifyDescriptor,
  descriptorOf
}
