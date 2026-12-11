'use strict'

/**
 * Cancelling a pending invite (SR M5): the owner drops the invitee from
 * pending, writes a removal record, and re-keys without it, through the
 * removal path. The invitee keeps only the secret its invite carried: it
 * gets no re-key, learns no core of the new epoch, and its late join is
 * ignored. It gets a `group-cancel` instead, so it knows (v3-cancel-notice).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const { createHarness, until, inbox } = require('./helpers/v3-harness')
const kdf = require('../lib/v3/kdf')

const tagOf = (peer) => b4a.toString(kdf.mailboxRecipientTag(peer.identity.publicKey), 'hex')

async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'cancel', members: members.map(m => m.hex) })
  for (const m of members) await m.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  const all = [owner, ...members]
  await until(() => all.every(p => all.every(q => p.messenger.conversation(conv).members.get(q.hex)?.current)), { what: 'every core known' })
  return conv
}

test('cancelInvite: the invitee is dropped and the group re-keys without it', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const x = await h.createPeer()
  const conv = await formGroup(owner, [a])
  const waits = []
  a.messenger.on('key-wait', (e) => waits.push(e.status))

  await owner.messenger.inviteToGroup(conv, x.hex)
  assert.ok(owner.messenger.conversation(conv).pending.has(x.hex))
  const before = h.server.deposits.length

  await owner.messenger.cancelInvite(conv, x.hex)
  const state = owner.messenger.conversation(conv)
  assert.equal(state.epoch, 1, 're-keyed')
  assert.ok(!state.pending.has(x.hex))
  assert.ok(!state.isMember(x.hex))
  assert.ok(!(x.hex in state.rekeyWaiting))
  const rekeyTo = h.server.deposits.slice(before).map(d => d.to)
  assert.ok(rekeyTo.includes(tagOf(a)), 'a gets the new secret')
  assert.equal(rekeyTo.filter(to => to === tagOf(x)).length, 1, 'x gets only the cancel notice')
  // a read the removal-style record: it holds its sends for the new key (M4).
  await until(() => waits.includes('waiting'), { what: 'a read the removal record' })

  // x opens its old invite late: it is on the old secret, its join is
  // ignored, and the cancel notice right behind it closes the group (or the
  // owner's removal record does, if x reads it from a first).
  const removed = []
  x.messenger.on('removed', (e) => removed.push(e))
  await x.messenger.drainMailbox()
  const xState = x.messenger.conversation(conv)
  assert.equal(xState.epoch, 0)
  assert.ok(xState.removed)
  assert.deepEqual(removed.map(e => e.conversationId), [conv])
  await owner.messenger.drainMailbox()
  assert.ok(!owner.messenger.conversation(conv).isMember(x.hex), 'the late join is not admitted')

  // a moves on; new messages never reach x, and x knows no new-epoch core.
  await until(async () => {
    await a.messenger.drainMailbox()
    return a.messenger.conversation(conv).epoch === 1
  }, { what: 'a re-keyed', interval: 200 })
  const ownerIn = inbox(owner.messenger)
  const xIn = inbox(x.messenger)
  const sent = await a.messenger.send(conv, { text: 'x was never here' })
  await until(() => ownerIn.some(m => m.id === sent.id), { what: 'owner gets it' })
  await new Promise(resolve => setTimeout(resolve, 500))
  assert.ok(!xIn.some(m => m.id === sent.id))
  const known = new Set(x.messenger.conversation(conv).allCores().map(c => c.key))
  for (const p of [owner, a]) assert.ok(!known.has(p.messenger.conversation(conv).members.get(p.hex).current.key))
})

test('cancelInvite: only the owner, only a pending invitee; removeFromGroup still wants a member', { timeout: 90000 }, async (t) => {
  const h = await createHarness()
  t.after(() => h.teardown())
  const owner = await h.createPeer()
  const a = await h.createPeer()
  const x = await h.createPeer()
  const conv = await formGroup(owner, [a])
  await owner.messenger.inviteToGroup(conv, x.hex)
  await assert.rejects(owner.messenger.cancelInvite(conv, a.hex), /no pending invite/)
  await assert.rejects(owner.messenger.cancelInvite(conv, 'ab'.repeat(32)), /no pending invite/)
  await assert.rejects(owner.messenger.removeFromGroup(conv, x.hex), /not a member/)
  await assert.rejects(a.messenger.cancelInvite(conv, x.hex), /only the group owner/)
  assert.equal(owner.messenger.conversation(conv).epoch, 0, 'nothing re-keyed')
  assert.ok(owner.messenger.conversation(conv).pending.has(x.hex))
})
