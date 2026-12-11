'use strict'

/**
 * Image bytes for the media tests. Only their headers are real: media.js
 * reads headers and decodes nothing, and the rest is random, so every call
 * gives a new mediaId.
 */

const b4a = require('b4a')
const crypto = require('hypercore-crypto')

function u16be (n) { return [(n >> 8) & 0xff, n & 0xff] }
function u32be (n) { return [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff] }
function u16le (n) { return [n & 0xff, (n >> 8) & 0xff] }
function u24le (n) { return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff] }

function pad (head, size, tail = []) {
  if (size < head.length + tail.length) throw new Error('fixture too small')
  const out = b4a.alloc(size)
  out.set(head, 0)
  out.set(crypto.randomBytes(size - head.length - tail.length), head.length)
  out.set(tail, size - tail.length)
  return out
}

/** A baseline JPEG header (SOI, APP0, SOF0) of width × height, then random bytes, then EOI. */
function jpeg (width = 640, height = 480, size = 4096) {
  const app0 = [0xff, 0xe0, ...u16be(16), 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]
  const sof0 = [0xff, 0xc0, ...u16be(17), 8, ...u16be(height), ...u16be(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]
  return pad([0xff, 0xd8, ...app0, ...sof0], size, [0xff, 0xd9])
}

/** A PNG signature and IHDR of width × height (with an acTL chunk if animated), then random bytes. */
function png (width = 64, height = 64, size = 2048, { animated = false } = {}) {
  const ihdr = [...u32be(13), 0x49, 0x48, 0x44, 0x52, ...u32be(width), ...u32be(height), 8, 6, 0, 0, 0, 0, 0, 0, 0]
  const actl = animated ? [...u32be(8), 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0] : []
  const idat = [...u32be(size), 0x49, 0x44, 0x41, 0x54]
  return pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...ihdr, ...actl, ...idat], size)
}

function riff (chunk, body, size) {
  return pad([0x52, 0x49, 0x46, 0x46, ...u32be(0), 0x57, 0x45, 0x42, 0x50, ...[...chunk].map(ch => ch.charCodeAt(0)), ...u32be(0), ...body], size)
}

/** WebP, lossy (VP8), lossless (VP8L) or extended (VP8X, optionally animated). */
function webp (width = 320, height = 200, size = 4096, { kind = 'VP8 ', animated = false } = {}) {
  if (kind === 'VP8 ') return riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(width), ...u16le(height)], size)
  if (kind === 'VP8L') {
    const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
    return riff('VP8L', [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff], size)
  }
  return riff('VP8X', [animated ? 0x02 : 0, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)], size)
}

/** A small thumbnail as base64. */
function thumb (width = 32, height = 24, size = 600) {
  return b4a.toString(jpeg(width, height, size), 'base64')
}

module.exports = { jpeg, png, webp, thumb }
