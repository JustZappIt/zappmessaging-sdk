'use strict'

/**
 * SR H5 point 2: the operator raises the proof-of-work bits with server
 * config alone. A stamp refused for too few bits comes back 403 with the
 * server's `powBits`; the client stamps once more at those bits (at most
 * MAX_RAISE above its own), sends again, and starts later stamps there.
 * Against the real blind peer and the real mailbox, with their clocks
 * (bp.clock, the mailbox's) and the clients' clocks on the same real time.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const hold = require('../lib/v3/hold')
const pow = require('../lib/v3/pow')
const { SealedMailbox } = require('../lib/v3/mailbox')
const { PowBits, MAX_RAISE } = require('../lib/v3/pow-bits')
const { BlindPeerClient } = require('../lib/v3/blind-peer-client')
const { Delivery } = require('../lib/v3/delivery')
const { MemoryKV } = require('../lib/v3/memory-kv')
const { Messenger } = require('../lib/v3/messenger')
const { corePost } = require('../lib/browser/http')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { startMailbox } = require('./helpers/mailbox-server')
const { writerCore, signed } = require('./helpers/blind-api-fixtures')

const HOLD = 'v3/blind/hold'
const BASE = 4 // the clients' own bits here, as the servers' default in these helpers
const hex = b => b4a.toString(b, 'hex')
const token = () => crypto.randomBytes(32)

/** A hold stamp seam at BASE that records the `bits` it is asked for. */
function holdStamp ({ obey = true } = {}) {
  const asked = []
  const stamp = (h, opts) => {
    asked.push(opts ? opts.bits : null)
    return pow.stampHold(h, { bits: obey && opts ? opts.bits : BASE })
  }
  return { stamp, asked }
}

function holdClient (bp, opts) {
  const s = holdStamp(opts)
  const client = new BlindPeerClient({ ...bp.transport(), stamp: s.stamp, powBits: BASE })
  return { client, asked: s.asked }
}

const holdsOf = (bp, core) => bp.requests.filter(r => r.route === HOLD && r.request && r.request.core === core).map(r => [r.status, r.request.pow.bits, r.body && r.body.powBits])

test('hold: the blind peer raises its bits; the client re-stamps once at them, and later holds start there', async t => {
  const bp = await startRealBlindPeer(t, { api: { powBits: BASE } })
  const { client, asked } = holdClient(bp)
  const w1 = await writerCore(t, 1)
  await client.hold(await signed(bp, w1.core, { tokens: [token()], pow: false }))
  assert.deepEqual(asked, [null], 'at its own bits while the server asks for no more')

  bp.api.config.powBits = BASE + 3 // the operator raises BLIND_API_POW_BITS
  const w2 = await writerCore(t, 1)
  assert.deepEqual(await client.hold(await signed(bp, w2.core, { tokens: [token()], pow: false })), { ok: true })
  assert.deepEqual(asked, [null, null, BASE + 3])
  assert.deepEqual(holdsOf(bp, w2.key), [[403, BASE, BASE + 3], [200, BASE + 3, undefined]])

  // Remembered for this blind peer: the next hold is stamped at the raise first time.
  const w3 = await writerCore(t, 1)
  await client.hold(await signed(bp, w3.core, { tokens: [token()], pow: false }))
  assert.deepEqual(asked.slice(3), [BASE + 3])
  assert.deepEqual(holdsOf(bp, w3.key), [[200, BASE + 3, undefined]])
})

test('hold: past the cap the refusal is an ordinary one, with no re-stamp', async t => {
  const bp = await startRealBlindPeer(t, { api: { powBits: BASE + MAX_RAISE + 1 } })
  const { client, asked } = holdClient(bp)
  const w = await writerCore(t, 1)
  await assert.rejects(client.hold(await signed(bp, w.core, { tokens: [token()], pow: false })),
    err => err.status === 403 && BlindPeerClient.refused(err) && /too weak/.test(err.message))
  assert.deepEqual(asked, [null])
  assert.deepEqual(holdsOf(bp, w.key), [[403, BASE, BASE + MAX_RAISE + 1]])
  assert.equal(client._bits.bits, BASE, 'nothing kept')

  // At the cap it follows.
  bp.api.config.powBits = BASE + MAX_RAISE
  await client.hold(await signed(bp, w.core, { tokens: [token()], pow: false }))
  assert.deepEqual(asked, [null, null, BASE + MAX_RAISE])
})

test('hold: no loop: a second refusal is final, each hold stamps at most twice', async t => {
  const bp = await startRealBlindPeer(t, { api: { powBits: BASE + 2 } })
  // A stamp seam that ignores the bits it is asked for (an old web build).
  const { client, asked } = holdClient(bp, { obey: false })
  const w = await writerCore(t, 1)
  for (let i = 0; i < 3; i++) {
    await assert.rejects(client.hold(await signed(bp, w.core, { tokens: [token()], pow: false })), err => err.status === 403)
  }
  assert.deepEqual(asked, [null, BASE + 2, BASE + 2, BASE + 2])
  assert.equal(holdsOf(bp, w.key).length, 4, 'one try and one re-stamp; then, from the kept bits, one try each')
  assert.ok(holdsOf(bp, w.key).every(([status]) => status === 403))
})

test('hold: a release is never stamped, even at raised bits (the server purges it before any proof of work)', async t => {
  const bp = await startRealBlindPeer(t, { api: { powBits: BASE + 2 } })
  const { client, asked } = holdClient(bp)
  const w = await writerCore(t, 1)
  await client.hold(await signed(bp, w.core, { tokens: [token()], pow: false }))
  assert.deepEqual(asked, [null, BASE + 2])
  assert.ok(await bp.api.state.get('h', w.key))
  const release = await signed(bp, w.core, { tokens: [], budget: 0, pow: false, seq: bp.clock.now() + 1 })
  assert.deepEqual(await client.hold(release), { ok: true, purged: true })
  assert.deepEqual(asked, [null, BASE + 2], 'no stamp for the release')
  const sent = bp.requests.filter(r => r.route === HOLD && r.request && r.request.core === w.key)
  assert.deepEqual(sent.map(r => [r.status, 'pow' in r.request]), [[403, true], [200, true], [200, false]])
  assert.equal(await bp.api.state.get('h', w.key), null)
})

test('hold: a blind peer asking for fewer bits never lowers the client', async t => {
  const bits = new PowBits(18)
  const refusal = (powBits) => Object.assign(new Error('pow: too weak'), { status: 403, body: { error: 'pow: too weak', powBits } })
  assert.equal(bits.raise(refusal(16), 18), 0)
  assert.equal(bits.raise(refusal(18), 18), 0)
  assert.equal(bits.bits, 18)
  assert.equal(bits.raise(refusal(20), 18), 20)
  assert.equal(bits.raise(refusal(19), 20), 0)
  assert.equal(bits.raise(refusal(19), 18), 19, 'a stamp from before the raise re-stamps at what was asked')
  assert.equal(bits.bits, 20, 'and the kept bits stay at the higher')
  assert.equal(bits.raise(refusal(18 + MAX_RAISE + 1), 20), 0)
  assert.equal(bits.raise({ status: 429, body: { powBits: 21 } }, 20), 0, 'only a 403')
  assert.equal(bits.raise(Object.assign(new Error('x'), { status: 403 }), 20), 0, 'only with powBits')
  assert.equal(new PowBits(pow.MAX_BITS - 1).max, pow.MAX_BITS)

  // Against the real server: the client stamps at its own bits, which a
  // server at fewer accepts (it accepts any stamp at or above its bits).
  const bp = await startRealBlindPeer(t, { api: { powBits: 2 } })
  const { client, asked } = holdClient(bp)
  const w = await writerCore(t, 1)
  await client.hold(await signed(bp, w.core, { tokens: [token()], pow: false }))
  assert.deepEqual(asked, [null])
  assert.deepEqual(holdsOf(bp, w.key), [[200, BASE, undefined]])
})

test('hold: delivery registers a hold through one re-stamp, not as a failure', async t => {
  const bp = await startRealBlindPeer(t, { api: { powBits: BASE + 2 } })
  const w = await writerCore(t, 1)
  const self = crypto.keyPair()
  const recipient = hex(crypto.keyPair().publicKey)
  const state = { id: 'c', members: new Map([[hex(self.publicKey), { current: { key: w.key } }]]) }
  const warnings = []
  const messenger = {
    self: hex(self.publicKey),
    identity: self,
    emit: (name, e) => { if (name === 'warning') warnings.push(e) },
    states: new Map([['c', state]]),
    views: new Map(),
    sessions: new Map(),
    sync: { entry: () => ({ key: w.key, core: w.core }) }
  }
  const { client, asked } = holdClient(bp)
  const delivery = new Delivery({ messenger, client, kv: new MemoryKV(), now: () => bp.clock.now(), timers: { setTimeout, clearTimeout, setInterval, clearInterval } })
  delivery._upload = async () => {}
  const rec = { conv: 'c', core: w.key, length: 1, need: { [recipient]: 1 }, known: {}, sticky: [], pending: [recipient], registered: false, start: 0, lastSeq: 0, sent: 0, delivered: 0, checks: [], failures: 0, dirty: true }
  await delivery._evaluate(rec)
  assert.deepEqual(asked, [null, BASE + 2])
  assert.deepEqual(holdsOf(bp, w.key).map(([s]) => s), [403, 200])
  assert.deepEqual([rec.registered, rec.failures, rec.period], [true, 0, hold.holdPeriod(bp.clock.now())])
  assert.deepEqual(warnings, [])
  assert.ok(await bp.api.state.get('h', w.key))
})

/** A deposit stamp seam at `base` that records the `bits` it is asked for. */
function depositStamp (base, { obey = true } = {}) {
  const asked = []
  const stamp = (box, to, opts) => {
    asked.push(opts ? opts.bits : null)
    return pow.stampDeposit(box, to, { bits: obey && opts ? opts.bits : base })
  }
  return { stamp, asked }
}

const putsOf = (env) => env.calls.filter(c => c.path === '/v3/put').length

test('mailbox: the mailbox raises its bits; a deposit is re-stamped once over the HTTP seam, later ones start there', async t => {
  const env = await startMailbox(t, { config: { powBits: 2 } })
  const { stamp, asked } = depositStamp(2)
  const alice = crypto.keyPair()
  const bob = crypto.keyPair()
  const box = new SealedMailbox({ identity: alice, post: corePost(env.request), stamp, powBits: new PowBits(2) })
  await box.deposit(hex(bob.publicKey), { t: 'dm', n: 1 })
  assert.deepEqual(asked, [null])

  env.mailbox.config.powBits = 5 // the operator raises INVITE_MAILBOX_POW_BITS
  await box.deposit(hex(bob.publicKey), { t: 'dm', n: 2 })
  assert.deepEqual(asked, [null, null, 5])
  assert.equal(putsOf(env), 3)
  await box.deposit(hex(bob.publicKey), { t: 'dm', n: 3 })
  assert.deepEqual(asked.slice(3), [5], 'remembered for this mailbox')
  assert.equal(putsOf(env), 4)

  const reader = new SealedMailbox({ identity: bob, post: corePost(env.request) })
  assert.deepEqual((await reader.drain(async () => true)).map(e => e.payload.n).sort(), [1, 2, 3])
})

test('mailbox: the cap, no loop, and fewer bits never lower the client', async t => {
  const env = await startMailbox(t, { config: { powBits: 2 + MAX_RAISE + 1 } })
  const bob = hex(crypto.keyPair().publicKey)
  const capped = depositStamp(2)
  const a = new SealedMailbox({ identity: crypto.keyPair(), post: corePost(env.request), stamp: capped.stamp, powBits: new PowBits(2) })
  await assert.rejects(a.deposit(bob, { t: 'dm' }), err => err.status === 403 && err.body.powBits === 2 + MAX_RAISE + 1)
  assert.deepEqual(capped.asked, [null])
  assert.equal(putsOf(env), 1)

  env.mailbox.config.powBits = 4
  const deaf = depositStamp(2, { obey: false })
  const b = new SealedMailbox({ identity: crypto.keyPair(), post: corePost(env.request), stamp: deaf.stamp, powBits: new PowBits(2) })
  await assert.rejects(b.deposit(bob, { t: 'dm' }), err => err.status === 403)
  assert.deepEqual(deaf.asked, [null, 4])
  assert.equal(putsOf(env), 3, 'one re-stamp, then the refusal stands')

  env.mailbox.config.powBits = 1
  const c = depositStamp(2)
  const bits = new PowBits(2)
  await new SealedMailbox({ identity: crypto.keyPair(), post: corePost(env.request), stamp: c.stamp, powBits: bits }).deposit(bob, { t: 'dm' })
  assert.deepEqual([c.asked, bits.bits], [[null], 2])
})

test('mailbox: the messenger keeps one PowBits for its mailbox, from mailbox.powBits or DEPOSIT_BITS', async t => {
  const env = await startMailbox(t, { config: { powBits: 3 } })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-pow-bits-'))
  const store = new Corestore(dir)
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { stamp, asked } = depositStamp(1)
  const m = new Messenger({ identity: crypto.keyPair(), store, kv: new MemoryKV(), mailbox: { post: corePost(env.request), stamp, powBits: 1 } })
  const bob = hex(crypto.keyPair().publicKey)
  await m._deposit(bob, { t: 'dm', n: 1 })
  await m._deposit(bob, { t: 'dm', n: 2 })
  assert.deepEqual(asked, [null, 3, 3])
  assert.equal(m.mailbox.powBits.base, 1)
  const plain = new Messenger({ identity: crypto.keyPair(), store, kv: new MemoryKV(), mailbox: { post: corePost(env.request) } })
  assert.equal(plain.mailbox.powBits.base, pow.DEPOSIT_BITS)
})
