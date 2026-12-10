'use strict'

/**
 * M7: the sealed v3 mailbox on the real server (server/invite-mailbox.js),
 * reached through M5's HTTP seam under W7's route classes, with stamps from
 * pow.js. Also: 96 KB envelopes, idempotent deposits, delete on ack, signed
 * reads, CORS for the web origin only, and the phones' v1 mailbox unchanged.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const mb = require('../lib/v3/mailbox')
const pow = require('../lib/v3/pow')
const kdf = require('../lib/v3/kdf')
const { corePost } = require('../lib/browser/http')
const phone = require('../lib/invite-mailbox')
const { startMailbox, ORIGIN } = require('./helpers/mailbox-server')
const { createHarness, until, inbox } = require('./helpers/v3-harness')

const stamp4 = (box, to) => pow.stampDeposit(box, to, { bits: 4 })
const hexOf = (key) => b4a.toString(key, 'hex')
const tagOf = (key) => hexOf(kdf.mailboxRecipientTag(key))

function client (env, identity = hcrypto.keyPair(), stamp = stamp4) {
  return new mb.SealedMailbox({ identity, post: corePost(env.request), stamp })
}

/** A deposit body as the client builds it, for raw requests. */
async function depositBody (sender, recipient, payload = { t: 'dm' }, bits = 4) {
  const box = mb.sealEnvelope(sender, recipient.publicKey, payload)
  const to = tagOf(recipient.publicKey)
  return { v: 3, to, box: box.toString('base64'), pow: await pow.stampDeposit(box, to, { bits }) }
}

test('M7: a sealed invite goes through the seam under its route classes, opens, and is deleted on ack', async t => {
  const env = await startMailbox(t)
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  assert.equal(await client(env, alice).deposit(hexOf(bob.publicKey), { t: 'dm', hi: 1 }), true)

  const got = await client(env, bob).drain(async () => true)
  assert.equal(got.length, 1)
  assert.equal(got[0].sender, hexOf(alice.publicKey))
  assert.deepEqual(got[0].payload, { t: 'dm', hi: 1 })
  assert.deepEqual(await client(env, bob).drain(async () => true), [], 'deleted on ack')
  assert.deepEqual(env.calls.map(c => c.cls), ['mailbox-deposit', 'mailbox-read', 'mailbox-read', 'mailbox-read'])
  // Alice's own mailbox is a different file: nothing there.
  assert.deepEqual(await client(env, alice).drain(async () => true), [])
  // What's left on disk is the dedupe record, in the log: no box, no sender.
  const stats = env.mailbox.store.stats()
  assert.deepEqual([stats.files, stats.dedupe], [0, 1])
})

test('M7: a 96 KB envelope (a full group invite) is accepted; one byte more is refused before any work', async t => {
  const env = await startMailbox(t)
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  // box = 48 (seal) + 1 + 32 + 64 + payload; payload {"p":"…"} is 8 + n bytes.
  const n = mb.MAX_BOX_BYTES - 48 - 97 - 8
  const box = mb.sealEnvelope(alice, bob.publicKey, { p: 'x'.repeat(n) })
  assert.equal(box.byteLength, mb.MAX_BOX_BYTES)
  assert.ok(box.byteLength > 16 * 1024 * 5, 'well past the old 16 KB cap')
  assert.equal(await client(env, alice).deposit(hexOf(bob.publicKey), { p: 'x'.repeat(n) }), true)
  const got = await client(env, bob).drain(async () => true)
  assert.equal(got.length, 1)
  assert.equal(got[0].payload.p.length, n)

  const big = b4a.alloc(mb.MAX_BOX_BYTES + 1, 1)
  const res = await env.post('/v3/put', { v: 3, to: tagOf(bob.publicKey), box: big.toString('base64'), pow: { v: 1, bits: 4, nonces: [] } })
  assert.equal(res.status, 413)
  const huge = await env.post('/v3/put', null, { raw: JSON.stringify({ v: 3, pad: 'x'.repeat(200 * 1024) }) })
  assert.equal(huge.status, 413, 'a body past the route cap is cut off')
})

test('M7: deposits are idempotent: three identical sends store one entry, and a late retry after the ack stays deleted', async t => {
  const env = await startMailbox(t)
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const body = await depositBody(alice, bob)
  const ids = []
  for (let i = 0; i < 3; i++) {
    const res = await env.post('/v3/put', body, { origin: ORIGIN })
    assert.equal(res.status, 200)
    ids.push(res.json.id)
  }
  assert.equal(new Set(ids).size, 1)
  assert.match(ids[0], /^[0-9a-f]{32}$/)
  const got = await client(env, bob).drain(async () => true)
  assert.equal(got.length, 1)
  assert.equal(got[0].id, ids[0])

  const late = await env.post('/v3/put', body)
  assert.equal(late.status, 200)
  assert.equal(late.json.id, ids[0])
  assert.deepEqual(await client(env, bob).drain(async () => true), [], 'a retry after the ack is not delivered twice')
  // A new envelope with the same payload is a new deposit (sealing is randomised).
  await client(env, alice).deposit(hexOf(bob.publicKey), { t: 'dm' })
  assert.equal((await client(env, bob).drain(async () => true)).length, 1)
})

test('M7: proof of work is required, scaled by size, and bound to the recipient and the bytes', async t => {
  const env = await startMailbox(t, { config: { powBits: 10 } })
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const carol = hcrypto.keyPair()

  const none = await depositBody(alice, bob, { t: 'dm' }, 10)
  delete none.pow
  let res = await env.post('/v3/put', none)
  assert.equal(res.status, 403)
  assert.equal(res.json.powBits, 10)
  assert.match(res.json.error, /pow: missing/)

  res = await env.post('/v3/put', await depositBody(alice, bob, { t: 'dm' }, 4))
  assert.equal(res.status, 403)
  assert.match(res.json.error, /too weak/)

  // A 40 KB box needs two units; one isn't enough.
  const big = await depositBody(alice, bob, { p: 'y'.repeat(40 * 1024) }, 10)
  assert.equal(big.pow.nonces.length, 2)
  res = await env.post('/v3/put', { ...big, pow: { ...big.pow, nonces: big.pow.nonces.slice(0, 1) } })
  assert.equal(res.status, 403)
  assert.match(res.json.error, /unit count/)
  assert.equal((await env.post('/v3/put', big)).status, 200)

  // One stamp can't be sprayed: the same box and stamp under another tag, or
  // other bytes under the same stamp, fail (each unit has a 2^-10 chance of
  // passing by luck, so pick a stamp that doesn't).
  let ok
  for (let i = 0; i < 8; i++) {
    ok = await depositBody(alice, bob, { t: 'dm', i }, 10)
    try { pow.verifyDepositStamp(ok.pow, { to: tagOf(carol.publicKey), box: Buffer.from(ok.box, 'base64'), bits: 10 }) } catch (_) { break }
  }
  res = await env.post('/v3/put', { ...ok, to: tagOf(carol.publicKey) })
  assert.equal(res.status, 403)
  assert.match(res.json.error, /pow: invalid/)
  assert.equal((await env.post('/v3/put', ok)).status, 200)
  assert.equal(pow.depositUnits(1), 1)
  assert.equal(pow.depositUnits(pow.DEPOSIT_UNIT + 1), 2)
  assert.equal(pow.depositUnits(mb.MAX_BOX_BYTES), 3)
  // The web client's default stamp is what the server asks for by default.
  assert.equal(pow.DEPOSIT_BITS, require('../../server/mailbox/config').DEFAULTS.powBits)
})

test('M7: CORS answers the web origin on the v3 routes only; the phones\' routes are as before', async t => {
  const env = await startMailbox(t)
  const pre = await env.post('/v3/put', null, { method: 'OPTIONS', origin: ORIGIN })
  assert.equal(pre.status, 204)
  assert.equal(pre.headers.get('access-control-allow-origin'), ORIGIN)
  assert.equal(pre.headers.get('access-control-allow-methods'), 'POST')
  assert.equal(pre.headers.get('access-control-allow-headers'), 'content-type')
  assert.equal((await env.post('/v3/list', null, { method: 'OPTIONS', origin: 'https://evil.example' })).status, 403)
  assert.equal((await env.post('/v3/other', null, { method: 'OPTIONS', origin: ORIGIN })).status, 403)

  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const body = await depositBody(alice, bob)
  const refused = await env.post('/v3/put', body, { origin: 'https://evil.example' })
  assert.equal(refused.status, 403)
  assert.equal(refused.headers.get('access-control-allow-origin'), null)
  assert.deepEqual(await client(env, bob).drain(async () => true), [], 'a disallowed origin stores nothing')
  const ok = await env.post('/v3/put', body, { origin: ORIGIN })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN)
  // No Origin (mixFetch, curl): not a browser request; CORS doesn't apply.
  assert.equal((await env.post('/v3/put', body)).status, 200)

  // Phones: OPTIONS is 405, a foreign Origin is ignored, refusals are 400.
  assert.equal((await env.post('/put', null, { method: 'OPTIONS', origin: ORIGIN })).status, 405)
  assert.equal((await env.post('/put', {}, { origin: 'https://evil.example' })).status, 400)
  assert.equal((await env.post('/nope', {})).status, 404)
})

test('M7: signed reads: another key, a stale or tampered request, and a fourth identical copy are refused', async t => {
  const env = await startMailbox(t)
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  await client(env, alice).deposit(hexOf(bob.publicKey), { t: 'dm' })
  const now = Date.now()

  // Alice signs a request naming Bob: refused, and Bob's box is untouched.
  const forged = { ...mb.createAuthRequest(alice, 'list', [], now), identity: hexOf(bob.publicKey) }
  assert.equal((await env.post('/v3/list', forged)).status, 403)
  assert.equal((await env.post('/v3/list', mb.createAuthRequest(bob, 'list', [], now - 6 * 60 * 1000))).status, 403)
  const ack = mb.createAuthRequest(bob, 'ack', ['ab'.repeat(16)], now)
  assert.equal((await env.post('/v3/ack', { ...ack, ids: ['cd'.repeat(16)] })).status, 403)
  assert.equal((await env.post('/v3/list', ack)).status, 400, 'an ack is not a list')
  assert.equal((await env.post('/v3/list', { ...mb.createAuthRequest(bob, 'list', [], now), ids: ['x'] })).status, 400)

  // W7 may send the same signed request three times; a fourth is a replay.
  const list = mb.createAuthRequest(bob, 'list', [], now)
  for (let i = 0; i < 3; i++) {
    const res = await env.post('/v3/list', list)
    assert.equal(res.status, 200)
    assert.equal(res.json.entries.length, 1)
  }
  assert.equal((await env.post('/v3/list', list)).status, 403)
  assert.equal((await client(env, bob).drain(async () => true)).length, 1, 'fresh requests still work')
})

test('M7: reads are rate limited per identity, not for everyone', async t => {
  const env = await startMailbox(t, { config: { readsPerIdentityPerMinute: 3 } })
  const bob = hcrypto.keyPair()
  const carol = hcrypto.keyPair()
  for (let i = 0; i < 3; i++) assert.equal((await env.post('/v3/list', mb.createAuthRequest(bob, 'list'))).status, 200)
  const limited = await env.post('/v3/list', mb.createAuthRequest(bob, 'list'))
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '60')
  assert.equal((await env.post('/v3/list', mb.createAuthRequest(carol, 'list'))).status, 200)
})

test('M7: two web messengers make first contact through the real mailbox, DM and group', async t => {
  const env = await startMailbox(t)
  const h = await createHarness()
  t.after(() => h.teardown())
  const mailbox = { post: corePost(env.request), stamp: stamp4 }
  const a = await h.createPeer({ mailbox })
  const b = await h.createPeer({ mailbox })
  const c = await h.createPeer({ mailbox })
  const conv = await a.messenger.startDirect(b.hex)
  await a.messenger.online.open(conv)
  await b.messenger.drainMailbox()
  await b.messenger.online.open(conv)
  await a.messenger.drainMailbox()
  await until(() => a.messenger.session(conv)?.peers.has(b.hex) && b.messenger.session(conv)?.peers.has(a.hex), { what: 'DM', timeout: 30000 })
  const bIn = inbox(b.messenger)
  await a.messenger.send(conv, { text: 'hi' })
  await until(() => bIn.length === 1, { what: 'message' })

  const group = await a.messenger.createGroup({ name: 'g', members: [b.hex, c.hex] })
  await b.messenger.drainMailbox()
  await c.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  assert.ok(c.messenger.conversation(group), 'the invitee has the group')
  assert.deepEqual([...a.messenger.conversation(group).order].sort(), [a.hex, b.hex, c.hex].sort(), 'the owner admitted both')
  assert.ok(env.calls.every(call => ['mailbox-deposit', 'mailbox-read'].includes(call.cls)))
  assert.ok(env.mailbox.metrics().counters['v3.stored'] >= 4)
})

test('M7: phones keep their v1 mailbox: HTTPS and Protomux, 16 KB envelopes, signed list/ack, separate from v3', async t => {
  const env = await startMailbox(t)
  const sender = hcrypto.keyPair()
  const recipient = hcrypto.keyPair()
  const rHex = hexOf(recipient.publicKey)
  const postJson = async (url, body) => {
    const res = await fetch(env.base + new URL(url).pathname.replace(/^\/zapp-invite/, ''), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }
  const https = op => phone.throughHttps('https://blind.example/zapp-invite', recipient, op, { postJson })
  const httpsAs = (kp, op) => phone.throughHttps('https://blind.example/zapp-invite', kp, op, { postJson })

  // The largest invite a phone sends: just under its 16 KB cap.
  const padding = 'x'.repeat(phone.MAX_ENVELOPE_BYTES / 2 - 300)
  await httpsAs(sender, req => phone.putInvite(req, sender, rHex, { type: 'group_invite', padding }))
  // Over Protomux on the blind peer's Noise connection, as phones on UDP do.
  const dht = env.network.dht(sender)
  await phone.throughDht(dht, sender, env.keyPair.publicKey, null, req => phone.putInvite(req, sender, rHex, { type: 'direct_invite' }))

  // A v3 deposit to the same person lands in their v3 box, not the phones'.
  await client(env).deposit(rHex, { t: 'dm' })
  const got = await https(req => phone.drainInvites(req, recipient, async () => true))
  assert.equal(got.length, 2)
  assert.deepEqual(got.map(e => e.invite.type).sort(), ['direct_invite', 'group_invite'])
  assert.deepEqual(await https(req => phone.drainInvites(req, recipient, async () => true)), [], 'acked over HTTPS')
  assert.equal((await client(env, recipient).drain(async () => true)).length, 1, 'the v3 entry is still there')

  // A v1 request replayed is refused, as before (phones never repeat one).
  const auth = phone.createAuthRequest('list', recipient, [])
  assert.equal((await env.post('/list', auth)).status, 200)
  assert.equal((await env.post('/list', auth)).status, 400)
  // Over Protomux, list/ack need no signature: the connection is the identity.
  await httpsAs(sender, req => phone.putInvite(req, sender, rHex, { type: 'direct_invite' }))
  const viaDht = await phone.throughDht(env.network.dht(recipient), recipient, env.keyPair.publicKey, null, req => phone.drainInvites(req, recipient, async () => true))
  assert.equal(viaDht.length, 1)
})

test('signed reads dated ahead stay replays for as long as their ts passes, v1 and v3', async t => {
  const env = await startMailbox(t)
  const bob = hcrypto.keyPair()
  const MIN = 60 * 1000

  // v3: up to five minutes ahead is fresh, so the request stays valid for up
  // to ten minutes after the server first sees it.
  const ahead = mb.createAuthRequest(bob, 'list', [], env.clock.now() + 4 * MIN)
  assert.equal((await env.post('/v3/list', ahead)).status, 200)
  env.clock.offset += 6 * MIN
  assert.equal((await env.post('/v3/list', ahead)).status, 200, 'second copy, inside its ts window')
  assert.equal((await env.post('/v3/list', ahead)).status, 200, 'third copy')
  assert.equal((await env.post('/v3/list', ahead)).status, 403, 'a fourth copy is still a replay')

  // v1, on a mailbox of its own: the phones' client stamps Date.now(), so
  // the server's clock runs behind to see it four minutes ahead. Phones
  // never repeat a request.
  const v1 = await startMailbox(t)
  v1.clock.offset = -4 * MIN
  const auth = phone.createAuthRequest('list', bob, [])
  assert.equal((await v1.post('/list', auth)).status, 200)
  v1.clock.offset += 6 * MIN
  assert.equal((await v1.post('/list', auth)).status, 400, 'still a replay')
})
