'use strict'

/**
 * Group links end to end over the real mailbox server (server/invite-mailbox.js
 * on a loopback port, through M5's HTTP seam under W7's route classes), with
 * proof-of-work stamps on every deposit and messengers on a local testnet.
 * Owner and joiner: link, request, approve, the joiner opening it although it
 * holds strangers, the first message; decline; revoke; a forged approval;
 * replays. No live server is contacted.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const pow = require('../lib/v3/pow')
const kdf = require('../lib/v3/kdf')
const wire = require('../lib/v3/link-wire')
const { corePost } = require('../lib/browser/http')
const { startMailbox } = require('./helpers/mailbox-server')
const { createHarness, until, inbox } = require('./helpers/v3-harness')

const stamp4 = (box, to) => pow.stampDeposit(box, to, { bits: 4 })

async function setup (t) {
  const env = await startMailbox(t)
  const h = await createHarness()
  t.after(() => h.teardown())
  const mailbox = { post: corePost(env.request), stamp: stamp4 }
  // Raw deposits, as the operator (or anyone holding a box) could repeat them.
  const seen = []
  const tap = { post: async (path, body) => { if (path === 'v3/put') seen.push(body); return mailbox.post(path, body) }, stamp: stamp4 }
  const peer = (opts = {}) => h.createPeer({ mailbox: tap, ...opts })
  return { env, h, peer, seen }
}

test('mailbox: link, request, approve, the joiner opens it while holding strangers, first message; then replays change nothing', { timeout: 120000 }, async (t) => {
  const { env, h, peer, seen } = await setup(t)
  const owner = await peer()
  const asked = []
  const joiner = await peer({ acceptInvite: (a) => { asked.push(a); return 'hold' } })
  const conv = await owner.messenger.createGroup({ name: 'club' })
  const link = await owner.messenger.links.create(conv, { name: 'Club' })
  assert.equal(wire.inspectLink(link.token).name, 'Club')

  const req = await joiner.messenger.links.request(wire.linkUrl('https://app.example', link.token), { name: 'joe_1' })
  const requestBody = seen.at(-1)
  assert.equal(requestBody.to, b4a.toString(kdf.mailboxRecipientTag(wire.parseLink(link.token).rendezvous), 'hex'))
  assert.ok(requestBody.pow && requestBody.pow.nonces.length >= 1, 'stamped like every deposit')

  await owner.messenger.drainMailbox()
  const [listed] = await owner.messenger.links.requests(conv)
  assert.deepEqual([listed.id, listed.from, listed.name], [req.id, joiner.hex, 'joe_1'])

  const mark = seen.length
  await owner.messenger.links.approve(req.id)
  const approvalBody = seen[mark]
  assert.equal(approvalBody.to, b4a.toString(kdf.mailboxRecipientTag(joiner.identity.publicKey), 'hex'))
  await joiner.messenger.drainMailbox()
  assert.ok(joiner.messenger.conversation(conv), 'opened')
  assert.equal(asked[0].joinRequest, req.id)
  assert.deepEqual(await joiner.messenger.pendingInvites(), [])
  await owner.messenger.drainMailbox()
  assert.ok(owner.messenger.conversation(conv).isMember(joiner.hex), 'admitted')

  const ownerIn = inbox(owner.messenger)
  const joinerIn = inbox(joiner.messenger)
  await until(() => joiner.messenger.conversation(conv).members.get(owner.hex)?.current, { what: 'owner core' })
  await joiner.messenger.send(conv, { text: 'hi all' })
  await until(() => ownerIn.some(m => m.body.text === 'hi all'), { what: 'joiner to owner', timeout: 30000 })
  await owner.messenger.send(conv, { text: 'welcome' })
  await until(() => joinerIn.some(m => m.body.text === 'welcome'), { what: 'owner to joiner', timeout: 30000 })

  // Replays: the server answers the same deposit idempotently and it stays
  // deleted; and the client ignores what it handled before in any case.
  for (const body of [requestBody, approvalBody]) assert.equal((await env.post('/v3/put', body)).status, 200)
  await owner.messenger.drainMailbox()
  await joiner.messenger.deleteConversation(conv)
  await joiner.messenger.drainMailbox()
  assert.deepEqual(await owner.messenger.links.requests(), [])
  assert.equal(joiner.messenger.conversation(conv), null)
  assert.ok(env.calls.every(call => ['mailbox-deposit', 'mailbox-read'].includes(call.cls)), 'the mailbox only: no new transport')
})

test('mailbox: decline is silent, revoke discards and ignores, a forged approval is held', { timeout: 120000 }, async (t) => {
  const { env, peer } = await setup(t)
  const owner = await peer()
  const thief = await peer()
  const a = await peer({ acceptInvite: () => 'hold' })
  const b = await peer({ acceptInvite: () => 'hold' })
  const conv = await owner.messenger.createGroup({ name: 'g' })
  const link = await owner.messenger.links.create(conv)

  // Decline: nothing goes to the joiner.
  const reqA = await a.messenger.links.request(link.token)
  await owner.messenger.drainMailbox()
  const deposits = env.calls.filter(c => c.cls === 'mailbox-deposit').length
  await owner.messenger.links.decline(reqA.id)
  assert.equal(env.calls.filter(c => c.cls === 'mailbox-deposit').length, deposits)
  await a.messenger.drainMailbox()
  assert.equal((await a.messenger.links.outstanding())[0].status, 'requested')

  // A forged approval from someone holding the link, even knowing B's nonce.
  const reqB = await b.messenger.links.request(link.token)
  const parsed = wire.parseLink(link.token)
  const trap = await thief.messenger.createGroup({ name: 'trap' })
  const forged = wire.signAdmit(hcrypto.keyPair(), { linkId: wire.linkIdOf(parsed.secret), joiner: b.identity.publicKey, nonce: reqB.id, owner: thief.identity.publicKey, conv: trap })
  await thief.messenger.groups.invite(trap, b.hex, { link: forged })
  await b.messenger.drainMailbox()
  assert.equal(b.messenger.conversation(trap), null)
  assert.deepEqual((await b.messenger.pendingInvites()).map(p => [p.conversationId, p.reason]), [[trap, 'request']])

  // Revoke with B's request still queued: discarded, and later ones never read.
  await owner.messenger.links.revoke(link.id)
  await owner.messenger.drainMailbox()
  const c = await peer()
  await c.messenger.links.request(link.token) // a new joiner's deposit after the revoke
  await owner.messenger.drainMailbox()
  assert.deepEqual(await owner.messenger.links.requests(), [])
  assert.deepEqual(await owner.messenger.links.list(), [])
  const rendezvousReads = env.calls.filter(c => c.cls === 'mailbox-read').length
  await owner.messenger.drainMailbox()
  assert.equal(env.calls.filter(c => c.cls === 'mailbox-read').length - rendezvousReads, 1, 'only its own mailbox is read now')
})
