'use strict'

/**
 * The group re-key after a removal, end to end on a local testnet (carried
 * into M4b by the M4a review): the removed member never gets the new secret
 * nor any core key of the new epoch, so it can't fetch new messages by core
 * key once the blind peer exists; remaining members get the secret durably
 * (retries, and members offline at the time); an interrupted switch recovers
 * on the same secret; and messages written around the switch all arrive.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const kdf = require('../lib/v3/kdf')
const mb = require('../lib/v3/mailbox')
const { ackToken, tokenHash } = require('../lib/v3/ack-tokens')

async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'rekey', members: members.map(m => m.hex) })
  for (const m of members) await m.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  const all = [owner, ...members]
  await until(() => all.every(p => all.every(q => p.messenger.conversation(conv).members.get(q.hex)?.current)), { what: 'every core known' })
  return conv
}

const tagOf = (peer) => b4a.toString(kdf.mailboxRecipientTag(peer.identity.publicKey), 'hex')
const epochOf = (peer, conv) => peer.messenger.conversation(conv).epoch
const keysKnownBy = (peer, conv) => new Set(peer.messenger.conversation(conv).allCores().map(c => c.key))

/** A mailbox transport that refuses deposits to `blocked` tags while `on` is set. */
function flakyMailbox (server, blocked) {
  const gate = { on: true, refused: 0 }
  return {
    gate,
    transport: {
      post: async (route, body) => {
        if (gate.on && route === mb.PATHS.PUT && blocked.includes(body.to)) {
          gate.refused++
          throw new Error('mailbox unreachable')
        }
        return server.post(route, body)
      }
    }
  }
}

test('removal re-keys: only remaining members get the new secret; the removed member learns no new core key', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, b, m])
  const oldGroupId = owner.messenger.conversation(conv).groupId
  let removed = false
  m.messenger.on('removed', (e) => { if (e.conversationId === conv) removed = true })
  const depositsBefore = h.server.deposits.length

  await owner.messenger.removeFromGroup(conv, m.hex)
  const ownerState = owner.messenger.conversation(conv)
  assert.equal(ownerState.epoch, 1)
  assert.notEqual(ownerState.groupId, oldGroupId)
  assert.equal(ownerState.id, conv, 'the chat keeps its id')
  await until(() => removed, { what: 'm told it was removed' })

  // The new secret went to a and b only.
  const rekeyTo = h.server.deposits.slice(depositsBefore).map(d => d.to)
  assert.ok(rekeyTo.includes(tagOf(a)) && rekeyTo.includes(tagOf(b)))
  assert.ok(!rekeyTo.includes(tagOf(m)))

  for (const p of [a, b]) await p.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  for (const p of [a, b]) {
    assert.equal(epochOf(p, conv), 1)
    assert.equal(p.messenger.conversation(conv).groupId, ownerState.groupId)
    assert.ok(!p.messenger.conversation(conv).isMember(m.hex))
  }
  await until(() => Object.keys(owner.messenger.conversation(conv).rekeyWaiting).length === 0, { what: 'every member confirmed' })

  // Messages of the new epoch flow among the remaining members only.
  const inboxes = [owner, b, m].map(p => inbox(p.messenger))
  await a.messenger.send(conv, { text: 'after the removal' })
  await until(() => inboxes[0].length === 1 && inboxes[1].length === 1, { what: 'new-epoch message' })
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.equal(inboxes[2].length, 0)

  // No core of the new epoch is known to m, by any path.
  const mState = m.messenger.conversation(conv)
  assert.equal(mState.epoch, 0)
  assert.equal(mState.groupId, oldGroupId)
  const known = keysKnownBy(m, conv)
  for (const p of [owner, a, b]) {
    const current = p.messenger.conversation(conv).members.get(p.hex).current
    assert.equal(current.epoch, 1)
    assert.ok(!known.has(current.key), 'm knows a new-epoch core key')
    assert.ok(!m.messenger.sync.entry(current.key))
  }
  // And the old cores end without a next-core pointing at the new ones.
  for (const p of [owner, a, b]) {
    const prev = mState.members.get(p.hex)
    if (prev) assert.equal(prev.previous.length, 0)
  }
  // The new encryption key differs from the one m holds.
  assert.notDeepEqual(owner.messenger.sync.encryptionKey(ownerState), m.messenger.sync.encryptionKey(mState))
})

test('durable: a member offline during the removal, and a failed deposit, still get the new secret', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const a = await h.createPeer()
  const b = await h.createPeer()
  const m = await h.createPeer()
  const flaky = flakyMailbox(h.server, [tagOf(a)])
  flaky.gate.on = false
  const owner = await h.createPeer({ mailbox: flaky.transport })
  const conv = await formGroup(owner, [a, b, m])
  const bKv = b.kv
  await b.stop()

  flaky.gate.on = true
  await owner.messenger.removeFromGroup(conv, m.hex)
  assert.ok(flaky.gate.refused >= 1, 'the first deposit to a failed')
  await a.messenger.drainMailbox()
  assert.equal(epochOf(a, conv), 0)

  // The owner retries on its own schedule.
  flaky.gate.on = false
  await until(async () => {
    await a.messenger.drainMailbox()
    return epochOf(a, conv) === 1
  }, { what: 'a re-keyed after a retry', timeout: 20000, interval: 300 })

  // b comes back days later (compressed): its mailbox holds the new secret.
  const b2 = await h.createPeer({ dir: b.dir, identity: b.identity, kv: bKv })
  await b2.messenger.drainMailbox()
  assert.equal(epochOf(b2, conv), 1)
  await until(async () => {
    await owner.messenger.drainMailbox()
    return Object.keys(owner.messenger.conversation(conv).rekeyWaiting).length === 0
  }, { what: 'both confirmed', timeout: 20000, interval: 300 })

  const bIn = inbox(b2.messenger)
  await a.messenger.send(conv, { text: 'welcome back' })
  await until(() => bIn.some(x => x.body.text === 'welcome back'), { what: 'b gets new-epoch messages' })
})

test('an interrupted switch recovers on the same secret, owner and member', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const m = await h.createPeer()
  const flaky = flakyMailbox(h.server, [tagOf(owner)])
  flaky.gate.on = false
  const a = await h.createPeer({ mailbox: flaky.transport })
  const conv = await formGroup(owner, [a, m])

  // The owner stops after recording the removal, before the switch.
  const groups = owner.messenger.groups
  const realSwitch = groups._switch.bind(groups)
  groups._switch = async () => { throw new Error('power cut') }
  await assert.rejects(owner.messenger.removeFromGroup(conv, m.hex), /power cut/)
  const saved = owner.messenger.conversation(conv).removal
  assert.equal(saved.member, m.hex)
  assert.equal(saved.recorded, true)
  groups._switch = realSwitch
  const ownerKv = owner.kv
  await owner.stop()

  const owner2 = await h.createPeer({ dir: owner.dir, identity: owner.identity, kv: ownerKv })
  const state = owner2.messenger.conversation(conv)
  assert.equal(state.epoch, 1, 'finished at start')
  assert.equal(state.groupId, saved.groupId, 'on the secret drawn before the interruption')
  assert.equal(state.removal, null)

  // The member switches, but its join can't be posted: it stays pending.
  flaky.gate.on = true
  await a.messenger.drainMailbox()
  assert.equal(epochOf(a, conv), 1)
  assert.equal(a.messenger.conversation(conv).joinPending, true)
  const aKv = a.kv
  await a.stop()
  flaky.gate.on = false
  const a2 = await h.createPeer({ dir: a.dir, identity: a.identity, kv: aKv, mailbox: flaky.transport })
  assert.equal(a2.messenger.conversation(conv).joinPending, false, 'the join went out at start')
  await until(async () => {
    await owner2.messenger.drainMailbox()
    return !owner2.messenger.conversation(conv).rekeyWaiting[a.hex]
  }, { what: 'owner confirmed a', interval: 300 })
})

test('messages around the switch all arrive: a member that hasn\'t switched yet still gets through', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, b, m])
  // b is offline for the removal: it hasn't read the removal record (which
  // would hold its sends, key-wait.js) nor drained its mailbox.
  await b.messenger._closeSession(conv)
  await owner.messenger.removeFromGroup(conv, m.hex)
  await a.messenger.drainMailbox()
  assert.equal(epochOf(a, conv), 1)

  // So it writes on its old core.
  assert.equal(epochOf(b, conv), 0)
  const late = await b.messenger.send(conv, { text: 'late, on the old core' })
  assert.equal(b.messenger.conversation(conv).coreEpoch(late.coreKey), 0)
  const aIn = inbox(a.messenger)
  const ownerIn = inbox(owner.messenger)
  await b.messenger.drainMailbox()
  assert.equal(epochOf(b, conv), 1)
  await until(() => aIn.some(x => x.body.text === 'late, on the old core') && ownerIn.some(x => x.body.text === 'late, on the old core'), { what: 'the late message' })
  await b.messenger.send(conv, { text: 'on the new core' })
  await until(() => aIn.some(x => x.body.text === 'on the new core'), { what: 'new-core message' })
})

test('with the blind peer, the removed member is in no hold of the new epoch and finds nothing to fetch', async (t) => {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, b, m])
  await owner.messenger.removeFromGroup(conv, m.hex)
  for (const p of [a, b]) await p.messenger.drainMailbox()
  await until(async () => {
    await owner.messenger.drainMailbox()
    return Object.keys(owner.messenger.conversation(conv).rekeyWaiting).length === 0
  }, { what: 'confirmed', interval: 300 })

  // b goes offline. Compress time on a's view: b's last claim is now past
  // 30 s, so b is absent and a's next message registers at once.
  await b.stop()
  const view = a.messenger.view(conv)
  view.now = () => Date.now() + 31 * 1000
  assert.ok(!view.isOnline(b.hex))
  const sent = await a.messenger.send(conv, { text: 'secret' })
  await until(() => h.blind.log.holds.some(x => x.core === sent.coreKey), { what: 'hold for the new core', timeout: 20000 })
  const holdsForCore = h.blind.log.holds.filter(x => x.core === sent.coreKey)
  const bToken = b4a.toString(tokenHash(ackToken(a.identity, b.hex, b4a.from(sent.coreKey, 'hex'))), 'hex')
  assert.ok(holdsForCore[0].tokens.includes(bToken))
  const mToken = b4a.toString(tokenHash(ackToken(a.identity, m.hex, b4a.from(sent.coreKey, 'hex'))), 'hex')
  for (const x of holdsForCore) assert.ok(!x.tokens.includes(mToken))

  // m catches up from the blind peer: it asks only for cores it knows, all old.
  await m.messenger.catchUp([conv])
  const known = keysKnownBy(m, conv)
  assert.ok(!known.has(sent.coreKey))
  assert.ok(!h.blind.log.acks.some(x => x.core === sent.coreKey && x.tokenHash === mToken))
})

test('an invitee who hadn\'t joined yet when a member was removed ends up on the new secret', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, m])
  const c = await h.createPeer()
  await owner.messenger.inviteToGroup(conv, c.hex)
  await owner.messenger.removeFromGroup(conv, m.hex)
  const ownerState = owner.messenger.conversation(conv)
  assert.ok(ownerState.rekeyWaiting[c.hex], 'the invitee is waiting for the new secret too')

  // c reads the old invite and the re-key together, and joins on the new epoch.
  await c.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  assert.equal(epochOf(c, conv), 1)
  assert.equal(c.messenger.conversation(conv).groupId, ownerState.groupId)
  await until(async () => {
    await owner.messenger.drainMailbox()
    return ownerState.isMember(c.hex) && !ownerState.rekeyWaiting[c.hex]
  }, { what: 'c admitted on the new epoch', interval: 300 })
  const cIn = inbox(c.messenger)
  await a.messenger.send(conv, { text: 'hi c' })
  await until(() => cIn.some(x => x.body.text === 'hi c'), { what: 'c gets new-epoch messages' })
})

test('the owner\'s message sent while a removal is under way goes out under the new secret only', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, m])
  const mIn = inbox(m.messenger)

  // The removal record is written, and the old session lingers for the
  // grace while it replicates to m. The owner sends right then.
  const removing = owner.messenger.removeFromGroup(conv, m.hex)
  await until(() => owner.messenger.conversation(conv).removal?.recorded, { what: 'removal recorded' })
  const sent = await owner.messenger.send(conv, { text: 'm is gone now' })
  await removing
  assert.equal(owner.messenger.conversation(conv).coreEpoch(sent.coreKey), 1, 'written to the new epoch\'s core')

  await a.messenger.drainMailbox()
  const aIn = inbox(a.messenger)
  await until(() => aIn.some(x => x.body.text === 'm is gone now'), { what: 'a gets it' })
  assert.ok(!mIn.some(x => x.body.text === 'm is gone now'), 'm never reads it')
})

test('a re-key the mailbox accepted is not deposited again while the member is away', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, m])
  const aKv = a.kv
  await a.stop()

  await owner.messenger.removeFromGroup(conv, m.hex)
  const toA = () => h.server.deposits.filter(d => d.to === tagOf(a)).length
  const before = toA()
  // Several resend periods (compressed), then an owner restart.
  await new Promise(resolve => setTimeout(resolve, 6000))
  const ownerKv = owner.kv
  await owner.stop()
  const owner2 = await h.createPeer({ dir: owner.dir, identity: owner.identity, kv: ownerKv })
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.ok(owner2.messenger.conversation(conv).rekeyWaiting[a.hex], 'still waiting for a')
  assert.equal(toA(), before, 'one copy waits in a\'s mailbox')

  // a comes back: the single copy is enough.
  const a2 = await h.createPeer({ dir: a.dir, identity: a.identity, kv: aKv })
  await a2.messenger.drainMailbox()
  assert.equal(epochOf(a2, conv), 1)
})

test('an invitee that hasn\'t joined gets no earlier epoch\'s secret in a re-key', async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const b = await h.createPeer()
  const m = await h.createPeer()
  const conv = await formGroup(owner, [a, b, m])
  await owner.messenger.removeFromGroup(conv, m.hex) // epoch 1
  const c = await h.createPeer()
  await owner.messenger.inviteToGroup(conv, c.hex) // invited under epoch 1
  await owner.messenger.removeFromGroup(conv, b.hex) // epoch 2
  const state = owner.messenger.conversation(conv)
  assert.deepEqual(state.past.map(p => p.epoch), [1, 0])
  assert.deepEqual(owner.messenger.groups._rekeyPayload(state, c.hex).past, [], 'c never ran an earlier epoch')
  assert.deepEqual(owner.messenger.groups._rekeyPayload(state, a.hex).past.map(p => p.epoch), [1, 0], 'a was there for both')

  // c reads its epoch-1 invite and the epoch-2 re-key, and knows nothing older.
  await c.messenger.drainMailbox()
  const cState = c.messenger.conversation(conv)
  assert.equal(cState.epoch, 2)
  assert.deepEqual(cState.past.map(p => p.epoch), [1])
})
