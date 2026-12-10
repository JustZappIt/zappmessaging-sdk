'use strict'

/**
 * M10b: the read-only side of the v2 wire. The phones' own FramedSocket
 * writes the frames; the reader answers a ping with a pong and nothing
 * else, and drops a peer that speaks unframed or oversized.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { FramedSocket } = require('../lib/socket-framing')
const { V2Reader, classify, MAX_FRAME, PONG } = require('../lib/v2-import/receiver')
const { nymOnlyCall } = require('../lib/v2-import/nym-only')
const { FakeConn, hex } = require('./helpers/import-fakes')

/** A phone's FramedSocket writing into the reader's connection. */
function wire () {
  const conn = new FakeConn()
  const got = []
  const reader = new V2Reader(conn, (v) => got.push(v))
  const phoneSide = { write: (buf) => { conn.emit('data', b4a.from(buf)); return true }, on () {}, once () {}, removeListener () {}, destroyed: false }
  const framed = new FramedSocket(phoneSide)
  return { conn, got, reader, framed }
}

test('the phones\' frames, read: JSON in; a ping gets a pong and nothing else is ever written', () => {
  const { conn, got, framed } = wire()
  framed.writeJSON({ id: 'a1', content: 'hi', senderId: 'x' })
  framed.writeJSON({ type: '__core_keys', cores: {} })
  framed.writeChunk(b4a.alloc(32), 0, 1, b4a.from('media'))
  framed.writeRequest(b4a.alloc(32))
  framed.writePong()
  framed.writePing()
  assert.deepEqual(got.map(v => v.id || v.type), ['a1', '__core_keys'])
  assert.equal(conn.writes.length, 1)
  assert.deepEqual([...conn.writes[0]], PONG)
  assert.equal(conn.destroyed, false)
})

test('unframed legacy JSON and an oversized frame drop the peer', () => {
  const a = wire()
  a.conn.emit('data', b4a.from('{"content":"legacy"}\n'))
  assert.equal(a.conn.destroyed, true)
  assert.deepEqual(a.got, [])

  const b = wire()
  const head = b4a.alloc(4)
  head.writeUInt32BE(MAX_FRAME + 1)
  b.conn.emit('data', head)
  assert.equal(b.conn.destroyed, true)
  assert.equal(b.conn.writes.length, 0)
})

test('classify: authors pinned to the peer, groups only when known and a member, core keys bounded', () => {
  const peer = hex(crypto.randomBytes(32))
  const topic = hex(crypto.randomBytes(32))
  const groups = { [topic]: { topic, members: [peer] } }
  const groupOf = (t) => groups[t] || null
  const m = { id: 'm1', content: 'hi', contentType: 'text/plain', timestamp: 1, senderId: hex(crypto.randomBytes(32)) }

  const dm = classify(m, peer, groupOf)
  assert.equal(dm.kind, 'message')
  assert.equal(dm.record.senderId, peer)
  assert.deepEqual(dm.target, { type: 'direct', contact: peer })

  assert.equal(classify({ ...m, groupTopicHex: topic }, peer, groupOf).target.type, 'group')
  assert.equal(classify({ ...m, groupTopicHex: hex(crypto.randomBytes(32)) }, peer, groupOf).reason, 'unknown-group')
  assert.equal(classify({ ...m, groupTopicHex: topic }, hex(crypto.randomBytes(32)), groupOf).reason, 'not-member')
  for (const type of ['__receipt', '__presence', 'group_leave', 'direct_invite', 'group_member_added']) {
    assert.equal(classify({ type }, peer, groupOf).kind, 'ignore', type)
  }
  assert.equal(classify({ type: 'group_invite' }, peer, groupOf).kind, 'invite')

  const cores = {}
  for (let i = 0; i < 100; i++) cores['c' + i] = hex(crypto.randomBytes(32))
  cores.bad = 'not a key'
  const keys = classify({ type: '__core_keys', cores }, peer, groupOf)
  assert.equal(keys.cores.length, 64)
  assert.equal(classify({ type: '__core_keys', cores: [] }, peer, groupOf).kind, 'ignore')
})

test('nymOnlyCall: every call is v2-import; one answer off Nym fails it and all after it', async () => {
  const seen = []
  let route = 'nym'
  const request = async ({ cls, path }) => {
    seen.push({ cls, path })
    return { status: 200, headers: [], body: new Uint8Array(b4a.from('{"ok":true}')), route }
  }
  const misroutes = []
  const call = nymOnlyCall(request, { onMisroute: (e) => misroutes.push(e) })
  assert.deepEqual(await call('/list', {}), { ok: true })
  route = 'direct'
  await assert.rejects(call('/ack', {}), e => e.code === 'MISROUTED')
  route = 'nym'
  await assert.rejects(call('/list', {}), e => e.code === 'MISROUTED')
  assert.equal(seen.length, 2, 'nothing sent after the misroute')
  assert.ok(seen.every(s => s.cls === 'v2-import'))
  assert.equal(misroutes.length, 1)
})
