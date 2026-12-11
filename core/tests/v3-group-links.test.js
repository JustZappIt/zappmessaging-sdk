'use strict'

/**
 * Group invite links for v3 groups (links.js) on the v3 harness: messengers
 * on a local testnet with the in-memory mailbox. The same flow over the real
 * mailbox server, with proof of work, is v3-group-links-mailbox.test.js.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { createHarness, until, inbox, FAST } = require('./helpers/v3-harness')
const wire = require('../lib/v3/link-wire')
const kdf = require('../lib/v3/kdf')
const records = require('../lib/v3/records')
const { MAX_LINKS_PER_GROUP, MAX_LINKS, GRACE_MS } = require('../lib/v3/links')

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const tagOf = (key) => b4a.toString(kdf.mailboxRecipientTag(key), 'hex')
const rendezvousOf = (token) => wire.parseLink(token).rendezvous
const queued = (h, token) => (h.server.entries.get(tagOf(rendezvousOf(token))) || []).length
const depositsTo = (h, key) => h.server.deposits.filter(d => d.to === tagOf(key))

function restart (h, peer, opts = {}) {
  return peer.stop().then(() => h.createPeer({ dir: peer.dir, identity: peer.identity, kv: peer.kv, ...opts }))
}

function events (messenger, names) {
  const out = []
  for (const name of names) messenger.on(name, (e) => out.push({ ...e, event: name }))
  return out
}

/** A stranger's invites wait as requests, as zapp-web's default does. */
function holdStrangers () {
  const asked = []
  return { asked, acceptInvite: (args) => { asked.push(args); return 'hold' } }
}

test('links: request, approve, the joiner opens it despite the Requests hold, and the first message', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  let owner = await h.createPeer()
  const gate = holdStrangers()
  let joiner = await h.createPeer({ acceptInvite: gate.acceptInvite })
  const seen = events(owner.messenger, ['link-request'])

  const conv = await owner.messenger.createGroup({ name: 'club' })
  const link = await owner.messenger.links.create(conv)
  assert.equal(link.status, 'live')
  assert.equal(link.expiresAt - link.createdAt, 7 * DAY, 'a week by default')
  assert.deepEqual((await owner.messenger.links.list(conv)).map(l => l.id), [link.id])
  // The link names neither the group nor the owner.
  const parsed = wire.parseLink(link.token)
  assert.equal(parsed.name, null)
  for (const secret of [owner.hex, owner.messenger.conversation(conv).groupId, conv]) assert.ok(!link.token.includes(secret))

  const req = await joiner.messenger.links.request(link.token, { name: 'joe_1' })
  assert.deepEqual({ status: req.status, sent: req.sent, link: req.link }, { status: 'requested', sent: true, link: link.id })
  // One sealed deposit to the rendezvous key: the server sees a hashed key, not the joiner.
  const [deposit] = depositsTo(h, parsed.rendezvous)
  assert.ok(deposit)
  assert.ok(!JSON.stringify(deposit).includes(joiner.hex))

  // Still waiting after the joiner restarts.
  joiner = await restart(h, joiner, { acceptInvite: gate.acceptInvite })
  assert.deepEqual((await joiner.messenger.links.outstanding()).map(r => r.id), [req.id])

  await owner.messenger.drainMailbox()
  owner = await restart(h, owner) // links and requests are kept
  const listed = await owner.messenger.links.requests(conv)
  assert.deepEqual(listed.map(r => ({ id: r.id, link: r.link, from: r.from, name: r.name })), [{ id: req.id, link: link.id, from: joiner.hex, name: 'joe_1' }])
  assert.deepEqual(seen.map(e => e.from), [joiner.hex], 'announced once')
  assert.equal(owner.messenger.conversation(conv).pending.size, 0, 'nothing is approved by itself')
  assert.equal(queued(h, link.token), 0, 'drained and acknowledged')

  const answered = events(joiner.messenger, ['join-request-answered', 'conversation'])
  assert.deepEqual(await owner.messenger.links.approve(req.id), { conversationId: conv, member: joiner.hex })
  assert.deepEqual(await owner.messenger.links.requests(conv), [])
  assert.ok(owner.messenger.conversation(conv).pending.has(joiner.hex))

  await joiner.messenger.drainMailbox()
  assert.ok(joiner.messenger.conversation(conv), 'opened at once')
  assert.deepEqual(await joiner.messenger.pendingInvites(), [], 'not held as a request')
  assert.equal(gate.asked.length, 1)
  assert.equal(gate.asked[0].joinRequest, req.id, 'the app was told why')
  assert.deepEqual(await joiner.messenger.links.outstanding(), [], 'the request is used up')
  assert.deepEqual(answered.map(e => e.event), ['conversation', 'join-request-answered'])
  assert.equal(answered[1].conversationId, conv)

  await owner.messenger.drainMailbox() // the joiner's core arrives: admitted
  assert.ok(owner.messenger.conversation(conv).isMember(joiner.hex))
  const ownerIn = inbox(owner.messenger)
  await until(() => joiner.messenger.conversation(conv).members.get(owner.hex)?.current, { what: 'owner core' })
  await joiner.messenger.send(conv, { text: 'hello club' })
  await until(() => ownerIn.some(m => m.body.text === 'hello club' && m.from === joiner.hex), { what: 'first message', timeout: 30000 })
})

test('links: decline sends nothing; a replayed request stays declined; asking again re-sends nothing', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const joiner = await h.createPeer({ acceptInvite: () => 'hold' })
  const conv = await owner.messenger.createGroup({ name: 'g' })
  const link = await owner.messenger.links.create(conv)
  const req = await joiner.messenger.links.request(link.token, { name: '' })
  assert.equal((await joiner.messenger.links.request(link.token)).id, req.id, 'the same request')
  assert.equal(depositsTo(h, rendezvousOf(link.token)).length, 1, 'not deposited twice')
  await owner.messenger.drainMailbox()
  assert.equal((await owner.messenger.links.requests())[0].name, '')

  const before = h.server.deposits.length
  assert.equal(await owner.messenger.links.decline(req.id), true)
  assert.deepEqual(await owner.messenger.links.requests(), [])
  assert.equal(h.server.deposits.length, before, 'nothing goes to the joiner')
  await joiner.messenger.drainMailbox()
  assert.equal((await joiner.messenger.links.outstanding())[0].status, 'requested', 'it looks the same as waiting')

  // The operator (or anyone holding the box) deposits it again.
  const [original] = depositsTo(h, rendezvousOf(link.token))
  await h.server.post('v3/put', original)
  await owner.messenger.drainMailbox()
  assert.deepEqual(await owner.messenger.links.requests(), [], 'the replay is ignored')
  assert.equal(queued(h, link.token), 0, 'and acknowledged away')
  await assert.rejects(owner.messenger.links.approve(req.id), /no such join request/)
})

test('links: revoke discards queued requests and never reads later ones', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const c = await h.createPeer()
  const conv = await owner.messenger.createGroup({ name: 'g' })
  const link = await owner.messenger.links.create(conv)
  const keep = await owner.messenger.links.create(conv)
  const reqA = await a.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  await b.messenger.links.request(link.token) // queued, not read yet
  const revoked = events(owner.messenger, ['link-revoked'])

  assert.equal(await owner.messenger.links.revoke(link.id), true)
  assert.deepEqual(revoked.map(e => e.link), [link.id])
  assert.deepEqual((await owner.messenger.links.list()).map(l => l.id), [keep.id])
  assert.equal(await owner.kv.get('v3/link/' + link.id), null, 'the rendezvous key is gone')
  assert.deepEqual(await owner.messenger.links.requests(), [])
  await assert.rejects(owner.messenger.links.approve(reqA.id), /no such join request/)

  await c.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  assert.deepEqual(await owner.messenger.links.requests(), [])
  assert.equal(queued(h, link.token), 2, 'never read again (the mailbox drops them at 30 days)')
  assert.equal(await owner.messenger.links.revoke(link.id), false)
})

test('links: a forged approval is held as a stranger\'s invite; the real one opens', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const thief = await h.createPeer()
  const other = await h.createPeer()
  const joiner = await h.createPeer({ acceptInvite: () => 'hold' })
  const conv = await owner.messenger.createGroup({ name: 'real' })
  const link = await owner.messenger.links.create(conv)
  const req = await joiner.messenger.links.request(link.token)
  const parsed = wire.parseLink(link.token)
  const linkId = wire.linkIdOf(parsed.secret)
  // Worst case: the forgers know the link and even the request's nonce.
  const fields = (conversation, from) => ({ linkId, joiner: joiner.identity.publicKey, nonce: req.id, owner: from.identity.publicKey, conv: conversation })

  // 1. A third party holding the link signs with a key of its own.
  const thiefConv = await thief.messenger.createGroup({ name: 'trap' })
  await thief.messenger.groups.invite(thiefConv, joiner.hex, { link: wire.signAdmit(hcrypto.keyPair(), fields(thiefConv, thief)) })
  // 2. The owner of a different link signs with that link's rendezvous key.
  const otherConv = await other.messenger.createGroup({ name: 'other' })
  const otherLink = await other.messenger.links.create(otherConv)
  const otherSeed = b4a.from((await other.kv.get('v3/link/' + otherLink.id)).seed, 'hex')
  await other.messenger.groups.invite(otherConv, joiner.hex, { link: wire.signAdmit(wire.rendezvousKeyPair(otherSeed), fields(otherConv, other)) })
  // 3. The real link's proof, moved to another group of the same owner.
  const seed = b4a.from((await owner.kv.get('v3/link/' + link.id)).seed, 'hex')
  const second = await owner.messenger.createGroup({ name: 'second' })
  await owner.messenger.groups.invite(second, joiner.hex, { link: wire.signAdmit(wire.rendezvousKeyPair(seed), fields(conv, owner)) })
  // 4. The real proof, carried by someone else's invite.
  await thief.messenger.groups.invite(thiefConv, joiner.hex, { link: wire.signAdmit(wire.rendezvousKeyPair(seed), fields(thiefConv, owner)) })

  await joiner.messenger.drainMailbox()
  for (const id of [thiefConv, otherConv, second]) assert.equal(joiner.messenger.conversation(id), null, 'not opened: ' + id)
  assert.deepEqual((await joiner.messenger.pendingInvites()).map(p => p.conversationId).sort(), [thiefConv, otherConv, second].sort(), 'held as requests')
  assert.deepEqual((await joiner.messenger.links.outstanding()).map(r => r.id), [req.id], 'still waiting for the real answer')

  await owner.messenger.drainMailbox()
  await owner.messenger.links.approve(req.id)
  await joiner.messenger.drainMailbox()
  assert.ok(joiner.messenger.conversation(conv), 'the genuine approval opens')
})

test('links: a failed approve can be retried; an approval opens once; replayed later it is a stranger\'s invite again', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const joiner = await h.createPeer({ acceptInvite: () => 'hold' })
  const conv = await owner.messenger.createGroup({ name: 'g' })
  const link = await owner.messenger.links.create(conv)
  const req = await joiner.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  // The first try's deposit fails after the joiner became pending: approving again still sends it.
  const deposit = owner.messenger.mailbox.deposit
  owner.messenger.mailbox.deposit = async () => { throw new Error('offline') }
  await assert.rejects(owner.messenger.links.approve(req.id), /offline/)
  owner.messenger.mailbox.deposit = deposit
  assert.ok(owner.messenger.conversation(conv).pending.has(joiner.hex))
  const mark = depositsTo(h, joiner.identity.publicKey).length
  await owner.messenger.links.approve(req.id)
  const approval = depositsTo(h, joiner.identity.publicKey)[mark]
  await joiner.messenger.drainMailbox()
  assert.ok(joiner.messenger.conversation(conv))

  await joiner.messenger.deleteConversation(conv)
  await h.server.post('v3/put', approval) // replayed
  await joiner.messenger.drainMailbox()
  assert.equal(joiner.messenger.conversation(conv), null, 'not reopened')
  assert.deepEqual((await joiner.messenger.pendingInvites()).map(p => [p.conversationId, p.reason]), [[conv, 'deleted']])
})

test('links: cancel withdraws the request; an approval that crosses it is dropped', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer({ acceptInvite: () => 'hold' })
  const b = await h.createPeer({ acceptInvite: () => 'hold' })
  const conv = await owner.messenger.createGroup({ name: 'g' })
  const link = await owner.messenger.links.create(conv)
  const withdrawn = events(owner.messenger, ['link-request-withdrawn'])

  const reqA = await a.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  // Only the joiner can take its request back: a withdrawal naming it from anyone else does nothing.
  await b.messenger.mailbox.deposit(b4a.toString(rendezvousOf(link.token), 'hex'), wire.createWithdrawal({ nonce: reqA.id, ts: Date.now() }))
  await owner.messenger.drainMailbox()
  assert.deepEqual((await owner.messenger.links.requests()).map(r => r.id), [reqA.id])
  assert.equal(await a.messenger.links.cancel(reqA.id), true)
  assert.equal((await a.messenger.links.outstanding())[0].status, 'cancelled')
  await owner.messenger.drainMailbox()
  assert.deepEqual(await owner.messenger.links.requests(), [])
  assert.deepEqual(withdrawn.map(e => [e.id, e.from]), [[reqA.id, a.hex]])
  assert.equal(await a.messenger.links.cancel(reqA.id), false)

  const reqB = await b.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  await owner.messenger.links.approve(reqB.id)
  await b.messenger.links.cancel(reqB.id)
  await b.messenger.drainMailbox()
  assert.equal(b.messenger.conversation(conv), null, 'cancelled is final')
  assert.deepEqual(await b.messenger.pendingInvites(), [], 'dropped, not held')
  assert.ok(owner.messenger.conversation(conv).pending.has(b.hex), 'still an invitee: the owner can cancelInvite it')
})

test('links: one request per joiner, a cap that drops new ones, and an alert at half full', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer({ options: { ...FAST, links: { maxRequests: 4 } } })
  const member = await h.createPeer()
  const conv = await owner.messenger.createGroup({ name: 'g', members: [member.hex] })
  await member.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  const link = await owner.messenger.links.create(conv)
  const seen = events(owner.messenger, ['link-request', 'link-busy', 'link-request-dropped'])

  await assert.rejects(owner.messenger.links.request(link.token), /our own link/)
  await member.messenger.links.request(link.token) // already in: ignored
  const peers = []
  for (let i = 0; i < 5; i++) peers.push(await h.createPeer())
  // The same joiner twice (say, from a second device), with two requests: the newest counts, once.
  await peers[0].messenger.links.request(link.token)
  const parsed = wire.parseLink(link.token)
  const again = wire.createJoinRequest({ secret: parsed.secret, rendezvous: parsed.rendezvous, joiner: peers[0].identity.publicKey, ts: Date.now(), name: 'two' })
  await peers[0].messenger.mailbox.deposit(b4a.toString(parsed.rendezvous, 'hex'), again)
  for (const p of peers.slice(1)) await p.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()

  const listed = await owner.messenger.links.requests()
  assert.deepEqual(listed.map(r => r.from), peers.slice(0, 4).map(p => p.hex), 'the waiting ones are kept')
  assert.deepEqual([listed[0].id, listed[0].name], [again.nonce, 'two'])
  assert.deepEqual(seen.filter(e => e.event === 'link-busy').map(e => e.requests), [2], 'once, at half')
  assert.deepEqual(seen.filter(e => e.event === 'link-request-dropped').map(e => e.dropped), [1])
  assert.equal((await owner.messenger.links.list())[0].dropped, 1)

  // Room again below half: the alert can fire again later.
  await owner.messenger.links.decline(listed[0].id)
  await owner.messenger.links.decline(listed[1].id)
  await owner.messenger.links.decline(listed[2].id)
  const late = await h.createPeer()
  await late.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  assert.equal(seen.filter(e => e.event === 'link-busy').length, 2)
})

test('links: limits, lifetime, expiry with a grace for waiting requests, and deletion', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const clock = { offset: 0 }
  const now = () => Date.now() + clock.offset
  const owner = await h.createPeer({ now })
  const member = await h.createPeer({ now })
  const joiner = await h.createPeer({ now, acceptInvite: () => 'hold' })
  const conv = await owner.messenger.createGroup({ name: 'g', members: [member.hex] })
  await member.messenger.drainMailbox()
  await owner.messenger.drainMailbox()

  await assert.rejects(owner.messenger.links.create(conv, { ttlMs: HOUR - 1 }), /1 hour to 30 days/)
  await assert.rejects(owner.messenger.links.create(conv, { ttlMs: 31 * DAY }), /1 hour to 30 days/)
  await assert.rejects(member.messenger.links.create(conv), /only the group owner/)
  await assert.rejects(owner.messenger.links.create(conv, { name: 'x'.repeat(49) }))
  const links = []
  for (let i = 0; i < MAX_LINKS_PER_GROUP; i++) links.push(await owner.messenger.links.create(conv, { ttlMs: DAY, name: i === 0 ? 'Club' : null }))
  await assert.rejects(owner.messenger.links.create(conv), /too many links/)
  assert.equal(wire.inspectLink(links[0].token).name, 'Club')

  // A hand-made request dated ts, deposited by `peer` on links[0].
  const parsed0 = wire.parseLink(links[0].token)
  const forge = (peer, ts) => peer.messenger.mailbox.deposit(b4a.toString(parsed0.rendezvous, 'hex'),
    wire.createJoinRequest({ secret: parsed0.secret, rendezvous: parsed0.rendezvous, joiner: peer.identity.publicKey, ts }))
  const early = await h.createPeer({ now })
  await forge(early, links[0].createdAt - HOUR) // dated before the link existed
  await owner.messenger.drainMailbox()
  assert.deepEqual(await owner.messenger.links.requests(), [], 'dated before the link: ignored')

  // Asked before expiry, read after it: still listed, and approvable, during the grace.
  const req = await joiner.messenger.links.request(links[0].token)
  clock.offset = DAY + HOUR
  await assert.rejects(joiner.messenger.links.request(links[1].token), (err) => err.code === 'EXPIRED')
  const late = await h.createPeer({ now })
  await forge(late, now()) // dated after the expiry
  await owner.messenger.drainMailbox()
  assert.equal((await owner.messenger.links.list())[0].status, 'expired')
  assert.deepEqual((await owner.messenger.links.requests()).map(r => r.id), [req.id], 'dated after the expiry: ignored')
  // That read was the last: a request backdated into the link's lifetime is never read.
  const sneak = await h.createPeer({ now })
  await forge(sneak, links[0].expiresAt - HOUR)
  await owner.messenger.drainMailbox()
  assert.deepEqual((await owner.messenger.links.requests()).map(r => r.id), [req.id], 'not read after the expiry')
  assert.equal(queued(h, links[0].token), 1, 'left on the server')
  await owner.messenger.links.approve(req.id)
  await joiner.messenger.drainMailbox()
  assert.ok(joiner.messenger.conversation(conv), 'opened inside the grace')

  // After the grace, the links go.
  const expired = events(owner.messenger, ['link-expired'])
  clock.offset = DAY + GRACE_MS + HOUR
  await owner.messenger.drainMailbox()
  assert.deepEqual(await owner.messenger.links.list(), [])
  assert.equal(expired.length, MAX_LINKS_PER_GROUP)

  // Deleting a group forgets its links.
  const fresh = await owner.messenger.links.create(conv)
  await owner.messenger.deleteConversation(conv)
  assert.deepEqual(await owner.messenger.links.list(), [])
  assert.equal(await owner.kv.get('v3/link/' + fresh.id), null)

  // At most MAX_LINKS in all, across groups.
  for (let made = 0; made < MAX_LINKS;) {
    const group = await owner.messenger.createGroup({ name: 'g' + made })
    for (let i = 0; i < MAX_LINKS_PER_GROUP && made < MAX_LINKS; i++, made++) await owner.messenger.links.create(group)
  }
  await assert.rejects(owner.messenger.links.create(await owner.messenger.createGroup({ name: 'one more' })), /too many group links/)
})

test('links: the app can still refuse an answer (a blocked owner): nothing opens', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const joiner = await h.createPeer({ acceptInvite: () => false })
  const conv = await owner.messenger.createGroup({ name: 'g' })
  const link = await owner.messenger.links.create(conv)
  const req = await joiner.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  await owner.messenger.links.approve(req.id)
  await joiner.messenger.drainMailbox()
  assert.equal(joiner.messenger.conversation(conv), null)
  assert.deepEqual(await joiner.messenger.pendingInvites(), [])
})

test('rename: members follow the owner\'s record; a late joiner gets the new name; an older record never wins', { timeout: 60000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const conv = await owner.messenger.createGroup({ name: 'before', members: [a.hex] })
  await a.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  const renamed = events(a.messenger, ['renamed'])
  await assert.rejects(a.messenger.renameGroup(conv, 'mine'), /only the group owner/)
  await assert.rejects(owner.messenger.renameGroup(conv, 'x'.repeat(65)), /name too long/)
  for (const bad of ['club\u202e', 'a\u2067b', 'a\u200bb', 'a\nb']) {
    await assert.rejects(owner.messenger.renameGroup(conv, bad), /control or invisible/, JSON.stringify(bad))
    // And a member skips such a record from a hostile owner's own client.
    assert.throws(() => records.validateRecord({ v: 3, t: 'group_renamed', ts: 1, name: bad }), /control or invisible/)
  }
  assert.equal(records.validateRecord({ v: 3, t: 'group_renamed', ts: 1, name: 'Club 👨\u200d👩\u200d👧' }).name, 'Club 👨\u200d👩\u200d👧')
  assert.equal(owner.messenger.conversation(conv).name, 'before', 'a refused name changes nothing')

  await owner.messenger.renameGroup(conv, 'after')
  assert.equal(owner.messenger.conversation(conv).name, 'after')
  await until(() => a.messenger.conversation(conv).name === 'after', { what: 'rename at the member' })
  assert.deepEqual(renamed.map(e => e.name), ['after'])

  const late = await h.createPeer()
  await owner.messenger.inviteToGroup(conv, late.hex)
  await late.messenger.drainMailbox()
  assert.equal(late.messenger.conversation(conv).name, 'after')

  // An older record read late changes nothing.
  const state = a.messenger.conversation(conv)
  await a.messenger.groups.onRenamed(state, { t: 'group_renamed', ts: state.renamedAt - 1, name: 'stale' })
  assert.equal(state.name, 'after')
})
