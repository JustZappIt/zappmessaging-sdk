'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const kdf = require('../lib/v3/kdf')
const { ConversationState } = require('../lib/v3/conversation-state')
const { PresenceView, MAX_VIEW_MEMBERS } = require('../lib/v3/presence-view')
const { signClaim, verifyClaim } = require('../lib/v3/claims')
const { NeighbourPolicy } = require('../lib/v3/neighbours')
const { ConversationSession } = require('../lib/v3/session')

const groupId = b4a.alloc(32, 9)
const NOW = Date.UTC(2026, 11, 9, 12)

function members (n) {
  const out = []
  for (let i = 0; i < n; i++) out.push(crypto.keyPair(b4a.from(b4a.alloc(32, 0).fill(i + 1, 0, 2))))
  return out
}

function stateFor (self, keys, owner = keys[0]) {
  const state = new ConversationState({
    id: 'g',
    kind: 'group',
    secret: kdf.groupSecret(groupId),
    self: b4a.toString(self.publicKey, 'hex'),
    owner: b4a.toString(owner.publicKey, 'hex'),
    groupId: b4a.toString(groupId, 'hex')
  })
  for (const k of keys) state.addMember(b4a.toString(k.publicKey, 'hex'))
  return state
}

function clock (start = NOW) {
  const c = { t: start, now: () => c.t }
  return c
}

test('claims verify only for their signer, context and contents', () => {
  const [a, b] = members(2)
  const ctx = kdf.conversationContext(kdf.groupSecret(groupId))
  const claim = signClaim(a, { ctx, ts: NOW, rosterHash: b4a.alloc(32, 1), lengths: [3, 4] })
  assert.ok(verifyClaim(claim, ctx))
  assert.ok(!verifyClaim({ ...claim, identity: b.publicKey }, ctx))
  assert.ok(!verifyClaim({ ...claim, lengths: [3, 5] }, ctx))
  assert.ok(!verifyClaim({ ...claim, ts: NOW + 1 }, ctx))
  assert.ok(!verifyClaim(claim, b4a.alloc(32, 2)))
  // hops are forwarding metadata, outside the signature
  assert.ok(verifyClaim({ ...claim, hops: 5 }, ctx))
})

test('a liar can drop claims but never invent one', () => {
  const keys = members(3)
  const [me, liar, victim] = keys
  const c = clock()
  const view = new PresenceView({ state: stateFor(me, keys), identity: me, now: c.now })
  const ctx = view.state.ctx
  const victimHex = b4a.toString(victim.publicKey, 'hex')
  // The liar signs "victim is online and has everything" with its own key.
  const forged = signClaim(liar, { ctx, ts: NOW, rosterHash: view.rosterHash, lengths: [9, 9, 9] })
  forged.identity = victim.publicKey
  assert.equal(view.ingest([forged], 'liar'), -1)
  assert.equal(view.isOnline(victimHex), false)
  assert.deepEqual(view.absent().sort(), keys.slice(1).map(k => b4a.toString(k.publicKey, 'hex')).sort())
})

test('a neighbour inflating hops cannot stop a claim travelling on', () => {
  const keys = members(4)
  const [me, liar, victim, next] = keys
  const hexOf = (k) => b4a.toString(k.publicKey, 'hex')
  const c = clock()
  const view = new PresenceView({ state: stateFor(me, keys), identity: me, now: c.now })
  const theirs = new PresenceView({ state: stateFor(victim, keys), identity: victim, now: c.now })
  const claim = theirs.own([0, 0, 0, 0])
  // The liar forwards the victim's claim first, one hop short of the limit.
  assert.equal(view.ingest([{ ...claim, hops: 15 }], hexOf(liar)), 1)
  assert.deepEqual(view.changesFor(hexOf(next)), [])
  // The honest copy still gets through, and is forwarded.
  assert.equal(view.ingest([claim], hexOf(victim)), 1)
  assert.equal(view.ingest([claim], hexOf(victim)), 0)
  const out = view.changesFor(hexOf(next))
  assert.equal(out.length, 1)
  assert.equal(out[0].hops, 1)
})

test('online means a claim within 30 s; gone after 60 s; newer claims win', () => {
  const keys = members(3)
  const [me, other] = keys
  const otherHex = b4a.toString(other.publicKey, 'hex')
  const c = clock()
  const view = new PresenceView({ state: stateFor(me, keys), identity: me, now: c.now })
  const theirs = new PresenceView({ state: stateFor(other, keys), identity: other, now: c.now })
  const claim = theirs.own([0, 5, 0])
  assert.equal(view.ingest([claim], otherHex), 1)
  assert.equal(view.ingest([claim], otherHex), 0) // not newer
  assert.ok(view.isOnline(otherHex))
  const meIndex = view.state.order.indexOf(otherHex)
  assert.ok(view.reached(otherHex, view.state.order[meIndex], 0))

  c.t += 31 * 1000
  assert.equal(view.isOnline(otherHex), false)
  assert.ok(view.claimOf(otherHex))
  c.t += 30 * 1000
  assert.equal(view.claimOf(otherHex), null)
  // A claim from the future (beyond skew) or already stale is refused.
  const stale = theirs.own([0, 0, 0])
  c.t += 61 * 1000
  assert.equal(view.ingest([stale], otherHex), 0)
})

test('reached reads lengths only against the same roster', () => {
  const keys = members(3)
  const [me, other, writer] = keys
  const otherHex = b4a.toString(other.publicKey, 'hex')
  const writerHex = b4a.toString(writer.publicKey, 'hex')
  const c = clock()
  const view = new PresenceView({ state: stateFor(me, keys), identity: me, now: c.now })
  const theirState = stateFor(other, keys)
  const theirs = new PresenceView({ state: theirState, identity: other, now: c.now })
  const lengths = theirState.order.map(id => id === writerHex ? 7 : 0)
  view.ingest([theirs.own(lengths)], otherHex)
  assert.equal(view.reached(otherHex, writerHex, 7), true)
  assert.equal(view.reached(otherHex, writerHex, 8), false)

  // Their roster moves on (a new member); the lengths no longer line up.
  theirState.addMember(b4a.toString(members(4)[3].publicKey, 'hex'))
  theirs.refreshRoster()
  c.t += 1000
  view.ingest([theirs.own([...lengths, 0])], otherHex)
  assert.equal(view.isOnline(otherHex), true)
  assert.equal(view.reached(otherHex, writerHex, 7), false)
})

test('the merged view reaches every member of a 60-member group through 8 neighbours', () => {
  const keys = members(MAX_VIEW_MEMBERS)
  const ids = keys.map(k => b4a.toString(k.publicKey, 'hex'))
  const c = clock()
  const views = keys.map(k => new PresenceView({ state: stateFor(k, keys), identity: k, now: c.now }))
  let seed = 7
  const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  const edges = new Map(ids.map(id => [id, new Set()]))
  keys.forEach((k, i) => {
    const policy = new NeighbourPolicy({ self: ids[i], admin: () => ids[0], members: () => ids, random })
    for (const p of policy.picks()) {
      edges.get(ids[i]).add(p)
      edges.get(p).add(ids[i])
    }
  })
  // Several gossip rounds; each sends neighbours only what changed.
  let rounds = 0
  views.forEach((v, i) => v.own(new Array(ids.length).fill(0)))
  for (; rounds < 10; rounds++) {
    const sends = []
    views.forEach((v, i) => {
      for (const n of edges.get(ids[i])) sends.push([n, v.changesFor(n), ids[i]])
    })
    if (sends.every(([, claims]) => claims.length === 0)) break
    for (const [to, claims, from] of sends) views[ids.indexOf(to)].ingest(claims, from)
  }
  for (const v of views) assert.deepEqual(v.absent(), [])
  assert.ok(rounds <= 8, 'converged in ' + rounds + ' rounds')
  // Every neighbour sees no repeat once converged.
  for (const n of edges.get(ids[1])) assert.equal(views[1].changesFor(n).length, 0)
})

test('above 60 members everyone else counts as offline and claims stop spreading', () => {
  const keys = members(MAX_VIEW_MEMBERS + 1)
  const [me, other, third] = keys
  const otherHex = b4a.toString(other.publicKey, 'hex')
  const c = clock()
  const view = new PresenceView({ state: stateFor(me, keys), identity: me, now: c.now })
  assert.equal(view.fallback, true)
  const theirs = new PresenceView({ state: stateFor(other, keys), identity: other, now: c.now })
  view.ingest([theirs.own(new Array(keys.length).fill(0))], otherHex)
  assert.equal(view.isOnline(otherHex), false)
  assert.equal(view.absent().length, keys.length - 1)
  view.own(new Array(keys.length).fill(0))
  // Only our own claim goes to a neighbour, never a forwarded one.
  const out = view.changesFor(b4a.toString(third.publicKey, 'hex'))
  assert.deepEqual(out.map(cl => b4a.toString(cl.identity, 'hex')), [b4a.toString(me.publicKey, 'hex')])
})

test('neighbour picks: everyone in small groups, admin plus 7 in large ones', () => {
  const ids = members(20).map(k => b4a.toString(k.publicKey, 'hex'))
  const small = new NeighbourPolicy({ self: ids[1], admin: () => ids[0], members: () => ids.slice(0, 9) })
  assert.equal(small.capped, false)
  assert.equal(small.picks().size, 8)
  assert.equal(small.shouldKeep(ids[5], false, 30), true)

  const big = new NeighbourPolicy({ self: ids[1], admin: () => ids[0], members: () => ids })
  assert.equal(big.capped, true)
  const picks = big.picks()
  assert.equal(picks.size, 8)
  assert.ok(picks.has(ids[0]))
  assert.ok(!picks.has(ids[1]))
  const notPicked = ids.find(id => id !== ids[1] && !picks.has(id))
  assert.equal(big.shouldKeep(notPicked, null, 3), true) // undecided until their picks arrive
  assert.equal(big.shouldKeep(notPicked, false, 3), false)
  assert.equal(big.shouldKeep(notPicked, true, 3), true)
  assert.equal(big.shouldKeep(notPicked, true, 25), false) // over the hard cap

  const admin = new NeighbourPolicy({ self: ids[0], admin: () => ids[0], members: () => ids })
  assert.equal(admin.shouldKeep(ids[19], false, 99), true)

  let changed = false
  for (let i = 0; i < 10 && !changed; i++) {
    big.redraw()
    changed = [...big.picks()].some(id => !picks.has(id))
  }
  assert.ok(changed, 'a re-draw changes the picks')
})

test('a removed member\'s frames are ignored during its grace window', () => {
  const keys = members(3)
  const [me, other, gone] = keys
  const hexOf = (k) => b4a.toString(k.publicKey, 'hex')
  const state = stateFor(me, keys)
  const c = clock()
  const view = new PresenceView({ state, identity: me, now: c.now })
  const session = new ConversationSession({ state, view, identity: me, createSwarm: null, lengths: () => [], now: c.now })
  const frames = []
  session.on('frame', (f) => frames.push(f.name))
  const peerOf = (k) => ({ identity: hexOf(k) })
  const goneP = peerOf(gone)
  const otherP = peerOf(other)
  session.peers.set(goneP.identity, goneP)
  session.peers.set(otherP.identity, otherP)
  session._onMessage(goneP, 'app', { type: 'x', payload: b4a.alloc(0) })
  state.removeMember(hexOf(gone))
  session._onMessage(goneP, 'app', { type: 'x', payload: b4a.alloc(0) })
  session._onMessage(goneP, 'pushCap', { token: b4a.alloc(4), expiresAt: NOW + 1 })
  session._onMessage(otherP, 'app', { type: 'x', payload: b4a.alloc(0) })
  assert.deepEqual(frames, ['app', 'app'])
})

test('SR L2: the first claim that fails verification closes the sender\'s channel', () => {
  const keys = members(4)
  const [me, liar, victim, other] = keys
  const hexOf = (k) => b4a.toString(k.publicKey, 'hex')
  const state = stateFor(me, keys)
  const c = clock()
  const view = new PresenceView({ state, identity: me, now: c.now })
  const timers = { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {} }
  const session = new ConversationSession({ state, view, identity: me, createSwarm: null, lengths: () => [0, 0, 0, 0], now: c.now, timers })
  let destroyed = 0
  const liarP = { identity: hexOf(liar), destroy: () => { destroyed++ } }
  session.peers.set(liarP.identity, liarP)
  const forged = signClaim(liar, { ctx: state.ctx, ts: NOW, rosterHash: view.rosterHash, lengths: [9, 9, 9, 9] })
  forged.identity = victim.publicKey
  const honest = new PresenceView({ state: stateFor(other, keys), identity: other, now: c.now }).own([0, 0, 0, 0])
  // One bad signature and the rest of the frame is not even checked.
  session._onMessage(liarP, 'claims', [forged, honest])
  assert.equal(destroyed, 1)
  assert.equal(view.isOnline(hexOf(other)), false)
  assert.equal(view.isOnline(hexOf(victim)), false)
  // Valid claims from an honest peer are taken as before.
  const otherP = { identity: hexOf(other), destroy: () => { destroyed++ } }
  session.peers.set(otherP.identity, otherP)
  session._onMessage(otherP, 'claims', [honest])
  assert.equal(destroyed, 1)
  assert.equal(view.isOnline(hexOf(other)), true)
})

test('reached, second condition: online, and a member its own claim names as a neighbour holds the block', () => {
  const keys = members(4)
  const [me, writer, recipient, holder] = keys
  const hexOf = (k) => b4a.toString(k.publicKey, 'hex')
  const c = clock()
  const view = new PresenceView({ state: stateFor(me, keys), identity: me, now: c.now })
  const order = view.state.order
  const lengthsWith = (n) => order.map(id => id === hexOf(writer) ? n : 0)
  const claimOf = (k, n, connected) => new PresenceView({ state: stateFor(k, keys), identity: k, now: c.now }).own(lengthsWith(n), connected.map(hexOf))

  // The holder has 5 blocks of the writer's core; the recipient has none yet.
  view.ingest([claimOf(holder, 5, [])], hexOf(holder))
  view.ingest([claimOf(recipient, 0, [])], hexOf(recipient))
  assert.equal(view.reached(hexOf(recipient), hexOf(writer), 5), false, 'not connected to any holder')

  // Its own claim now says it is connected to the holder.
  c.t += 1
  view.ingest([claimOf(recipient, 0, [holder])], hexOf(recipient))
  assert.ok(view.reached(hexOf(recipient), hexOf(writer), 5))
  assert.equal(view.holds(hexOf(recipient), hexOf(writer), 5), false, 'reached is not Delivered')
  assert.equal(view.reached(hexOf(recipient), hexOf(writer), 6), false, 'the holder has only 5')

  // The holder saying it is connected to the recipient doesn't count: only
  // the recipient names its neighbours.
  c.t += 1
  view.ingest([claimOf(recipient, 0, [])], hexOf(recipient))
  view.ingest([claimOf(holder, 5, [recipient])], hexOf(holder))
  assert.equal(view.reached(hexOf(recipient), hexOf(writer), 5), false)

  // Connected to the writer itself is enough while the writer is online.
  c.t += 1
  view.ingest([claimOf(recipient, 0, [writer])], hexOf(recipient))
  assert.equal(view.reached(hexOf(recipient), hexOf(writer), 5), false, 'the writer is not online in our view')
  view.ingest([claimOf(writer, 5, [])], hexOf(writer))
  assert.ok(view.reached(hexOf(recipient), hexOf(writer), 5))

  // Once the recipient's claim is older than 30 s it is offline: not reached.
  c.t += 31 * 1000
  assert.equal(view.reached(hexOf(recipient), hexOf(writer), 5), false)
})

test('the neighbour bitmap is signed: flipping a bit breaks the claim', () => {
  const keys = members(9)
  const [a] = keys
  const view = new PresenceView({ state: stateFor(a, keys), identity: a, now: () => NOW })
  const claim = view.own(new Array(9).fill(0), [b4a.toString(keys[8].publicKey, 'hex')])
  assert.equal(claim.neighbours.byteLength, 2)
  assert.ok(verifyClaim(claim, view.state.ctx))
  const flipped = b4a.from(claim.neighbours)
  flipped[0] ^= 0x40
  assert.ok(!verifyClaim({ ...claim, neighbours: flipped }, view.state.ctx))
  const trailing = b4a.from(claim.neighbours)
  trailing[1] |= 0x01 // beyond the 9 members
  assert.ok(!verifyClaim({ ...claim, neighbours: trailing }, view.state.ctx))
})
