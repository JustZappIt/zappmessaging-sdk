'use strict'

/**
 * P1 end to end on a local testnet: messengers with real push clients, the
 * push sender in-process, and a fake push service.
 * - A member who goes offline and misses a message gets one empty push on
 *   its own endpoint, through the push-ping class.
 * - A removed member's tokens: every remaining member revokes the token it
 *   gave it, at its next append or reconnect; afterwards the removed member's
 *   pings are refused (410) and nothing reaches the others' devices.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const { createHarness, until } = require('./helpers/v3-harness')
const { startPush, subscriptionKeys, clock } = require('./helpers/push-fixtures')
const { PushClient } = require('../lib/v3/push-client')
const { MemoryKV } = require('../lib/v3/memory-kv')

async function pushPeer (h, p, name) {
  const client = new PushClient({ call: p.call, kv: new MemoryKV(), delay: () => 20 })
  await client.ready()
  await client.register({ endpoint: p.svc.endpoint(name), keys: subscriptionKeys(), vapidKey: await client.vapidKey() })
  const peer = await h.createPeer({ push: client.seams() })
  peer.pushClient = client
  peer.endpointPath = '/push/' + name
  const stop = peer.stop
  peer.stop = async () => { client.close(); await stop() }
  return peer
}

async function formGroup (owner, members) {
  const conv = await owner.messenger.createGroup({ name: 'push', members: members.map(m => m.hex) })
  for (const m of members) await m.messenger.drainMailbox()
  await owner.messenger.drainMailbox()
  const all = [owner, ...members]
  await until(() => all.every(p => all.every(q => p.messenger.conversation(conv).members.get(q.hex)?.current)), { what: 'every core known', timeout: 60000 })
  return conv
}

test('a member who misses a message gets one empty push on its own endpoint', { timeout: 120000 }, async (t) => {
  const h = await createHarness({ blindPeer: true })
  const p = await startPush({ clock: clock(Date.now()) })
  t.after(async () => { await h.teardown(); await p.stop() })
  const a = await pushPeer(h, p, 'alice')
  const b = await pushPeer(h, p, 'bob')
  const conv = await a.messenger.startDirect(b.hex)
  await b.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  await until(() => a.messenger.session(conv)?.peers.has(b.hex), { what: 'DM connection' })
  await until(async () => Object.keys(await a.messenger.push.tokens(conv)).includes(b.hex), { what: "bob's token at alice" })

  await b.stop()
  await a.messenger.send(conv, { text: 'are you there?' })
  await until(() => p.svc.requests.some(r => r.path === b.endpointPath), { what: 'a push to bob', timeout: 30000 })
  await a.pushClient.scheduler.idle()
  await p.push.sender.idle()
  const pushes = p.svc.requests.filter(r => r.path === b.endpointPath)
  assert.equal(pushes.length, 1)
  assert.equal(pushes[0].bytes, 0)
  assert.ok(!p.svc.requests.some(r => r.path === a.endpointPath), 'the sender is never pinged')
  assert.ok(p.calls.some(c => c.cls === 'push-ping'))
})

test('removal: each remaining member revokes the token it gave the removed member, at its next append or reconnect', { timeout: 180000 }, async (t) => {
  const h = await createHarness({ size: 4 })
  const p = await startPush({ clock: clock(Date.now()) })
  t.after(async () => { await h.teardown(); await p.stop() })
  const owner = await pushPeer(h, p, 'owner')
  const a = await pushPeer(h, p, 'a')
  const b = await pushPeer(h, p, 'b')
  const m = await pushPeer(h, p, 'm')
  const conv = await formGroup(owner, [a, b, m])
  const issuers = [owner, a, b]
  await until(async () => {
    const held = await m.messenger.push.tokens(conv)
    return issuers.every(x => held[x.hex])
  }, { what: 'm holds a token from every member', timeout: 60000 })
  const held = await m.messenger.push.tokens(conv)
  const ping = (token) => p.raw('/v1/push/ping', { body: { token: Buffer.from(token).toString('base64url') } })
  for (const x of issuers) assert.equal((await ping(held[x.hex])).status, 202, 'works before the removal')

  let removed = false
  m.messenger.on('removed', () => { removed = true })
  await owner.messenger.removeFromGroup(conv, m.hex)
  await until(() => removed, { what: 'm removed' })
  for (const x of [a, b]) await x.messenger.drainMailbox()
  await until(() => [a, b].every(x => !x.messenger.conversation(conv).isMember(m.hex)), { what: 'a and b saw the removal', timeout: 60000 })

  // Their revocation is queued until their next append or reconnect.
  for (const x of issuers) await x.messenger.send(conv, { text: 'after m left' })
  await until(() => issuers.every(x => x.pushClient.state.revocations.length === 0), { what: 'revocations flushed', timeout: 30000 })

  await p.push.sender.idle()
  const before = p.svc.requests.length
  for (const x of issuers) assert.equal((await ping(held[x.hex])).status, 410, 'the removed member can no longer ping ' + x.endpointPath)
  await p.push.sender.idle()
  assert.equal(p.svc.requests.length, before, 'nothing reached a device')

  // The remaining members' tokens for each other still work.
  const aHeld = await a.messenger.push.tokens(conv)
  assert.ok(aHeld[b.hex] && aHeld[owner.hex])
  assert.equal((await ping(aHeld[b.hex])).status, 202)
  assert.ok(!(m.hex in aHeld), 'a forgot what m gave it')
})
