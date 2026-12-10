'use strict'

/**
 * Push tokens: the client (libsodium crypto_auth) and the server (node:crypto
 * HMAC-SHA512 cut to 256 bits) mint the same bytes, pinned to one vector; a
 * changed byte, a wrong key or a wrong length never verifies.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const server = require('../../server/push/token')
const client = require('../lib/v3/push-token')

const VECTOR = {
  id: Buffer.alloc(16, 0x11),
  tokenKey: Buffer.alloc(32, 0x22),
  tokenId: Buffer.alloc(8, 0x33),
  expiresAt: 1800000000000,
  token: '011111111111111111111111111111111133333333333333336b49d200b0ae958256b68e73911a6133239241be'
}

test('client and server mint the pinned vector', () => {
  assert.equal(server.mint(VECTOR).toString('hex'), VECTOR.token)
  assert.equal(Buffer.from(client.mint(VECTOR)).toString('hex'), VECTOR.token)
  assert.equal(client.TOKEN_BYTES, server.TOKEN_BYTES)
  assert.equal(client.TOKEN_BYTES, 45)
})

test('random tokens agree between client and server, and verify only under their key', () => {
  for (let i = 0; i < 200; i++) {
    const o = { id: crypto.randomBytes(16), tokenKey: crypto.randomBytes(32), tokenId: crypto.randomBytes(8), expiresAt: (1 + crypto.randomInt(2 ** 31)) * 1000 }
    const a = server.mint(o)
    assert.deepEqual(Buffer.from(client.mint(o)), a)
    const p = server.parse(a)
    assert.ok(server.verify(p, o.tokenKey))
    assert.ok(!server.verify(p, crypto.randomBytes(32)))
    assert.equal(p.expiresAt, o.expiresAt)
    assert.deepEqual(client.parse(a).id, o.id)
  }
})

test('every flipped bit breaks the tag; wrong shapes do not parse', () => {
  const token = Buffer.from(VECTOR.token, 'hex')
  for (let i = 1; i < token.length * 8; i++) {
    const t = Buffer.from(token)
    t[i >> 3] ^= 1 << (i & 7)
    const p = server.parse(t)
    assert.ok(!p || !server.verify(p, VECTOR.tokenKey), 'bit ' + i)
  }
  assert.equal(server.parse(token.subarray(1)), null)
  assert.equal(server.parse(Buffer.concat([token, Buffer.alloc(1)])), null)
  assert.equal(server.parse(Buffer.concat([Buffer.from([2]), token.subarray(1)])), null)
  assert.equal(server.parse('not a buffer'), null)
  assert.equal(client.parse(token.subarray(2)), null)
  assert.ok(!server.verify(server.parse(token), Buffer.alloc(31)))
})

test('client mint refuses bad inputs', () => {
  assert.throws(() => client.mint({ ...VECTOR, id: Buffer.alloc(15) }), /subscription id/)
  assert.throws(() => client.mint({ ...VECTOR, tokenKey: Buffer.alloc(16) }), /token key/)
  assert.throws(() => client.mint({ ...VECTOR, tokenId: Buffer.alloc(4) }), /token id/)
  assert.throws(() => client.mint({ ...VECTOR, expiresAt: 2 ** 33 * 1000 }), /expiry/)
})
