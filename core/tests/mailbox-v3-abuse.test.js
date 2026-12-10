'use strict'

/**
 * M7, plan (g) and (b3): the mailbox under abuse. One flooder can fill
 * neither a victim's mailbox nor the disk; the disk budget evicts the
 * largest recent depositors' newest entries, never older mail; deposits per
 * source per day are capped; the daily sweep removes entries and their
 * dedupe records 30 days after deposit; state survives a restart; memory is
 * bounded; malformed input never takes the server down; logs carry nothing
 * identifying.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const mb = require('../lib/v3/mailbox')
const pow = require('../lib/v3/pow')
const kdf = require('../lib/v3/kdf')
const { MailboxStore, BLOCK } = require('../../server/mailbox/store')
const { NonceTable } = require('../../server/mailbox/nonces')
const { DAY } = require('../../server/mailbox/config')
const { startMailbox, ORIGIN } = require('./helpers/mailbox-server')
const { sourceAddress, sourceGroup, hashSource } = require('../../server/mailbox/http')
const phone = require('../lib/invite-mailbox')

const tag = () => b4a.toString(hcrypto.randomBytes(32), 'hex')
const box = (n = 300) => hcrypto.randomBytes(n)

function store (t, opts = {}) {
  const directory = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-mailbox-abuse-')), 'mailbox')
  t.after(() => fs.rmSync(path.dirname(directory), { recursive: true, force: true }))
  const clock = { offset: 0 }
  const s = new MailboxStore({ directory, now: () => Date.now() + clock.offset, ...opts })
  s.clock = clock
  return s
}

const count = (s, t) => s.listV3(t, 1 << 20).entries.length

test('M7 (g) flood: a source spraying many recipients never evicts others\' mail; it fills only what it can push itself out of', async t => {
  // Room for 30 one-block files.
  const s = store(t, { v3DiskBudgetBytes: 30 * BLOCK })
  const victims = []
  for (let i = 0; i < 5; i++) {
    const v = tag()
    s.putV3(v, box(), 'legit-' + i)
    victims.push(v)
  }
  // The flood: one source, a new recipient each time, until it is refused.
  let stored = 0
  let refused = 0
  for (let i = 0; i < 100; i++) {
    try {
      s.putV3(tag(), box(), 'flooder')
      stored++
    } catch (err) {
      assert.equal(err.code, 'full')
      refused++
    }
  }
  assert.equal(stored, 25, 'it fills the free space')
  assert.equal(refused, 75, 'then the largest depositor can only be refused')
  for (const v of victims) assert.equal(count(s, v), 1, 'every earlier entry survives')
  assert.ok(s.total <= 30 * BLOCK)

  // A newcomer still gets in: the flooder's newest entry makes room.
  const late = tag()
  s.putV3(late, box(), 'newcomer')
  assert.equal(count(s, late), 1)
  assert.equal(s.stats().evicted, 1)
  // And the flooder can't push the newcomer (or anyone smaller) out.
  assert.throws(() => s.putV3(tag(), box(), 'flooder'), /is full/)
  assert.equal(count(s, late), 1)
  for (const v of victims) assert.equal(count(s, v), 1)
})

test('H4 restart: what was stored before a restart ranks by day, so a flood present at the restart goes first and an earlier day\'s mail stays', async t => {
  const s = store(t, { v3DiskBudgetBytes: 8 * BLOCK })
  const friend = tag()
  s.putV3(friend, box(), 'friend')
  const flood = []
  for (let i = 0; i < 7; i++) {
    const to = tag()
    s.putV3(to, box(), 'flooder')
    flood.push(to)
  }
  // Only file times survive a restart: the friend's from three days ago,
  // the flood's from yesterday, a second apart.
  const file = to => path.join(s.directory, 'v3', to + '.json')
  const ago = ms => new Date(Date.now() - ms)
  fs.utimesSync(file(friend), ago(3 * DAY), ago(3 * DAY))
  flood.forEach((to, i) => fs.utimesSync(file(to), ago(DAY - i * 1000), ago(DAY - i * 1000)))

  const again = new MailboxStore({ directory: s.directory, v3DiskBudgetBytes: 8 * BLOCK })
  assert.equal(again.total, 8 * BLOCK, 'the disk charge is rebuilt from file sizes')
  for (let i = 0; i < 6; i++) again.putV3(tag(), box(), 'newcomer-' + i)
  assert.deepEqual(flood.map(to => count(again, to)), [1, 0, 0, 0, 0, 0, 0], 'the flood\'s day goes, newest first')
  assert.equal(count(again, friend), 1, 'an earlier, smaller day is untouched')
  assert.equal(again.stats().evicted, 6)
  // A depositor no smaller than any day, and larger than every source, is refused.
  assert.throws(() => again.putV3(tag(), box(BLOCK + 1), 'big'), /is full/)
  assert.equal(count(again, friend), 1)
  assert.equal(count(again, flood[0]), 1)
})

test('H4 restart: entries from before a restart are evicted for the disk only, never to free bookkeeping', async t => {
  const s = store(t)
  const before = []
  for (let i = 0; i < 3; i++) {
    const to = tag()
    s.putV3(to, box(), 'flooder')
    before.push(to)
  }
  const again = new MailboxStore({ directory: s.directory, maxRecent: 2 })
  again.putV3(tag(), box(), 'a')
  again.putV3(tag(), box(), 'b')
  // The bookkeeping is full, the disk is not, and no source is larger.
  assert.throws(() => again.putV3(tag(), box(), 'c'), /is full/)
  for (const to of before) assert.equal(count(again, to), 1)
  assert.equal(again.stats().evicted, 0)
})

test('M7 (g), owner decision on H4: an entry older than 24 h stays evictable by a smaller depositor, even after the hourly prune', async t => {
  const s = store(t, { v3DiskBudgetBytes: 2 * BLOCK })
  const old = tag()
  s.putV3(old, box(1000), 'flooder')
  s.clock.offset += DAY + 1000
  const today = tag()
  s.putV3(today, box(1000), 'flooder')
  s.prune()
  // Full. A newcomer pushes out the flooder's newest entry, the next smaller
  // depositor its day-old one.
  const late = tag()
  s.putV3(late, box(), 'newcomer')
  assert.equal(count(s, today), 0)
  const later = tag()
  s.putV3(later, box(), 'another')
  assert.equal(count(s, old), 0, 'a day-old flood entry is evicted')
  // Nobody larger than a newcomer is left, so the next one is refused.
  assert.throws(() => s.putV3(tag(), box(), 'third'), /is full/)
  assert.equal(count(s, late), 1)
  assert.equal(count(s, later), 1)
})

test('H4: a 25-hour-old and a 29-day-old flood are evictable by a smaller depositor', async t => {
  for (const age of [25 * 60 * 60 * 1000, 29 * DAY]) {
    const s = store(t, { v3DiskBudgetBytes: 10 * BLOCK })
    const friend = tag()
    s.putV3(friend, box(), 'friend')
    const flood = []
    for (let i = 0; i < 9; i++) {
      const to = tag()
      s.putV3(to, box(1000), 'flooder')
      flood.push(to)
    }
    assert.throws(() => s.putV3(tag(), box(1000), 'flooder'), /is full/, 'the store is full')
    s.clock.offset += age
    // The hourly prune and the daily sweep have run meanwhile.
    s.prune()
    await s.sweep()
    const late = []
    for (let i = 0; i < 5; i++) {
      const to = tag()
      s.putV3(to, box(), 'newcomer-' + i)
      late.push(to)
    }
    assert.equal(flood.filter(to => count(s, to) === 1).length, 4, 'five flood entries made room, newest first')
    assert.deepEqual(flood.slice(0, 4).map(to => count(s, to)), [1, 1, 1, 1])
    for (const to of late) assert.equal(count(s, to), 1)
    assert.equal(count(s, friend), 1, 'the friend\'s mail is untouched')
    assert.equal(s.stats().evicted, 5)
  }
})

test('H4: the depositor bookkeeping is bounded; a flood that fills it is evicted like a disk flood, never forgotten', async t => {
  const s = store(t, { maxRecent: 10 })
  const friend = tag()
  s.putV3(friend, box(), 'friend')
  const flood = []
  for (let i = 0; i < 9; i++) {
    const to = tag()
    s.putV3(to, box(1000), 'flooder')
    flood.push(to)
  }
  // The disk has room, but the bookkeeping is full and nobody is larger.
  assert.throws(() => s.putV3(tag(), box(1000), 'flooder'), /is full/)
  assert.equal(s.recent.size, 10)
  // Smaller depositors push the flood out, down to its oldest entry.
  for (let i = 0; i < 8; i++) s.putV3(tag(), box(), 'newcomer-' + i)
  assert.equal(flood.filter(to => count(s, to) === 1).length, 1)
  assert.equal(count(s, flood[0]), 1)
  s.putV3(tag(), box(10), 'tiny')
  assert.equal(count(s, flood[0]), 0, 'the oldest flood entry is still evictable')
  assert.equal(count(s, friend), 1)
  assert.ok(s.recent.size <= 10)
  assert.ok(s.sourceBytes.size <= 10)
})

test('SR follow-up: phones\' v1 mail and the web\'s v3 mail have their own disk budgets; a v1 flood can\'t evict web invites', async t => {
  const s = store(t, { v1DiskBudgetBytes: 4 * BLOCK, v3DiskBudgetBytes: 4 * BLOCK })
  const v1Put = (into, source) => {
    const to = b4a.toString(hcrypto.keyPair().publicKey, 'hex')
    into.put(to, phone.encryptInvite({ type: 'direct_invite' }, hcrypto.keyPair(), to), null, source)
    return to
  }
  // Web invites all arrive from one Nym exit: the largest source.
  const web = []
  for (let i = 0; i < 3; i++) {
    const to = tag()
    s.putV3(to, box(1000), 'nym-exit')
    web.push(to)
  }
  // A v1 flood from many small sources fills the phones' share, then can
  // only be refused: no v1 source is larger, and the web's is out of reach.
  for (let i = 0; i < 4; i++) v1Put(s, 'phone-' + i)
  for (let i = 4; i < 8; i++) assert.throws(() => v1Put(s, 'phone-' + i), /is full/)
  for (const to of web) assert.equal(count(s, to), 1, 'every web invite stays')
  assert.equal(s.stats().evicted, 0)
  // The web's share still has room for the next web invite.
  const next = tag()
  s.putV3(next, box(1000), 'nym-exit')
  assert.equal(count(s, next), 1)
  assert.deepEqual([s.stats().diskBytesV1, s.stats().diskBytesV3], [4 * BLOCK, 4 * BLOCK])
  // And a v3 flood under pressure evicts within the web's share only.
  s.putV3(tag(), box(), 'newcomer')
  assert.equal(s.stats().evicted, 1)
  assert.equal(count(s, next), 0, 'the largest web source\'s newest entry made room')
  assert.equal(s.stats().diskBytesV1, 4 * BLOCK)

  // The depositor bookkeeping is split the same way.
  const few = store(t, { maxRecent: 3 })
  for (let i = 0; i < 3; i++) v1Put(few, 'phone-' + i)
  assert.throws(() => v1Put(few, 'phone-3'), /is full/)
  const invite = tag()
  few.putV3(invite, box(1000), 'nym-exit')
  assert.equal(count(few, invite), 1, 'a v1 flood of the bookkeeping doesn\'t refuse the web')
})

test('M7 (g) a full mailbox refuses and pushes nothing out: a few addresses can\'t delete a pending invite', async t => {
  const s = store(t, { maxPerRecipient: 10 })
  const victim = tag()
  // A real invite, through the shared Nym exit.
  const invite = s.putV3(victim, box(2000), 'nym-exit')
  // Small boxes from a few addresses, each holding less than the invite.
  for (let i = 0; i < 9; i++) s.putV3(victim, box(), 'attacker-' + (i % 3))
  for (const source of ['attacker-0', 'attacker-9', 'nym-exit']) {
    assert.throws(() => s.putV3(victim, box(), source), /recipient is full/)
  }
  const ids = s.listV3(victim, 1 << 20).entries.map(e => e.id)
  assert.equal(ids.length, 10)
  assert.ok(ids.includes(invite.id), 'the invite is still there')

  // The byte cap the same way: ten full group invites fill 1 MiB.
  const roomy = store(t)
  const big = tag()
  for (let i = 0; i < 10; i++) roomy.putV3(big, box(mb.MAX_BOX_BYTES), 'flooder')
  assert.throws(() => roomy.putV3(big, box(mb.MAX_BOX_BYTES), 'friend'), /byte quota/)
  assert.equal(roomy.listV3(big, 1 << 30).entries.length, 10)
})

test('M7 (g) deposits per source per day are capped per mailbox; others are unaffected; it refills', async t => {
  const env = await startMailbox(t, { config: { dailyDepositsPerRecipient: 3 } })
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const send = (source) => {
    const sealed = mb.sealEnvelope(alice, bob.publicKey, { t: 'dm' })
    const to = b4a.toString(kdf.mailboxRecipientTag(bob.publicKey), 'hex')
    return pow.stampDeposit(sealed, to, { bits: 4 }).then(stamp => env.post('/v3/put', { v: 3, to, box: sealed.toString('base64'), pow: stamp }, { source, origin: ORIGIN }))
  }
  for (let i = 0; i < 3; i++) assert.equal((await send('198.51.100.1')).status, 200)
  const capped = await send('198.51.100.1')
  assert.equal(capped.status, 429)
  assert.equal(capped.headers.get('retry-after'), '3600')
  assert.match(capped.json.error, /daily/)
  // Only the address the terminator saw counts: a client-supplied prefix doesn't.
  assert.equal((await send('10.0.0.9, 198.51.100.1')).status, 429)
  assert.equal((await send('198.51.100.2')).status, 200)
  // IPv6 counts per /64, so one host's addresses share one allowance.
  for (const a of ['2001:db8:1:2::1', '2001:db8:1:2::2', '2001:db8:1:2:ffff::3']) assert.equal((await send(a)).status, 200)
  assert.equal((await send('2001:db8:1:2:0:0:0:4')).status, 429)
  assert.equal((await send('2001:db8:1:3::1')).status, 200)
  env.clock.offset += DAY
  assert.equal((await send('198.51.100.1')).status, 200)
})

test('M7 sources: an IPv4 address, or an IPv6 /64', () => {
  assert.equal(sourceAddress('198.51.100.7'), '198.51.100.7')
  assert.equal(sourceAddress('::ffff:198.51.100.7'), '198.51.100.7')
  assert.equal(sourceAddress('2001:db8:a:b:c:d:e:f'), '2001:db8:a:b::/64')
  assert.equal(sourceAddress('2001:0db8:000a:000b::1'), '2001:db8:a:b::/64')
  assert.equal(sourceAddress('2001:db8::1'), '2001:db8:0:0::/64')
  assert.equal(sourceAddress('::1'), '0:0:0:0::/64')
  assert.equal(sourceAddress('fe80::1%en0'), 'fe80:0:0:0::/64')
  assert.equal(sourceAddress('not an address'), 'not an address')
})

test('SR follow-up sources: an IPv6 /64 is capped per day as itself and ranked in its /48; IPv4 is unchanged', () => {
  assert.equal(sourceGroup('2001:db8:a:b:c:d:e:f'), '2001:db8:a::/48')
  assert.equal(sourceGroup('2001:0db8:000a:ffff::1'), '2001:db8:a::/48')
  assert.equal(sourceGroup('::ffff:198.51.100.7'), '198.51.100.7')
  assert.equal(sourceGroup('198.51.100.7'), '198.51.100.7')
  const salt = Buffer.alloc(32, 7)
  const a = hashSource(salt, '2001:db8:a:1::1')
  const b = hashSource(salt, '2001:db8:a:2::1')
  assert.notEqual(a.id, b.id, 'two /64s are two sources')
  assert.equal(a.group, b.group, 'in one /48')
  assert.notEqual(a.group, hashSource(salt, '2001:db8:b:1::1').group)
  const v4 = hashSource(salt, '198.51.100.7')
  assert.equal(v4.group, v4.id)
  assert.notEqual(v4.id, hashSource(salt, '198.51.100.8').id)
})

test('SR follow-up: a flood spread over many IPv6 /64s of one /48 is one large source, over HTTPS and Protomux', async t => {
  const small = { type: 'direct_invite' }
  const invite = { type: 'group_invite', padding: 'x'.repeat(1000) }
  assert.ok(envelopeBytes(small) * 9 > envelopeBytes(invite), 'the spread holds more than one invite')
  for (const via of ['https', 'protomux']) {
    const env = await startMailbox(t, { config: { maxRecent: 10 } })
    const friend = await v1Deposit(env, via, '198.51.100.7', invite)
    assert.equal(friend.ok, true)
    // Nine /64s of one /48, each holding less than one honest invite, fill
    // the bookkeeping.
    for (let i = 1; i <= 9; i++) assert.equal((await v1Deposit(env, via, '2001:db8:1:' + i + '::1', small)).ok, true)
    // The /48 is the largest source: a tenth /64 can't push the friend out.
    assert.equal((await v1Deposit(env, via, '2001:db8:1:ff::1', small)).ok, false, via)
    // Anyone smaller than the /48 pushes it out instead.
    const late = await v1Deposit(env, via, '203.0.113.5', invite)
    assert.equal(late.ok, true, via)
    assert.equal(env.mailbox.store.list(friend.to).entries.length, 1, 'the friend\'s invite stays')
    assert.equal(env.mailbox.store.list(late.to).entries.length, 1)
    assert.equal(env.mailbox.store.stats().evicted, 1)
  }
})

/** A v1 deposit as a phone makes it, over HTTPS (from `host` as the terminator saw it) or Protomux. */
async function v1Deposit (env, via, host, invite) {
  const sender = hcrypto.keyPair()
  const to = b4a.toString(hcrypto.keyPair().publicKey, 'hex')
  if (via === 'https') {
    const res = await env.post('/put', { recipient: to, envelope: phone.encryptInvite(invite, sender, to) }, { source: host })
    return { to, ok: res.status === 200 }
  }
  const dht = env.network.dht(sender, { host })
  try {
    await phone.throughDht(dht, sender, env.keyPair.publicKey, null, req => phone.putInvite(req, sender, to, invite))
    return { to, ok: true }
  } catch (_) {
    return { to, ok: false }
  }
}

/** A phone's Protomux put, from `host`, as the shipped v1 client sends it. */
function phonePut (env, host, invite = { type: 'direct_invite' }) {
  const sender = hcrypto.keyPair()
  const to = b4a.toString(hcrypto.keyPair().publicKey, 'hex')
  const dht = env.network.dht(sender, { host })
  return phone.throughDht(dht, sender, env.keyPair.publicKey, null, req => phone.putInvite(req, sender, to, invite))
}

/** The server's refusal, as the phone's RPC client reports it. */
const refused = pattern => err => pattern.test(String(err.cause && err.cause.message))

function envelopeBytes (invite = { type: 'direct_invite' }) {
  const kp = hcrypto.keyPair()
  return Buffer.byteLength(phone.encryptInvite(invite, kp, b4a.toString(hcrypto.keyPair().publicKey, 'hex')))
}

test('M4: honest phones fit the Protomux put limits: one address sends 30 full-size group invites in a day', async t => {
  const env = await startMailbox(t)
  const invite = { type: 'group_invite', padding: 'x'.repeat(phone.MAX_ENVELOPE_BYTES / 2 - 300) }
  assert.ok(envelopeBytes(invite) > 15 * 1024, 'close to the 16 KB cap')
  for (let i = 0; i < 30; i++) assert.equal(await phonePut(env, '198.51.100.20', invite), true)
  assert.equal(env.mailbox.metrics().counters['v1.stored'], 30)
})

test('M4: the phones\' Protomux put has a daily byte cap per address (IPv6 per /64); others are unaffected and it refills', async t => {
  const n = envelopeBytes()
  const env = await startMailbox(t, { config: { protomuxDailyBytesPerSource: 3 * n + 10 } })
  for (let i = 0; i < 3; i++) await phonePut(env, '198.51.100.1')
  await assert.rejects(phonePut(env, '198.51.100.1'), refused(/daily bytes/))
  assert.equal(await phonePut(env, '198.51.100.2'), true, 'another address')
  for (const host of ['2001:db8:1:2::1', '2001:db8:1:2::2', '2001:db8:1:2:ffff::3']) await phonePut(env, host)
  await assert.rejects(phonePut(env, '2001:db8:1:2::4'), refused(/daily bytes/), 'one /64 is one source')
  assert.equal(await phonePut(env, '2001:db8:1:3::1'), true)
  // A sliding 24-hour window, estimated from two fixed ones: clear once both have passed.
  env.clock.offset += 2 * DAY
  assert.equal(env.mailbox.metrics().gauges['v1.putSources'], 4)
  // The hourly prune drops the hashed addresses the meter no longer needs.
  env.mailbox.prune()
  assert.equal(env.mailbox.metrics().gauges['v1.putSources'], 0)
  assert.equal(await phonePut(env, '198.51.100.1'), true, 'after the window')
  assert.equal(env.mailbox.metrics().counters['v1.putDaily'], 2)
})

test('M4: an aggregate ceiling over Protomux puts, which one address\'s flood can\'t spend past its own byte cap', async t => {
  const n = envelopeBytes()
  const env = await startMailbox(t, { config: { protomuxPutsPerMinute: 5, protomuxDailyBytesPerSource: 3 * n + 10 } })
  for (let i = 0; i < 3; i++) await phonePut(env, '203.0.113.1')
  // The flooder keeps going; each attempt is refused before the ceiling.
  for (let i = 0; i < 10; i++) await assert.rejects(phonePut(env, '203.0.113.1'), refused(/daily bytes/))
  assert.equal(await phonePut(env, '203.0.113.2'), true)
  assert.equal(await phonePut(env, '203.0.113.3'), true)
  await assert.rejects(phonePut(env, '203.0.113.4'), refused(/rate limited/))
  env.clock.offset += 60 * 1000
  assert.equal(await phonePut(env, '203.0.113.4'), true, 'the ceiling is per minute')
  const counters = env.mailbox.metrics().counters
  assert.equal(counters['v1.putLimited'], 1)
  assert.equal(counters['v1.putDaily'], 10)
  assert.equal(counters['v1.stored'], 6)
})

test('M7 the web routes have their own aggregate limit, so a web flood can\'t 429 the phones', async t => {
  const env = await startMailbox(t, { config: { maxHttpRequestsPerMinute: 3, maxV3RequestsPerMinute: 3 } })
  for (let i = 0; i < 3; i++) assert.equal((await env.post('/v3/list', {})).status, 400)
  assert.equal((await env.post('/v3/list', {})).status, 429)
  assert.equal((await env.post('/put', {})).status, 400, 'a phone is still answered')
})

test('M7 (b3) the daily sweep removes entries and dedupe records 30 days after deposit, on disk, unread', async t => {
  const s = store(t)
  const a = tag()
  const b = tag()
  s.putV3(a, box(), 'x')
  const { id } = s.putV3(b, box(), 'x')
  s.ackV3(b, [id])
  assert.deepEqual([s.stats().files, s.stats().dedupe], [1, 1], 'an acked box keeps its dedupe record, in the log')
  s.clock.offset += 29 * DAY
  assert.deepEqual(await s.sweep(), { files: 1, removed: 0 })
  assert.equal(s.stats().dedupe, 1)
  s.clock.offset += DAY + 1000
  assert.deepEqual(await s.sweep(), { files: 1, removed: 1 })
  assert.equal(s.total, 0)
  assert.deepEqual(fs.readdirSync(path.join(s.directory, 'v3')), [])
  assert.equal(s.stats().dedupe, 0)
  assert.equal(fs.existsSync(path.join(s.directory, 'acked-v3')), false)
  assert.equal(s.recent.size, 0)
  assert.equal(s.bySource.size, 0)
})

test('M7 (b3) the sweep runs at start and then on its timer', async t => {
  const env = await startMailbox(t)
  env.mailbox.store.putV3(tag(), box(), 'x')
  await env.mailbox.close()
  const { attachInviteMailbox } = require('../../server/invite-mailbox')
  const EventEmitter = require('events')
  const lines = []
  const m = attachInviteMailbox({ swarm: new EventEmitter() }, {
    directory: env.dir,
    sweepIntervalMs: 100,
    now: () => Date.now() + 31 * DAY,
    log: l => lines.push(l)
  })
  await new Promise(resolve => setTimeout(resolve, 350))
  await m.close()
  const sweeps = lines.filter(l => l.startsWith('invite mailbox sweep'))
  assert.ok(sweeps.length >= 2, 'at start, then on the timer: ' + sweeps.length)
  assert.equal(JSON.parse(sweeps[0].slice('invite mailbox sweep '.length)).removed, 1)
  assert.equal(m.store.total, 0)
})

test('M7 restart: entries, dedupe records and the disk charge survive', async t => {
  const env = await startMailbox(t)
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const sealed = mb.sealEnvelope(alice, bob.publicKey, { t: 'dm' })
  const to = b4a.toString(kdf.mailboxRecipientTag(bob.publicKey), 'hex')
  const body = { v: 3, to, box: sealed.toString('base64'), pow: await pow.stampDeposit(sealed, to, { bits: 4 }) }
  const first = await env.post('/v3/put', body)
  const kept = mb.sealEnvelope(alice, bob.publicKey, { t: 'kept' })
  await env.post('/v3/put', { v: 3, to, box: kept.toString('base64'), pow: await pow.stampDeposit(kept, to, { bits: 4 }) })
  await env.post('/v3/ack', mb.createAuthRequest(bob, 'ack', [first.json.id]))
  const total = env.mailbox.store.total

  await env.restart()
  assert.equal(env.mailbox.store.total, total)
  const listed = await env.post('/v3/list', mb.createAuthRequest(bob, 'list'))
  assert.equal(listed.json.entries.length, 1)
  assert.deepEqual(mb.openEnvelope(bob, Buffer.from(listed.json.entries[0].box, 'base64')).payload, { t: 'kept' })
  const retry = await env.post('/v3/put', body)
  assert.equal(retry.json.id, first.json.id)
  assert.equal((await env.post('/v3/list', mb.createAuthRequest(bob, 'list'))).json.entries.length, 1, 'the acked one stays gone')
})

test('M7 bounded memory: the recent index, the nonce table and the per-key limiters stay under their caps', async t => {
  const s = store(t, { maxRecent: 50 })
  for (let i = 0; i < 300; i++) {
    try {
      s.putV3(tag(), box(40), 'src-' + (i % 7))
    } catch (err) {
      // A full bookkeeping refuses a depositor nobody is larger than (H4).
      assert.equal(err.code, 'full')
    }
  }
  assert.ok(s.recent.size <= 50)
  await s.sweep()
  assert.ok([...s.bySource.values()].reduce((n, st) => n + st.length, 0) <= 50, 'stacks drop stale ids at the sweep')
  assert.ok(s.sourceBytes.size <= 7)
  assert.ok(s.daily.size > 0)
  // A day on, the daily-cap buckets go; who deposited what is kept with each
  // entry for its 30 days (H4).
  s.clock.offset += DAY + 1000
  s.prune()
  assert.equal(s.daily.size, 0, 'no daily-cap bucket outlives its day')
  assert.ok(s.recent.size > 0)
  // Thirty days on, the hourly prune forgets which source deposited where.
  s.clock.offset += 29 * DAY
  s.prune()
  assert.equal(s.recent.size, 0)
  assert.equal(s.bySource.size, 0)
  assert.equal(s.sourceBytes.size, 0)

  const nonces = new NonceTable({ maxAgeMs: 60000, max: 100 })
  for (let i = 0; i < 1000; i++) nonces.use('k' + i)
  assert.ok(nonces.size <= 100)
  assert.ok(s.daily.size <= s.daily.maxKeys)
})

test('M7 a damaged store file reads as empty and never blocks new mail', async t => {
  const s = store(t)
  const a = tag()
  s.putV3(a, box(), 'x')
  const file = path.join(s.directory, 'v3', a + '.json')
  for (const junk of ['{', '{"a":1}', '[1,null,{"id":5}]', '[{"id":"x","createdAt":"now","box":7}]']) {
    fs.writeFileSync(file, junk)
    assert.deepEqual(s.listV3(a, 1 << 20).entries, [])
    assert.doesNotThrow(() => s.putV3(a, box(), 'x'))
    assert.equal(count(s, a), 1)
  }
})

/** A small seeded PRNG, so a failing fuzz case can be replayed. */
function prng (seed) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
}

function junk (rand, depth = 0) {
  const pick = Math.floor(rand() * 10)
  if (depth > 3 || pick < 4) {
    return [null, true, -1, 1e308, 2 ** 53 + 2, '', 'x'.repeat(Math.floor(rand() * 3000)), 'ab'.repeat(16), 'ab'.repeat(32), '=='][Math.floor(rand() * 10)]
  }
  if (pick < 7) return Array.from({ length: Math.floor(rand() * 5) }, () => junk(rand, depth + 1))
  const out = {}
  for (const key of ['v', 'to', 'box', 'pow', 'action', 'identity', 'ts', 'nonce', 'ids', 'sig', 'recipient', 'envelope', 'timestamp', 'signature', '__proto__', 'constructor']) {
    if (rand() < 0.5) out[key] = junk(rand, depth + 1)
  }
  if (rand() < 0.3) out.v = [1, 3][Math.floor(rand() * 2)]
  if (rand() < 0.3) out.pow = { v: 1, bits: Math.floor(rand() * 40), nonces: junk(rand, depth + 1) }
  return out
}

test('M7 fuzz: malformed input on every route is answered, never a 500, and the server keeps working', async t => {
  const env = await startMailbox(t, { config: { maxHttpRequestsPerMinute: 100000 } })
  const rand = prng(7)
  const routes = ['/v3/put', '/v3/list', '/v3/ack', '/put', '/list', '/ack']
  const seen = new Set()
  for (let i = 0; i < 600; i++) {
    const route = routes[i % routes.length]
    const raw = rand() < 0.15 ? String.fromCharCode(...Array.from({ length: 40 }, () => Math.floor(rand() * 256))) : JSON.stringify(junk(rand))
    const res = await env.post(route, null, { raw, origin: rand() < 0.5 ? ORIGIN : undefined })
    seen.add(res.status)
    assert.ok([400, 403, 413].includes(res.status), route + ' ' + raw.slice(0, 120) + ' → ' + res.status)
  }
  // Garbage below HTTP, and a body that stops halfway.
  const { port } = new URL(env.base)
  for (const payload of ['GARBAGE\r\n\r\n', 'POST /v3/put HTTP/1.1\r\nhost: x\r\ncontent-length: 900\r\n\r\n{"v":3,']) {
    await new Promise(resolve => {
      const socket = net.connect(Number(port), '127.0.0.1', () => socket.end(payload))
      socket.on('error', resolve)
      socket.on('close', resolve)
      socket.resume()
    })
  }
  assert.equal(env.mailbox.metrics().counters['http.500'] || 0, 0)
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const sealed = mb.sealEnvelope(alice, bob.publicKey, { t: 'dm' })
  const to = b4a.toString(kdf.mailboxRecipientTag(bob.publicKey), 'hex')
  const ok = await env.post('/v3/put', { v: 3, to, box: sealed.toString('base64'), pow: await pow.stampDeposit(sealed, to, { bits: 4 }) })
  assert.equal(ok.status, 200, 'still serving after ' + [...seen].join(','))
})

test('M7 logs and disk carry no address, recipient, identity or body', async t => {
  const env = await startMailbox(t)
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const ip = '203.0.113.77'
  const sealed = mb.sealEnvelope(alice, bob.publicKey, { t: 'dm' })
  const to = b4a.toString(kdf.mailboxRecipientTag(bob.publicKey), 'hex')
  await env.post('/v3/put', { v: 3, to, box: sealed.toString('base64'), pow: await pow.stampDeposit(sealed, to, { bits: 4 }) }, { source: ip })
  await env.post('/v3/list', mb.createAuthRequest(bob, 'list'), { source: ip })
  await env.post('/v3/put', { v: 3, to: 'zz' }, { source: ip })
  env.mailbox.logMetrics()
  await env.mailbox.sweep()
  assert.ok(env.lines.length >= 2)
  const text = env.lines.join('\n')
  for (const secret of [ip, to, b4a.toString(bob.publicKey, 'hex'), b4a.toString(alice.publicKey, 'hex'), sealed.toString('base64').slice(0, 24)]) {
    assert.ok(!text.includes(secret), 'a log line carries ' + secret)
  }
  const files = fs.readdirSync(path.join(env.dir, 'v3')).map(f => fs.readFileSync(path.join(env.dir, 'v3', f), 'utf8')).join('')
  assert.ok(!files.includes(ip) && !files.includes('source'), 'nothing about the depositor is written')
  assert.ok(!files.includes(b4a.toString(alice.publicKey, 'hex')) && !files.includes(b4a.toString(bob.publicKey, 'hex')))
})

test('SR: a flood of junk can\'t 429 the web\'s deposits and reads; deposits share a limit charged after the work', async t => {
  const env = await startMailbox(t, { config: { v3DepositsPerMinute: 3 } })
  const alice = hcrypto.keyPair()
  const bob = hcrypto.keyPair()
  const to = b4a.toString(kdf.mailboxRecipientTag(bob.publicKey), 'hex')
  const deposit = async (bits = 4) => {
    const sealed = mb.sealEnvelope(alice, bob.publicKey, { t: 'dm', n: hcrypto.randomBytes(8).toString('hex') })
    return env.post('/v3/put', { v: 3, to, box: sealed.toString('base64'), pow: await pow.stampDeposit(sealed, to, { bits }) })
  }
  // One client, 700 junk requests: more than the old 600 a minute.
  for (let i = 0; i < 14; i++) await Promise.all(Array.from({ length: 50 }, () => env.post('/v3/list', {})))
  assert.equal((await deposit()).status, 200)
  const list = await env.post('/v3/list', mb.createAuthRequest(bob, 'list'))
  assert.equal(list.status, 200)
  // Unstamped deposits don't spend the deposit limit; stamped ones do.
  for (let i = 0; i < 4; i++) assert.equal((await deposit(0)).status, 403)
  assert.deepEqual([(await deposit()).status, (await deposit()).status, (await deposit()).status], [200, 200, 429])
  assert.equal((await env.post('/v3/list', mb.createAuthRequest(bob, 'list'))).status, 200, 'reads are not charged')
})

test('SR: one stamped deposit sent again and again can\'t spend the deposit limit', async t => {
  const env = await startMailbox(t, { config: { v3DepositsPerMinute: 3 } })
  const bob = hcrypto.keyPair()
  const to = b4a.toString(kdf.mailboxRecipientTag(bob.publicKey), 'hex')
  const body = async () => {
    const sealed = mb.sealEnvelope(hcrypto.keyPair(), bob.publicKey, { t: 'dm', n: hcrypto.randomBytes(8).toString('hex') })
    return { v: 3, to, box: sealed.toString('base64'), pow: await pow.stampDeposit(sealed, to, { bits: 4 }) }
  }
  // The stamp binds the box, not the time: one proof of work, replayed.
  const replayed = await body()
  const first = await env.post('/v3/put', replayed)
  for (let i = 0; i < 5; i++) {
    const again = await env.post('/v3/put', replayed)
    assert.equal(again.status, 200)
    assert.equal(again.json.id, first.json.id, 'answered as a retry')
  }
  assert.deepEqual([(await env.post('/v3/put', await body())).status, (await env.post('/v3/put', await body())).status], [200, 200])
  assert.equal((await env.post('/v3/put', await body())).status, 429, 'new boxes still share the limit')
})

test('SR: the nonce table outlives what the HTTP limits let through', () => {
  const { nonceTableSize } = require('../../server/invite-mailbox')
  const { resolve } = require('../../server/mailbox/config')
  assert.ok(nonceTableSize(resolve({}), 10 * 60 * 1000) >= 10 * (600 + 12000))
  assert.ok(nonceTableSize(resolve({ maxV3RequestsPerMinute: 60000 }), 10 * 60 * 1000) >= 10 * 60600)
})

test('SR follow-up: acked entries\' dedupe records stay out of the disk budget, so depositing to keys one owns and acking can\'t fill a share; dedupe still holds, across a restart', async t => {
  const s = store(t, { v1DiskBudgetBytes: 4 * BLOCK, v3DiskBudgetBytes: 4 * BLOCK, maxDedupe: 50 })
  const v1Put = (into, to, envelope = phone.encryptInvite({ type: 'direct_invite' }, hcrypto.keyPair(), to)) => {
    into.put(to, envelope, null, 'someone')
    return envelope
  }
  // Each pair used to leave a file holding one dedupe record, charged a
  // whole block that nothing could evict: four pairs filled each share.
  for (let i = 0; i < 100; i++) {
    const to = b4a.toString(hcrypto.keyPair().publicKey, 'hex')
    v1Put(s, to)
    assert.equal(s.ack(to, s.list(to).entries.map(e => e.id)), 1)
    const t3 = tag()
    assert.equal(s.ackV3(t3, [s.putV3(t3, box(), 'someone').id]), 1)
  }
  assert.deepEqual([s.stats().diskBytesV1, s.stats().diskBytesV3], [0, 0], 'nothing is charged')
  assert.equal(s.stats().dedupe, 100, 'each kind keeps its cap')
  assert.equal(s.stats().dedupeDropped, 100, 'the earliest acked went first')
  const friend = b4a.toString(hcrypto.keyPair().publicKey, 'hex')
  v1Put(s, friend)
  assert.equal(s.list(friend).entries.length, 1, 'a phone\'s invite gets in')
  const web = tag()
  s.putV3(web, box(), 'nym-exit')
  assert.equal(count(s, web), 1, 'a web invite gets in')
  assert.equal(s.stats().evicted, 0)

  // A retry or a replay of an acked deposit is still a duplicate, also
  // after a restart, and nothing is stored or delivered again.
  const to = b4a.toString(hcrypto.keyPair().publicKey, 'hex')
  const envelope = v1Put(s, to)
  s.ack(to, s.list(to).entries.map(e => e.id))
  const t3 = tag()
  const b = box()
  s.ackV3(t3, [s.putV3(t3, b, 'nym-exit').id])
  v1Put(s, to, envelope)
  assert.equal(s.list(to).entries.length, 0)
  assert.equal(s.putV3(t3, b, 'nym-exit').duplicate, true)
  const again = new MailboxStore({ directory: s.directory, now: () => Date.now() + s.clock.offset, maxDedupe: 50 })
  v1Put(again, to, envelope)
  assert.equal(again.list(to).entries.length, 0)
  assert.equal(again.putV3(t3, b, 'nym-exit').duplicate, true)
  assert.equal(again.stats().dedupe, 100)
  // The records age out with their entries, from the disk too.
  s.clock.offset += 30 * DAY + 1000
  again.prune()
  assert.equal(again.stats().dedupe, 0)
  assert.deepEqual(['acked-v1', 'acked-v3'].filter(f => fs.existsSync(path.join(s.directory, f))), [])
})

test('SR follow-up: a deploy that still sets the single INVITE_MAILBOX_DISK_BUDGET gets it split, never the defaults; set beside the new ones, startup fails', () => {
  const { fromEnv, resolve, DEFAULTS } = require('../../server/mailbox/config')
  const budgets = env => {
    const c = resolve(fromEnv(env))
    return [c.v1DiskBudgetBytes, c.v3DiskBudgetBytes]
  }
  assert.deepEqual(budgets({}), [DEFAULTS.v1DiskBudgetBytes, DEFAULTS.v3DiskBudgetBytes])
  assert.deepEqual(budgets({ INVITE_MAILBOX_DISK_BUDGET: '2gb' }), [500 * 1000 * 1000, 1500 * 1000 * 1000])
  assert.deepEqual(budgets({ INVITE_MAILBOX_V1_DISK_BUDGET: '100mb' }), [100 * 1000 * 1000, DEFAULTS.v3DiskBudgetBytes])
  assert.throws(() => budgets({ INVITE_MAILBOX_DISK_BUDGET: '1gb', INVITE_MAILBOX_V3_DISK_BUDGET: '750mb' }), /INVITE_MAILBOX_DISK_BUDGET/)
  assert.throws(() => budgets({ INVITE_MAILBOX_DISK_BUDGET: '0' }), /invalid disk budget/)
  // The same for a caller passing options, as tests and wrappers do.
  const c = resolve({ diskBudgetBytes: 8 * BLOCK })
  assert.deepEqual([c.v1DiskBudgetBytes, c.v3DiskBudgetBytes], [2 * BLOCK, 6 * BLOCK])
})

test('SR (b3): a write cut short leaves no file that outlives the 30 days', async t => {
  const s = store(t)
  const a = tag()
  s.putV3(a, box(), 'x')
  const leftovers = [path.join(s.directory, 'v3', a + '.json.tmp'), path.join(s.directory, tag() + '.json.tmp')]
  for (const f of leftovers) fs.writeFileSync(f, JSON.stringify([{ id: 'x', box: 'AAAA', n: 3, createdAt: 0 }]))
  const again = new MailboxStore({ directory: s.directory })
  for (const f of leftovers) assert.equal(fs.existsSync(f), false, path.basename(f))
  assert.equal(again.listV3(a, 1 << 20).entries.length, 1, 'the real file stays')
})
