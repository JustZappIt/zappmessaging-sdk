'use strict'

/**
 * M10b: the import session on fakes. Receive only (nothing out but pongs),
 * lookups only, Nym forced with no direct fallback, never runs again, the
 * 7-day window while running, and link-join (H5) against the phones' own
 * request, admission and result formats. The phones themselves are in
 * v2-import-phones.test.js; the M9 handoff in v2-import-handoff.test.js.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const gl = require('../lib/group-link')
const { deriveDirectChatTopic, deriveGroupChatTopic } = require('../lib/rooms')
const { PONG } = require('../lib/v2-import/receiver')
const { ImportSession } = require('../lib/v2-import/session')
const { FakeSocket, FakeConn, session, othersGroup, until, hex, DAY } = require('./helpers/import-fakes')

const peerKey = () => hex(crypto.keyPair().publicKey)
const msg = (sender, text, extra = {}) => ({ id: hex(crypto.randomBytes(16)), content: text, contentType: 'text/plain', senderId: sender, senderName: 'Ana', timestamp: Date.now(), ...extra })

test('receive only: what phones send is imported; the session writes nothing back but pongs', async t => {
  const env = session(t)
  const ana = peerKey()
  const stranger = peerKey()
  await env.s.start({ contacts: [ana] })

  const conn = new FakeConn()
  env.s._onConnection(conn, { publicKey: b4a.from(ana, 'hex') })
  const queued = [msg(ana, 'queued while you were away'), msg(ana, 'and another')]
  for (const m of queued) conn.json({ ...m, conversationId: 'dm-x' })
  conn.json({ ...queued[0], conversationId: 'dm-x' }) // flushed again on a reconnect
  conn.json({ ...msg(stranger, 'spoofed author'), id: 'spoof1' }) // pinned to the peer anyway
  conn.json({ type: '__receipt', kind: 'delivered', upTo: 'x' })
  conn.json({ type: '__presence', hidden: true })
  conn.json({ type: 'group_leave', groupTopicHex: 'aa'.repeat(32) })
  conn.json({ ...msg(ana, 'for a group we are not in'), groupTopicHex: 'bb'.repeat(32) })
  const core = hex(crypto.randomBytes(32))
  conn.json({ type: '__core_keys', cores: { 'dm-x': core, ['cc'.repeat(32)]: hex(crypto.randomBytes(32)) } })
  conn.ping()
  conn.ping()

  await until(() => env.imported.length >= 2, { what: 'imports' })
  await until(() => env.recovery.runs.length === 1, { what: 'the M9 run' })
  const records = env.imported.flatMap(i => i.records)
  assert.deepEqual(records.map(r => r.content), ['queued while you were away', 'and another', 'spoofed author'])
  assert.ok(records.every(r => r.senderId === ana && r.isFromMe === false), 'the author is the authenticated peer')
  for (const i of env.imported) {
    assert.deepEqual(i.target, { type: 'direct', contact: ana })
    assert.deepEqual(i.meta, { origin: 'session', via: 'live', peer: ana })
  }
  // The DM core goes to M9; a group core we can't read yet is only held.
  assert.deepEqual(env.recovery.runs[0], [{ contact: ana, keys: [core], mine: false, group: null }])

  // Every byte written is a pong, one per ping.
  assert.equal(conn.writes.length, 2)
  for (const w of conn.writes) assert.deepEqual([...w], PONG)

  // Someone it didn't look up is dropped at once.
  const other = new FakeConn()
  env.s._onConnection(other, { publicKey: b4a.from(stranger, 'hex') })
  assert.equal(other.destroyed, true)
  assert.equal(other.writes.length, 0)
})

test('lookups only: every topic is joined as a client, and the personal topic never', async t => {
  const env = session(t)
  const ana = peerKey()
  const ben = peerKey()
  await env.s.start({ contacts: [ana] })
  await env.s.addContacts([ben, ana, 'not a key', env.self])
  const topics = env.s._net.swarm._topics
  assert.deepEqual([...topics.keys()].sort(), [ana, ben].map(k => hex(deriveDirectChatTopic(env.self, k))).sort())
  for (const { opts } of topics.values()) assert.deepEqual(opts, { server: false, client: true })
  assert.equal(env.s._snapshot().contacts, 2)
})

test('Nym forced: a link that isn\'t over Nym is never used; the session waits for one', async t => {
  const env = session(t)
  await env.s.start({ contacts: [peerKey()] })
  assert.equal(env.s._snapshot().state, 'waiting')

  for (const route of ['direct', undefined, 'wait']) {
    const socket = env.links.give(new FakeSocket(route))
    assert.equal(socket.listenerCount('message'), 0, 'no relay client on a ' + route + ' link')
    assert.equal(socket.sent.length, 0, 'not one byte over a ' + route + ' link')
  }
  assert.equal(env.s._snapshot().route.refused, 3)
  await until(() => env.links.reconnects.length === 3, { what: 'reconnects' })
  assert.deepEqual(env.links.reconnects, [30000, 30000, 30000])
  assert.equal(env.s._snapshot().state, 'waiting')

  const nym = env.links.give(new FakeSocket('nym'))
  assert.ok(nym.listenerCount('message') > 0, 'the relay client runs on the Nym link')
  assert.equal(env.s._snapshot().state, 'running')
  assert.equal(env.s._snapshot().route.links, 1)
})

test('Nym forced: a call that came back any other way stops the session\'s network', async t => {
  for (const route of ['direct', undefined]) {
    const env = session(t)
    env.mailbox.route = route
    await env.s.start({ contacts: [peerKey()] })
    await until(() => env.s._snapshot().error === 'misrouted', { what: 'the misroute' })
    assert.equal(env.s._snapshot().state, 'paused')
    const calls = env.mailbox.calls.length
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(env.mailbox.calls.length, calls, 'no call after a misroute')
    assert.ok(env.mailbox.calls.every(c => c.cls === 'v2-import'))
  }
})

test('Nym down: calls wait (no fallback), and ending never waits on them', async t => {
  const env = session(t)
  env.mailbox.hold = true
  await env.s.start({ contacts: [peerKey()] })
  await until(() => env.mailbox.calls.length === 1, { what: 'the first drain' })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(env.mailbox.calls.length, 1, 'one call, waiting; nothing tried another way')
  const ended = await env.s.end()
  assert.equal(ended.state, 'ended')
})

test('never runs again: ended is final, in this instance and the next', async t => {
  const env = session(t)
  await env.s.start({ contacts: [peerKey()] })
  await env.s.end()
  await assert.rejects(env.s.start(), e => e.code === 'ENDED')
  await assert.rejects(env.s.addContacts([peerKey()]), e => e.code === 'ENDED')

  const next = session(t, { kv: env.kv, c: env.c, identity: env.identity })
  const status = await next.s.status()
  assert.equal(status.state, 'ended')
  assert.equal(status.endReason, 'user')
  await assert.rejects(next.s.start({ contacts: [peerKey()] }), e => e.code === 'ENDED')
  assert.equal(next.links.started, 0, 'no link was ever asked for')
  assert.equal(next.mailbox.calls.length, 0)
})

test('the 7-day window: ends while running, and stays ended across a restart', async t => {
  const env = session(t)
  await env.s.start({ contacts: [peerKey()], name: 'Mo' })
  env.c.pass(7 * DAY)
  await until(() => env.s._snapshot().state === 'ended', { what: 'the end' })
  const status = env.s._snapshot()
  assert.equal(status.endReason, 'limit')
  assert.equal(env.s._net, null, 'the network is down')
  assert.equal(status.contacts, 0, 'contacts are forgotten')
  const stored = await env.kv.get('v2-import/session')
  assert.deepEqual(Object.values(stored.data).filter(v => v !== null && (typeof v !== 'object' || Object.keys(v).length)), [], 'only the dates and the reason stay')

  // Paused at day 3, back at day 8: ended, without touching the network.
  const later = session(t)
  await later.s.start({ contacts: [peerKey()] })
  await later.s.close()
  later.c.wall += 8 * DAY
  const again = session(t, { kv: later.kv, c: later.c, identity: later.identity })
  await assert.rejects(again.s.start(), e => e.code === 'ENDED')
  assert.equal(again.links.started, 0)
})

test('link-join: an expired or malformed link fails cleanly and sends nothing', async t => {
  const env = session(t)
  await env.s.start()
  const expired = othersGroup({ expiresAt: Math.floor(env.c.now() / 1000) - 60 })
  assert.deepEqual(await env.s.addLink(expired.link), { status: 'expired', linkId: expired.linkId })
  assert.equal((await env.s.addLink('https://join.justzappit.xyz/g/v1#nope')).status, 'malformed')
  assert.equal((await env.s.addLink(42)).status, 'malformed')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(!env.mailbox.calls.some(c => c.path === '/put'), 'no request deposited')
  assert.deepEqual(env.s._snapshot().links, [])
})

test('link-join (H5): the phones\' request, the creator\'s admission, then the group\'s phones', async t => {
  const env = session(t)
  const ben = peerKey()
  const group = othersGroup({ members: [ben] })
  await env.s.start({ name: 'Mo' })
  assert.deepEqual(await env.s.addLink(group.link), { status: 'requested', linkId: group.linkId })
  assert.deepEqual(await env.s.addLink(group.link), { status: 'requested', linkId: group.linkId }, 'once per link')

  // The request in the link's mailbox is the phones' own, from a throwaway key.
  await until(() => env.mailbox.open(group.material.rendezvous).length === 1, { what: 'the deposit' })
  const [{ invite: request, senderKeyHex }] = env.mailbox.open(group.material.rendezvous)
  assert.notEqual(senderKeyHex, env.self, 'the envelope does not name the identity')
  assert.equal(request.joinerKey, env.self)
  assert.equal(request.joinerName, 'Mo')
  assert.ok(gl.verifyJoinRequest(request, { rendezvousPublicKey: group.material.rendezvous.publicKey, proofPublicKey: group.material.proofPublicKey }))
  assert.ok(env.mailbox.calls.every(c => c.cls === 'v2-import' && ['/put', '/list', '/ack'].includes(c.path)))

  // A forgery (signed by someone else) and an unrelated invite: not taken.
  const forged = group.invite(env.self)
  forged.viaLink.admitSig = gl.signAdmit(crypto.keyPair(), { linkId: group.linkId, joinerKey: env.self, groupId: group.groupId, creatorKey: group.creatorHex })
  env.mailbox.deposit(group.creator, env.self, forged)
  // The creator's phone re-sends the invite to the member asking again.
  const admitted = group.invite(env.self)
  env.mailbox.deposit(group.creator, env.self, admitted)
  await until(() => env.s._snapshot().links[0].status === 'joined', { what: 'the admission' })
  await until(() => (env.mailbox.boxes.get(env.self) || []).length === 0, { what: 'the acks' })

  const status = env.s._snapshot()
  assert.deepEqual(status.groups, [{ topic: hex(deriveGroupChatTopic(group.groupId)), name: 'Hikers', members: 2 }])
  assert.equal(status.invites.length, 1, 'the forgery is only noted')
  const topic = hex(deriveGroupChatTopic(group.groupId))
  assert.deepEqual(env.s._net.swarm._topics.get(topic).opts, { server: false, client: true })
  await until(() => env.recovery.runs.length, { what: 'the creator\'s core' })
  assert.deepEqual(env.recovery.runs[0], [{ contact: group.creatorHex, keys: [admitted.localCoreKey], mine: false, group: group.groupId }])
  assert.ok(!JSON.stringify(status).includes(group.groupId), 'the group\'s secret never leaves the session')

  // Ben's phone, on the group topic: his queued group message and his group core.
  const conn = new FakeConn()
  env.s._onConnection(conn, { publicKey: b4a.from(ben, 'hex') })
  conn.json({ ...msg(ben, 'welcome back'), groupTopicHex: topic, conversationId: topic })
  const benCore = hex(crypto.randomBytes(32))
  conn.json({ type: '__core_keys', cores: { [topic]: benCore } })
  await until(() => env.imported.length === 1 && env.recovery.runs.length === 2, { what: 'Ben\'s message and core' })
  const [{ target, records }] = env.imported
  assert.deepEqual(target, { type: 'group', topic, name: 'Hikers', creatorKey: group.creatorHex, members: [group.creatorHex, ben] })
  assert.equal(records[0].content, 'welcome back')
  assert.deepEqual(env.recovery.runs[1], [{ contact: ben, keys: [benCore], mine: false, group: group.groupId }])

  // Ben is a member, not a contact the person re-added: no DM from him, live or from a core.
  conn.json({ ...msg(ben, 'a DM, not for the group'), conversationId: 'dm-ben' })
  conn.json({ type: '__core_keys', cores: { 'dm-ben': hex(crypto.randomBytes(32)) } })
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(env.imported.length, 1)
  assert.equal(env.recovery.runs.length, 2)

  // Someone not in the group can't write into it.
  env.s.data.contacts.push(peerKey())
  const outsider = env.s.data.contacts.at(-1)
  const conn2 = new FakeConn()
  env.s._onConnection(conn2, { publicKey: b4a.from(outsider, 'hex') })
  conn2.json({ ...msg(outsider, 'not a member'), groupTopicHex: topic })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(env.imported.length, 1)
})

test('link-join: the creator\'s signed answers, and other invites in the mailbox', async t => {
  const env = session(t)
  const full = othersGroup()
  const pending = othersGroup()
  const friend = crypto.keyPair()
  await env.s.start({ contacts: [hex(friend.publicKey)] })
  await env.s.addLink(full.link)
  await env.s.addLink(pending.link)
  const result = (g, status) => gl.createJoinResult(g.material.rendezvous, { linkId: g.linkId, joinerKey: env.self, status })
  env.mailbox.deposit(full.material.rendezvous, env.self, result(full, 'full'))
  env.mailbox.deposit(pending.material.rendezvous, env.self, result(pending, 'pending_approval'))
  // Signed by the wrong key: ignored.
  env.mailbox.deposit(crypto.keyPair(), env.self, result(full, 'declined'))
  // A stranger's direct invite is only noted: its core is never read.
  const stranger = crypto.keyPair()
  env.mailbox.deposit(stranger, env.self, { type: 'direct_invite', conversationId: 'c0', senderKey: hex(stranger.publicKey), senderDisplayName: 'Old chat', localCoreKey: hex(crypto.randomBytes(32)) })
  const core = hex(crypto.randomBytes(32))
  env.mailbox.deposit(friend, env.self, { type: 'direct_invite', conversationId: 'c1', senderKey: hex(friend.publicKey), senderDisplayName: 'Kai', localCoreKey: core })
  await until(() => env.s._snapshot().links.every(l => l.status !== 'requested'), { what: 'the answers' })
  assert.deepEqual(env.s._snapshot().links.map(l => l.status), ['full', 'pending_approval'])
  await until(() => env.recovery.runs.length, { what: 'the direct invite\'s core' })
  assert.deepEqual(env.recovery.runs.flat(), [{ contact: hex(friend.publicKey), keys: [core], mine: false, group: null }])
  assert.deepEqual(env.s._snapshot().invites, [{ kind: 'direct', from: hex(stranger.publicKey), name: 'Old chat' }, { kind: 'direct', from: hex(friend.publicKey), name: 'Kai' }])
})

test('link-join: a junk entry anyone can deposit never stops the drain', async t => {
  const env = session(t)
  const group = othersGroup()
  await env.s.start()
  await env.s.addLink(group.link)
  // Fields of the wrong type, deposited by a stranger ahead of the admission.
  const stranger = crypto.keyPair()
  env.mailbox.deposit(stranger, env.self, { type: 'direct_invite', senderKey: 1, localCoreKey: {} })
  env.mailbox.deposit(stranger, env.self, { type: 'direct_invite', senderKey: hex(stranger.publicKey), localCoreKey: 7 })
  env.mailbox.deposit(group.creator, env.self, group.invite(env.self))
  await until(() => env.s._snapshot().links[0].status === 'joined', { what: 'the admission behind the junk' })
  await until(() => (env.mailbox.boxes.get(env.self) || []).length === 0, { what: 'every entry acked' })
})

test('link-join: a link whose deposit fails holds up no other link, and waits before trying again', async t => {
  const env = session(t)
  const refused = othersGroup()
  const fine = othersGroup()
  const answer = env.mailbox.answer.bind(env.mailbox)
  const target = hex(refused.material.rendezvous.publicKey)
  let tries = 0
  env.mailbox.answer = (path, body) => {
    if (path === '/put' && body.recipient === target) {
      tries++
      throw Object.assign(new Error('mailbox full'), { status: 429 })
    }
    return answer(path, body)
  }
  await env.s.start()
  await env.s.addLink(refused.link)
  await env.s.addLink(fine.link)
  await until(() => env.mailbox.open(fine.material.rendezvous).length === 1, { what: 'the second link\'s deposit' })
  await new Promise(resolve => setTimeout(resolve, 200)) // ten ticks
  assert.equal(tries, 1, 'not asked again at every tick')
  assert.deepEqual(env.s._snapshot().links.map(l => l.status), ['requested', 'requested'])
  env.c.pass(10 * 60 * 1000)
  await until(() => tries === 2, { what: 'the retry after the wait' })
})

test('ended: an entry or invite still in flight when it ends is not kept', async t => {
  const env = session(t)
  const group = othersGroup()
  await env.s.start()
  await env.s.end()
  // A drain or a live invite that was already under way when end() ran.
  await env.s._onMailbox({ invite: group.invite(env.self), senderKeyHex: group.creatorHex })
  await env.s._onInvite(group.invite(env.self), group.creatorHex)
  assert.deepEqual((await env.kv.get('v2-import/session')).data.invites, [])
  // ... and nothing leaks into the next ended record.
  const other = session(t)
  await other.s.start()
  await other.s.end()
  assert.deepEqual((await other.kv.get('v2-import/session')).data.invites, [])
})

test('the constructor refuses what it can\'t run safely', () => {
  const base = { identity: crypto.keyPair(), kv: { get () {}, put () {} }, relay: { links: () => null }, http: { request () {} }, importer () {}, recovery: {} }
  assert.throws(() => new ImportSession({ ...base, relay: {} }), /relay.links/)
  assert.throws(() => new ImportSession({ ...base, http: {} }), /http.request/)
  assert.throws(() => new ImportSession({ ...base, importer: null }), /importer/)
  assert.throws(() => new ImportSession({ ...base, recovery: null }), /blindPeer and store/)
  assert.throws(() => new ImportSession({ ...base, identity: null }), /identity/)
})
