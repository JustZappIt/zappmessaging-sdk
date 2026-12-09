'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const b4a = require('b4a')
const c = require('compact-encoding')
const mb = require('../lib/v3/mailbox')
const wire = require('../lib/v3/wire')
const { PushCaps } = require('../lib/v3/push-caps')
const { MemoryKV } = require('../lib/v3/memory-kv')
const { createAuthRequest: createV1AuthRequest } = require('../lib/invite-mailbox')
const { FakeMailboxServer } = require('./helpers/v3-mailbox-server')
const records = require('../lib/v3/records')
const { validateInvite, MAX_GROUP_MEMBERS } = require('../lib/v3/invites')

const kp = (n) => crypto.keyPair(b4a.alloc(32, n))
const hex = (k) => b4a.toString(k.publicKey, 'hex')
const alice = kp(1)
const bob = kp(2)
const eve = kp(3)

test('a sealed envelope opens only for its recipient and names its sender', () => {
  const box = mb.sealEnvelope(alice, hex(bob), { v: 3, t: 'dm-invite', ts: 1 })
  // Nothing in the box identifies the sender to the server.
  assert.equal(b4a.indexOf(box, alice.publicKey), -1)
  const opened = mb.openEnvelope(bob, box)
  assert.equal(opened.sender, hex(alice))
  assert.deepEqual(opened.payload, { v: 3, t: 'dm-invite', ts: 1 })
  assert.throws(() => mb.openEnvelope(eve, box), /not sealed/)
})

test('an invite to a full group, with the longest names, fits in one envelope', () => {
  const ctx = b4a.alloc(32, 1)
  const worst = '\u0001'.repeat(64) // JSON escapes each to six bytes
  const members = []
  for (let i = 0; i < MAX_GROUP_MEMBERS; i++) {
    const id = crypto.keyPair()
    members.push({ identity: hex(id), name: worst, core: records.signCoreBinding(id, ctx, crypto.keyPair()) })
  }
  const invite = { v: 3, t: 'group-invite', ts: 1, groupId: 'ab'.repeat(32), name: worst, owner: members[0].identity, members }
  const box = mb.sealEnvelope(alice, hex(bob), invite)
  assert.ok(box.byteLength <= mb.MAX_BOX_BYTES)
  assert.equal(validateInvite(mb.openEnvelope(bob, box).payload).members.length, MAX_GROUP_MEMBERS)
})

test('a signed payload cannot be re-sent to someone else in the sender\'s name', () => {
  // Bob opens Alice's box and re-seals the inner bytes to Eve.
  const box = mb.sealEnvelope(alice, hex(bob), { v: 3, t: 'dm-invite', ts: 1 })
  const pk = b4a.alloc(32)
  const sk = b4a.alloc(32)
  sodium.crypto_sign_ed25519_pk_to_curve25519(pk, bob.publicKey)
  sodium.crypto_sign_ed25519_sk_to_curve25519(sk, bob.secretKey)
  const inner = b4a.alloc(box.byteLength - sodium.crypto_box_SEALBYTES)
  assert.ok(sodium.crypto_box_seal_open(inner, box, pk, sk))
  const evePk = b4a.alloc(32)
  sodium.crypto_sign_ed25519_pk_to_curve25519(evePk, eve.publicKey)
  const resealed = b4a.alloc(inner.byteLength + sodium.crypto_box_SEALBYTES)
  sodium.crypto_box_seal(resealed, inner, evePk)
  assert.throws(() => mb.openEnvelope(eve, resealed), /bad sender signature/)
})

test('read requests are signed under their own prefix', () => {
  const req = mb.createAuthRequest(bob, 'list', [], 1000)
  assert.ok(mb.verifyAuthRequest(req))
  assert.ok(!mb.verifyAuthRequest({ ...req, action: 'ack' }))
  assert.ok(!mb.verifyAuthRequest({ ...req, ids: ['1'] }))
  // A v1 mailbox signature is not a v3 one.
  const v1 = createV1AuthRequest('list', bob, [])
  assert.ok(!mb.verifyAuthRequest({ ...v1, v: 3, ts: v1.timestamp, sig: v1.signature }))
})

test('the client deposits only a hashed recipient and a box, and drains with delete-after-delivery', async () => {
  const server = new FakeMailboxServer()
  const sender = new mb.SealedMailbox({ identity: alice, ...server.transport() })
  const recipient = new mb.SealedMailbox({ identity: bob, ...server.transport() })
  await sender.deposit(hex(bob), { v: 3, t: 'dm-invite', ts: 1 })
  assert.deepEqual(Object.keys(server.deposits[0]).sort(), ['box', 'to', 'v'])
  assert.notEqual(server.deposits[0].to, hex(bob))

  // Junk addressed to Bob is acknowledged away; a failing delivery is kept.
  const tag = server.deposits[0].to
  server.entries.get(tag).push({ id: 'junk', box: b4a.toString(b4a.alloc(200, 1), 'base64') })
  let calls = 0
  const first = await recipient.drain(async () => { calls++; return false })
  assert.equal(calls, 1)
  assert.equal(first.length, 0)
  assert.deepEqual(server.entries.get(tag).map(e => e.id), ['1'])

  const second = await recipient.drain(async () => true)
  assert.equal(second.length, 1)
  assert.equal(second[0].sender, hex(alice))
  assert.equal(server.entries.get(tag).length, 0)
})

test('the proof-of-work stamp seam is attached to deposits', async () => {
  const server = new FakeMailboxServer()
  const sender = new mb.SealedMailbox({ identity: alice, ...server.transport(), stamp: async (box) => ({ bits: 1, len: box.byteLength }) })
  await sender.deposit(hex(bob), { v: 3, t: 'dm-invite', ts: 1 })
  assert.equal(server.deposits[0].pow.bits, 1)
})

test('every channel message round-trips and its bounds hold', () => {
  const claim = { identity: alice.publicKey, ts: 1765281600000, rosterHash: b4a.alloc(32, 7), lengths: [0, 1, 4294967295], neighbours: b4a.from([0xa0]), sig: b4a.alloc(64, 9), hops: 2 }
  const binding = { key: 'ab'.repeat(32), sig: 'cd'.repeat(64), signer: 'ef'.repeat(32), proof: '01'.repeat(64) }
  const samples = {
    claims: [claim],
    cores: { current: binding, previous: [binding] },
    picks: true,
    historyKeys: [b4a.alloc(32, 1), b4a.alloc(32, 2)],
    pushCap: { token: b4a.alloc(16, 3), expiresAt: 99 },
    pushRevoke: { token: b4a.alloc(16, 3) },
    app: { type: 'ack', payload: b4a.from('x') }
  }
  for (const [name, value] of Object.entries(samples)) {
    assert.deepEqual(wire.decode(name, wire.encode(name, value)), value, name)
  }
  assert.throws(() => wire.encode('historyKeys', new Array(201).fill(b4a.alloc(32))), /too long/)
  assert.throws(() => wire.encode('app', { type: 'x'.repeat(33), payload: b4a.alloc(0) }), /too long/)
  assert.throws(() => wire.encode('pushCap', { token: b4a.alloc(65), expiresAt: 1 }), /too large/)

  // A decoder refuses an oversized list before allocating it.
  const state = c.state()
  c.uint.preencode(state, 10_000)
  state.buffer = b4a.alloc(state.end)
  c.uint.encode(state, 10_000)
  assert.throws(() => wire.decode('claims', state.buffer), /too long/)
})

test('push capabilities: issued once per member, revoked when the member goes', async () => {
  let n = 0
  const revoked = []
  const caps = new PushCaps({
    kv: new MemoryKV(),
    now: () => 1000,
    issue: async () => ({ token: b4a.alloc(16, ++n), expiresAt: 5000 }),
    revoke: async (token) => revoked.push(b4a.toString(token, 'hex'))
  })
  const first = await caps.capFor('g', hex(bob))
  const again = await caps.capFor('g', hex(bob))
  assert.ok(b4a.equals(first.token, again.token))
  assert.equal(n, 1)

  assert.equal(await caps.receive('g', hex(bob), { token: b4a.alloc(16, 9), expiresAt: 4000 }), true)
  assert.equal(await caps.receive('g', hex(eve), { token: b4a.alloc(16, 8), expiresAt: 10 }), false) // expired
  assert.deepEqual(Object.keys(await caps.tokens('g')), [hex(bob)])
  assert.equal(await caps.receiveRevoke('g', hex(bob), { token: b4a.alloc(16, 1) }), false) // not theirs
  assert.equal(await caps.memberRemoved('g', hex(bob)), true)
  assert.deepEqual(revoked, [b4a.toString(first.token, 'hex')])
  assert.deepEqual(Object.keys(await caps.tokens('g')), [])

  const off = new PushCaps({ kv: new MemoryKV() })
  assert.equal(await off.capFor('g', hex(bob)), null)
})
