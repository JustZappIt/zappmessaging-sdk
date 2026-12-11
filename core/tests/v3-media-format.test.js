'use strict'

/**
 * v3 media's format (media.js): the mediaId, the image checks that run
 * before anything is decoded, and the descriptor with its signed binding.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const media = require('../lib/v3/media')
const { signCoreBinding, verifyCoreBinding } = require('../lib/v3/records')
const fx = require('./helpers/media-fixtures')

const CONV = 'dm_' + 'ab'.repeat(16)
const alice = crypto.keyPair(b4a.alloc(32, 1))
const bob = crypto.keyPair(b4a.alloc(32, 2))
const hex = (b) => b4a.toString(b, 'hex')

function descriptor (overrides = {}, { writer = alice, conv = CONV, coreKeyPair = crypto.keyPair() } = {}) {
  const bytes = fx.jpeg(800, 600, 5000)
  const id = media.mediaIdOf(bytes)
  return {
    v: 1,
    id,
    mime: 'image/jpeg',
    size: bytes.byteLength,
    width: 800,
    height: 600,
    key: hex(crypto.randomBytes(32)),
    core: media.signMediaBinding(writer, conv, id, coreKeyPair),
    ...overrides
  }
}

test('mediaId: BLAKE2b-256 of the bytes, lowercase hex', () => {
  assert.equal(media.mediaIdOf(b4a.from('abc')), 'bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319')
  assert.match(media.mediaIdOf(fx.jpeg()), /^[0-9a-f]{64}$/)
})

test('blocks: 64 KiB each; the size limit keeps a photo inside one 1 MiB hold unit', () => {
  const bytes = b4a.alloc(media.BLOCK_SIZE * 2 + 1)
  const blocks = media.toBlocks(bytes)
  assert.deepEqual(blocks.map(b => b.byteLength), [media.BLOCK_SIZE, media.BLOCK_SIZE, 1])
  assert.equal(media.blockCount(bytes.byteLength), 3)
  assert.ok(media.MAX_BYTES + media.MAX_BLOCKS * 8 <= 1024 * 1024)
})

test('image headers: JPEG, PNG and WebP (lossy, lossless, extended) give their type and size', () => {
  assert.deepEqual(media.imageInfo(fx.jpeg(1024, 768)), { mime: 'image/jpeg', width: 1024, height: 768 })
  assert.deepEqual(media.imageInfo(fx.png(300, 200)), { mime: 'image/png', width: 300, height: 200 })
  assert.deepEqual(media.imageInfo(fx.webp(320, 200)), { mime: 'image/webp', width: 320, height: 200 })
  assert.deepEqual(media.imageInfo(fx.webp(321, 201, 4096, { kind: 'VP8L' })), { mime: 'image/webp', width: 321, height: 201 })
  assert.deepEqual(media.imageInfo(fx.webp(5000, 3000, 4096, { kind: 'VP8X' })), { mime: 'image/webp', width: 5000, height: 3000, animated: false })
})

test('image checks: anything but a still JPEG, PNG or WebP of the stated size is refused', () => {
  const ok = fx.jpeg(640, 480)
  assert.ok(media.checkImage(ok, { mime: 'image/jpeg', width: 640, height: 480 }))
  const refuse = (bytes, meta, what) => assert.throws(() => media.checkImage(bytes, meta), (err) => err.code === 'MEDIA_INVALID', what)
  refuse(ok, { mime: 'image/png', width: 640, height: 480 }, 'another type than the bytes')
  refuse(ok, { mime: 'image/jpeg', width: 641, height: 480 }, 'another width than the header')
  refuse(b4a.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), { mime: 'image/png', width: 1, height: 1 }, 'SVG')
  refuse(b4a.from('<html><script>alert(1)</script></html>'), { mime: 'image/jpeg', width: 1, height: 1 }, 'HTML')
  refuse(b4a.from('GIF89a\x01\x00\x01\x00'), { mime: 'image/png', width: 1, height: 1 }, 'GIF')
  refuse(fx.png(64, 64, 2048, { animated: true }), { mime: 'image/png', width: 64, height: 64 }, 'animated PNG')
  refuse(fx.webp(64, 64, 2048, { kind: 'VP8X', animated: true }), { mime: 'image/webp', width: 64, height: 64 }, 'animated WebP')
  // Decompression bombs: a small file declaring a huge canvas.
  refuse(fx.png(8192, 8192), { mime: 'image/png', width: 8192, height: 8192 }, 'over MAX_PIXELS')
  refuse(fx.png(20000, 10), { mime: 'image/png', width: 20000, height: 10 }, 'over MAX_SIDE')
  refuse(fx.jpeg(0, 10), { mime: 'image/jpeg', width: 0, height: 10 }, 'zero width')
  // A JPEG whose header is cut before any frame.
  refuse(ok.subarray(0, 12), { mime: 'image/jpeg', width: 640, height: 480 }, 'truncated')
})

test('thumbnails: a small still image in base64, at most 3 KiB and 64 px a side', () => {
  assert.ok(media.thumbBytes(fx.thumb(48, 32, 1500)))
  const refuse = (thumb, what) => assert.throws(() => media.thumbBytes(thumb), (err) => err.code === 'MEDIA_INVALID', what)
  refuse(fx.thumb(48, 32, media.THUMB_MAX_BYTES + 1), 'too many bytes')
  refuse(fx.thumb(65, 32, 1000), 'too wide')
  refuse(b4a.toString(b4a.from('<svg/>'), 'base64'), 'not an image')
  refuse('not base64!', 'not base64')
  refuse(42, 'not a string')
})

test('descriptor: a valid one is normalized; unknown fields are dropped', () => {
  const d = descriptor({ extra: 'x', held: true, thumb: fx.thumb() })
  const out = media.validateDescriptor(d)
  assert.equal(out.extra, undefined)
  assert.equal(out.held, true)
  assert.equal(out.thumb, d.thumb)
  assert.equal(media.validateDescriptor({ ...d, held: 'yes' }).held, undefined)
})

test('descriptor: every field is checked', () => {
  const d = descriptor()
  const refuse = (over, what) => assert.throws(() => media.validateDescriptor({ ...d, ...over }), (err) => err.code === 'MEDIA_INVALID', what)
  refuse({ v: 2 }, 'version')
  refuse({ id: 'zz' }, 'id')
  refuse({ id: d.id.toUpperCase() }, 'id in upper case')
  refuse({ mime: 'image/svg+xml' }, 'SVG mime')
  refuse({ mime: 'text/html' }, 'HTML mime')
  refuse({ size: 0 }, 'empty')
  refuse({ size: media.MAX_BYTES + 1 }, 'too large')
  refuse({ size: 1.5 }, 'fractional size')
  refuse({ width: 9000 }, 'too wide')
  refuse({ width: 6000, height: 6000 }, 'too many pixels')
  refuse({ key: 'ab' }, 'key')
  refuse({ core: { key: d.core.key } }, 'binding')
  refuse({ thumb: fx.thumb(200, 200, 2000) }, 'thumbnail')
  assert.throws(() => media.validateDescriptor(null), /bad descriptor/)
  assert.throws(() => media.validateDescriptor([d]), /bad descriptor/)
})

test('descriptor binding: the media core is the writer\'s, for this conversation and this mediaId only', () => {
  const coreKeyPair = crypto.keyPair()
  const d = descriptor({}, { coreKeyPair })
  assert.ok(media.verifyDescriptor(d, hex(alice.publicKey), CONV))
  const refuse = (desc, writer, conv, what) => assert.throws(() => media.verifyDescriptor(desc, writer, conv), (err) => err.code === 'MEDIA_INVALID', what)
  refuse(d, hex(bob.publicKey), CONV, 'claimed by another member')
  refuse(d, hex(alice.publicKey), 'dm_' + 'cd'.repeat(16), 'replayed into another conversation')
  refuse({ ...d, id: media.mediaIdOf(fx.jpeg()) }, hex(alice.publicKey), CONV, 'another mediaId')
  // A media binding is never a writer-core binding, and the other way round.
  const ctx = crypto.randomBytes(32)
  const writerBinding = signCoreBinding(alice, ctx, coreKeyPair)
  refuse({ ...d, core: writerBinding }, hex(alice.publicKey), CONV, 'a writer core binding as a media binding')
  assert.ok(!verifyCoreBinding(d.core, hex(alice.publicKey), ctx))
  assert.ok(!verifyCoreBinding(d.core, hex(alice.publicKey), media.mediaContext(CONV, media.mediaIdOf(fx.jpeg()))))
})

test('descriptorOf: only an object in body.media', () => {
  assert.equal(media.descriptorOf({ text: 'hi' }), null)
  assert.equal(media.descriptorOf(null), null)
  assert.equal(media.descriptorOf({ media: 'x' }), null)
  assert.deepEqual(media.descriptorOf({ media: { v: 1 } }), { v: 1 })
})
