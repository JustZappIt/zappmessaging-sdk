'use strict'

/**
 * M10b → M9: the cores phones name to the import session are read by M9's
 * HistoryRecovery against the real blind peer (in process), as phones wrote
 * them, and handed to W16's importer tagged with their origin. A DM core
 * under the DM key; a group core under the group key, that group's records
 * only; nothing the phone didn't write itself.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { phone, mirrored, tempStore } = require('./helpers/blind-api-fixtures')
const { dmKey, message } = require('./helpers/history-fixtures')
const { FakeConn, session, othersGroup, until, hex } = require('./helpers/import-fakes')
const { BlindPeerClient } = require('../lib/v3/blind-peer-client')
const { HistoryRecovery } = require('../lib/v3/history-recovery')
const { deriveGroupKey } = require('../lib/conversation-keys')
const { deriveGroupChatTopic } = require('../lib/rooms')

const FAST = { probeTimeoutMs: 2000, updateTimeoutMs: 2000, stallMs: 1500, pollMs: 20 }

/** A phone's core: JSON blocks under `key`, mirrored by the blind peer. */
async function core (bp, ph, name, key, blocks) {
  const c = ph.store.get({ name, encryptionKey: key, valueEncoding: 'json' })
  await c.ready()
  for (const b of blocks) await c.append(b)
  await ph.register(c, { referrer: ph.keyPair.publicKey })
  await mirrored(bp.blindPeer, c)
  return hex(c.key)
}

/** The session with M9's recovery on the real blind peer. */
function web (t, bp, identity) {
  const recovery = new HistoryRecovery({
    identity,
    call: () => Promise.reject(new Error('no listing in the import session')),
    client: new BlindPeerClient(bp.transport()),
    store: tempStore(t, 'zapp-m10b-web-'),
    options: FAST
  })
  t.after(() => recovery.close())
  return session(t, { identity, options: { recoverDelayMs: 5 }, recovery })
}

test('a DM core a phone names live is read under the DM key and imported as the session\'s', async t => {
  const bp = await startRealBlindPeer(t)
  const me = crypto.keyPair()
  const ana = phone(t, bp.network, bp.blindPeer)
  const aHex = hex(ana.keyPair.publicKey)
  const key = await core(bp, ana, 'dm', dmKey(ana.keyPair, hex(me.publicKey)), [
    message(ana.keyPair, 'from before the move'),
    { type: '__receipt', kind: 'read', upTo: 'x' },
    { ...message(crypto.keyPair(), 'someone else\'s'), senderId: hex(crypto.randomBytes(32)) },
    message(ana.keyPair, 'and after')
  ])
  const env = web(t, bp, me)
  await env.s.start({ contacts: [aHex] })
  const conn = new FakeConn()
  env.s._onConnection(conn, { publicKey: ana.keyPair.publicKey })
  conn.json({ type: '__core_keys', cores: { 'dm-1': key } })
  await until(() => env.imported.length && env.s._snapshot().counts.coresRead === 1, { what: 'the core', timeout: 15000 })

  const got = env.imported.flatMap(i => i.records.map(r => ({ r, i })))
  assert.deepEqual(got.map(({ r }) => [r.content, r.isFromMe, r.senderId]), [['from before the move', false, aHex], ['and after', false, aHex]])
  for (const { i } of got) {
    assert.deepEqual(i.target, { type: 'direct', contact: aHex })
    assert.deepEqual(i.meta, { origin: 'session', via: 'core', peer: aHex, core: key })
  }
  assert.equal(conn.writes.length, 0, 'nothing written to the phone')

  // Named again within the rescan window: not read again.
  conn.json({ type: '__core_keys', cores: { 'dm-1': key } })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(env.s._snapshot().counts.coresRead, 1)
})

test('a group core is read under the group key once admitted: that group\'s records only', async t => {
  const bp = await startRealBlindPeer(t)
  const me = crypto.keyPair()
  const ben = phone(t, bp.network, bp.blindPeer)
  const bHex = hex(ben.keyPair.publicKey)
  const group = othersGroup({ members: [bHex] })
  const topic = hex(deriveGroupChatTopic(group.groupId))
  const other = hex(crypto.randomBytes(32))
  const key = await core(bp, ben, 'group', deriveGroupKey(group.groupId, 0), [
    message(ben.keyPair, 'hikers, Saturday?', { groupTopicHex: topic, conversationId: topic, senderName: 'Ben' }),
    message(ben.keyPair, 'a DM record in a group core', { senderName: 'Ben' }),
    message(ben.keyPair, 'another group\'s record', { groupTopicHex: other, conversationId: other }),
    { type: 'group_leave', id: hex(crypto.randomBytes(16)), groupTopicHex: topic },
    message(ben.keyPair, 'bring water', { groupTopicHex: topic, conversationId: topic, senderName: 'Ben' })
  ])
  const env = web(t, bp, me)
  await env.s.start()
  await env.s.addLink(group.link)

  // Ben names his group core before the admission: held, not read.
  const conn = new FakeConn()
  env.s.data.contacts.push(bHex)
  env.s._onConnection(conn, { publicKey: ben.keyPair.publicKey })
  conn.json({ type: '__core_keys', cores: { [topic]: key } })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(env.s._snapshot().counts.coresRead, 0)

  env.mailbox.deposit(group.creator, hex(me.publicKey), group.invite(hex(me.publicKey), { localCoreKey: null }))
  await until(() => env.imported.length && env.s._snapshot().counts.coresRead === 1, { what: 'the group core', timeout: 15000 })
  const [{ target, records, meta }] = env.imported
  assert.equal(target.type, 'group')
  assert.equal(target.topic, topic)
  assert.deepEqual(records.map(r => r.content), ['hikers, Saturday?', 'bring water'])
  assert.ok(records.every(r => r.senderId === bHex && r.isFromMe === false))
  assert.deepEqual(meta, { origin: 'session', via: 'core', peer: bHex, core: key })
})

test('a DM key can\'t open a group core, and a group key can\'t open a DM core', async t => {
  const bp = await startRealBlindPeer(t)
  const me = crypto.keyPair()
  const ana = phone(t, bp.network, bp.blindPeer)
  const aHex = hex(ana.keyPair.publicKey)
  const groupId = hex(crypto.randomBytes(32))
  // A group core named as a DM core: the DM key reads nothing.
  const key = await core(bp, ana, 'g', deriveGroupKey(groupId, 0), [message(ana.keyPair, 'group only', { groupTopicHex: hex(deriveGroupChatTopic(groupId)) })])
  const env = web(t, bp, me)
  await env.s.start({ contacts: [aHex] })
  const conn = new FakeConn()
  env.s._onConnection(conn, { publicKey: b4a.from(aHex, 'hex') })
  conn.json({ type: '__core_keys', cores: { 'dm-1': key } })
  await until(() => env.s._snapshot().counts.coresRead === 1, { what: 'the read', timeout: 15000 })
  assert.equal(env.imported.length, 0)
})
