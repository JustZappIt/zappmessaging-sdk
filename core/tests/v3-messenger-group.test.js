'use strict'

/**
 * Protocol v3 groups end to end on a local testnet: sealed invites, the
 * owner's `group_member_added` records carrying core keys (N10), late
 * joiners, removal, and the large-group case T-10 (neighbour cap, merged
 * presence view, nobody treated as absent while everyone is online).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const crypto = require('hypercore-crypto')
const { NEIGHBOUR_CAP, MAX_CONNECTIONS } = require('../lib/v3')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')

async function drainAll (peers) {
  for (const p of peers) await p.messenger.drainMailbox()
}

/** Owner creates a group with `members`; everyone handles their mailbox. */
async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'test', members: members.map(m => m.hex) })
  await drainAll(members) // invitees accept, send their cores to the owner
  await owner.messenger.drainMailbox() // owner admits them
  return conv
}

function rosterOf (peer, conv) {
  return peer.messenger.conversation(conv).order
}

test('group: invite, join, admission records, and messages among all members', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const conv = await formGroup(owner, [a, b])
  const all = [owner, a, b]
  const ids = all.map(p => p.hex).sort()

  // Each member learns the others' cores from the owner's records.
  await until(() => all.every(p => {
    const state = p.messenger.conversation(conv)
    return state && ids.every(id => state.members.get(id)?.current)
  }), { what: 'every core known everywhere' })
  for (const p of all) assert.deepEqual(rosterOf(p, conv), ids)

  const inboxes = all.map(p => inbox(p.messenger))
  await a.messenger.send(conv, { text: 'from a' })
  await until(() => inboxes[0].length === 1 && inboxes[2].length === 1, { what: 'group message' })
  assert.equal(inboxes[2][0].from, a.hex)
  assert.deepEqual(inboxes[2][0].body, { text: 'from a' })
})

test('group: a late joiner gets the roster with cores; members learn its core from the owner (N10)', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const conv = await formGroup(owner, [a])
  const aIn = inbox(a.messenger)
  await owner.messenger.send(conv, { n: 1 })
  await until(() => aIn.length === 1, { what: 'first message' })

  // `a` goes offline before the new member arrives.
  const aKv = a.kv
  await a.stop()

  const c = await h.createPeer()
  await owner.messenger.inviteToGroup(conv, c.hex)
  await c.messenger.drainMailbox()
  const cState = c.messenger.conversation(conv)
  assert.ok(cState.members.get(owner.hex).current, 'the invite carried the owner core')
  assert.ok(cState.members.get(a.hex).current, 'the invite carried a\'s core')
  await owner.messenger.drainMailbox()
  assert.ok(owner.messenger.conversation(conv).members.get(c.hex).current)
  const cIn = inbox(c.messenger)
  await c.messenger.send(conv, { from: 'c' })

  // `a` returns and learns c's core from the owner's group_member_added record.
  const a2 = await h.createPeer({ dir: a.dir, identity: a.identity, kv: aKv })
  const a2In = inbox(a2.messenger)
  await until(() => a2.messenger.conversation(conv).members.get(c.hex)?.current, { what: 'late joiner core', timeout: 30000 })
  await until(() => a2In.some(m => m.from === c.hex), { what: 'late joiner message', timeout: 30000 })
  // The late joiner also gets history written before it joined.
  await until(() => cIn.some(m => m.from === owner.hex && m.body.n === 1), { what: 'history for the joiner' })
})

test('group: a joiner after a rotation keeps the member\'s newest core as current', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const conv = await formGroup(owner, [a])
  await a.messenger.send(conv, { n: 1 })
  await a.messenger.rotateCore(conv)
  await a.messenger.send(conv, { n: 2 })
  const aCurrent = a.messenger.conversation(conv).members.get(a.hex).current.key
  await until(() => owner.messenger.conversation(conv).members.get(a.hex).current.key === aCurrent, { what: 'owner follows the rotation' })

  // The invite carries a's newest core; the owner's older group_member_added
  // record for a (with a's first core) must not roll it back.
  const c = await h.createPeer()
  const cIn = inbox(c.messenger)
  await owner.messenger.inviteToGroup(conv, c.hex)
  await c.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  await until(() => cIn.filter(m => m.from === a.hex).length === 2, { what: 'both of a\'s messages at the joiner' })
  const seen = c.messenger.conversation(conv)
  assert.equal(seen.members.get(a.hex).current.key, aCurrent)
  assert.ok(b4a.equals(seen.rosterHash(), owner.messenger.conversation(conv).rosterHash()))
})

test('group: removal drops the member everywhere and tells it', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const conv = await formGroup(owner, [a, b])
  await until(() => a.messenger.conversation(conv).members.get(b.hex)?.current, { what: 'b known to a' })
  let removed = false
  b.messenger.on('removed', (e) => { if (e.conversationId === conv) removed = true })

  await owner.messenger.removeFromGroup(conv, b.hex)
  await until(() => !a.messenger.conversation(conv).isMember(b.hex), { what: 'a drops b' })
  await until(() => removed, { what: 'b told' })
  await until(() => !a.messenger.session(conv).peers.has(b.hex), { what: 'connection closed' })
})

test('T-10: 20 members all online; neighbour cap holds; a message reaches everyone; no blind peer, no push; then only the offline member', { timeout: 240000 }, async (t) => {
  const h = await createHarness({ size: 5, blindPeer: true })
  t.after(() => h.teardown())
  // Push: each member issues opaque tokens; pings are recorded by (sender, member).
  const pings = []
  const pushFor = (who) => ({
    issue: async () => ({ token: crypto.randomBytes(16), expiresAt: Date.now() + 3600 * 1000 }),
    ping: async ({ member }) => { pings.push({ from: who.hex, member }) }
  })
  async function peerWithPush () {
    const who = {}
    const p = await h.createPeer({ push: { issue: (...args) => pushFor(who).issue(...args), ping: (e) => pushFor(who).ping(e) } })
    who.hex = p.hex
    return p
  }
  const owner = await peerWithPush()
  const members = []
  for (let i = 0; i < 19; i++) members.push(await peerWithPush())
  const all = [owner, ...members]
  const conv = await formGroup(owner, members)
  const ids = all.map(p => p.hex)

  await until(() => all.every(p => ids.every(id => p.messenger.conversation(conv).members.get(id)?.current)), {
    what: 'everyone knows every core', timeout: 120000, interval: 250
  })
  // Everyone sees everyone online through the merged view.
  await until(() => all.every(p => p.messenger.view(conv).absent().length === 0), {
    what: 'merged view complete', timeout: 120000, interval: 250
  })

  // The cap: a non-admin keeps its picks plus members that picked it, never more than the hard cap.
  for (const p of members) {
    const session = p.messenger.session(conv)
    assert.ok(session.policy.capped)
    assert.ok(session.policy.picks().size === NEIGHBOUR_CAP)
    assert.ok(session.peers.size <= MAX_CONNECTIONS, 'connections ' + session.peers.size)
    for (const [id, peer] of session.peers) {
      assert.ok(session.policy.picked(id) || peer.theyPickedMe !== false, 'a non-neighbour connection stayed open')
    }
  }

  // A message from one member reaches all others, with nobody treated as absent.
  const appends = []
  const sender = members[7]
  sender.messenger.hooks.onAppend = (e) => appends.push(e.view.absent())
  const inboxes = all.map(p => inbox(p.messenger))
  const sent = await sender.messenger.send(conv, { text: 'to everyone' })
  assert.deepEqual(appends, [[]])
  await until(() => inboxes.every((box, i) => all[i] === sender || box.some(m => m.from === sender.hex)), {
    what: 'message everywhere', timeout: 60000, interval: 250
  })
  // ...and everyone's own claim shows it, so the sender sees them all reached.
  const view = sender.messenger.view(conv)
  await until(() => {
    for (const p of all) if (p !== sender) p.messenger.session(conv).gossip()
    return all.every(p => p === sender || view.reached(p.hex, sender.hex, sent.seq + 1))
  }, { what: 'every member reached', timeout: 60000, interval: 500 })

  // Past the 30 s check (compressed): the blind peer never saw this core, and nobody was pinged.
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.ok(!h.blind.log.holds.some(x => x.core === sent.coreKey), 'the blind peer saw the core')
  assert.ok(!h.blind.log.adds.some(x => x.core === sent.coreKey))
  assert.deepEqual(pings.filter(p => p.from === sender.hex), [])
  await until(() => sender.messenger.deliveryState(sent.coreKey, sent.seq) === 'delivered', { what: 'Delivered to all 19', timeout: 30000, interval: 250 })

  // One member goes offline: after 30 s of silence it alone is absent. It is
  // one the sender is connected to, so the sender holds its push token.
  const senderSession = sender.messenger.session(conv)
  const gone = members.find(p => p !== sender && senderSession.peers.has(p.hex))
  await until(async () => Object.keys(await sender.messenger.push.tokens(conv)).includes(gone.hex), { what: 'push token from gone' })
  await gone.stop()
  const shift = { ms: 0 }
  for (const p of all) if (p !== gone) p.messenger.view(conv).now = () => Date.now() + shift.ms
  // Compress time: claims are signed with the shifted clock from here on.
  shift.ms = 31 * 1000
  await until(() => {
    for (const p of all) if (p !== gone) p.messenger.session(conv).gossip()
    return all.every(p => p === gone || b4a.equals(b4a.from(JSON.stringify(p.messenger.view(conv).absent())), b4a.from(JSON.stringify([gone.hex]))))
  }, { what: 'only the offline member is absent', timeout: 60000, interval: 500 })

  // The next message is registered for that member alone, and only it is pinged.
  const second = await sender.messenger.send(conv, { text: 'one is away' })
  await until(() => h.blind.log.holds.some(x => x.core === second.coreKey), { what: 'hold for the absent member', timeout: 20000 })
  const goneToken = b4a.toString(tokenHash(ackToken(sender.identity, gone.hex, b4a.from(second.coreKey, 'hex'))), 'hex')
  assert.deepEqual(h.blind.log.holds.find(x => x.core === second.coreKey).tokens, [goneToken])
  await until(() => pings.some(p => p.from === sender.hex), { what: 'ping' })
  assert.deepEqual(pings.filter(p => p.from === sender.hex).map(p => p.member), [gone.hex])
})
