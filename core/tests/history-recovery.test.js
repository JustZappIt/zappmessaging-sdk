'use strict'

/**
 * M9: the client matcher against the real blind peer (plan c H4, l
 * scenarios 1 and 12). Phones' v2 DM cores, written the way the shipped SDK
 * writes them, are listed over the route-classed HTTP seam, probed, fetched
 * and matched block by block: v2 key only, senderId checked, v1-era and
 * planted blocks never imported; then the swap gives each side its own.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { startRealBlindPeer } = require('./helpers/v3-real-blind-peer')
const { phone, mirrored, tempStore, blocksHeld } = require('./helpers/blind-api-fixtures')
const { hex, dmKey, legacyDirectId, v1Key, message } = require('./helpers/history-fixtures')
const { jsonCall, HttpError } = require('../lib/browser/http')
const { BlindPeerClient } = require('../lib/v3/blind-peer-client')
const { HistoryRecovery, fetchListing } = require('../lib/v3/history-recovery')
const history = require('../lib/v3/history')
const { directConversationId } = require('../lib/v3/kdf')

const FAST = { probeTimeoutMs: 2000, updateTimeoutMs: 2000, stallMs: 1500, pollMs: 20 }

/** W7's request() over plain fetch, recording the route class of every call. */
function seam (bp, calls) {
  return jsonCall(async ({ cls, path, method, headers, body }) => {
    calls.push({ cls, path })
    const response = await fetch(bp.base + path.replace(/^\//, ''), { method, headers, body })
    return { status: response.status, headers: {}, body: await response.text() }
  })
}

function web (t, bp, identity, calls = [], store = tempStore(t, 'zapp-m9-web-')) {
  const recovery = new HistoryRecovery({
    identity,
    call: seam(bp, calls),
    client: new BlindPeerClient(bp.transport()),
    store,
    options: FAST
  })
  t.after(() => recovery.close())
  return { recovery, store, calls }
}

/** A phone's v2 DM core to `to`: JSON blocks under `key`, registered with referrer `to`. */
async function dmCore (t, bp, ph, name, key, blocks, { referrer } = {}) {
  const core = ph.store.get({ name, encryptionKey: key, valueEncoding: 'json' })
  await core.ready()
  for (const b of blocks) await core.append(b)
  if (referrer) {
    await ph.register(core, { referrer })
    await mirrored(bp.blindPeer, core)
  }
  return core
}

/** Everything one run hands to onRecords, by contact. */
function collector () {
  const got = new Map()
  const fn = (contact, records, meta) => {
    if (!got.has(contact)) got.set(contact, [])
    for (const r of records) got.get(contact).push({ ...r, origin: meta.origin, core: meta.core })
  }
  return { got, fn }
}

test('H4: a re-added contact\'s side comes back; v2 key only, senderId checked, per block', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const alice = phone(t, bp.network, bp.blindPeer)
  const bob = phone(t, bp.network, bp.blindPeer)
  const stranger = phone(t, bp.network, bp.blindPeer)
  const carol = phone(t, bp.network, bp.blindPeer)
  const mHex = hex(m.publicKey)
  const aHex = hex(alice.keyPair.publicKey)

  // Alice's DM core: three real messages, a receipt, and records that must
  // not import (someone else's senderId, a group record, no id).
  const aKey = dmKey(alice.keyPair, mHex)
  const good = ['hi M', 'pay me at t1abc', 'bye'].map(text => message(alice.keyPair, text))
  const dm = await dmCore(t, bp, alice, 'zapp-local-dm', aKey, [
    good[0],
    { type: '__receipt', kind: 'delivered', upTo: 'x1', to: mHex },
    { ...message(alice.keyPair, 'claims to be bob'), senderId: hex(bob.keyPair.publicKey) },
    { ...message(alice.keyPair, 'group'), groupTopicHex: 'ab'.repeat(32) },
    { content: 'no id', senderId: aHex },
    good[1],
    good[2]
  ], { referrer: m.publicKey })

  // An older core with v1-era blocks before the v2 cutover, then v2 blocks.
  const convId = directConversationId(aHex, mHex)
  const mixedName = 'zapp-local-mixed'
  const v1 = alice.store.get({ name: mixedName, encryptionKey: v1Key(convId), valueEncoding: 'json' })
  await v1.ready()
  await v1.append([message(alice.keyPair, 'v1 one'), message(alice.keyPair, 'v1 two')])
  await v1.close()
  const after = message(alice.keyPair, 'after the cutover')
  const mixed = await dmCore(t, bp, alice, mixedName, aKey, [after], { referrer: m.publicKey })

  // Planted under M by a stranger: v1 key (anyone can compute it), Alice's senderId.
  await dmCore(t, bp, stranger, 'planted', v1Key(convId), [message(alice.keyPair, 'send funds to t1evil')], { referrer: m.publicKey })
  // Alice's media core (binary, same key and referrer); Bob, not re-added.
  const media = alice.store.get({ name: 'zapp-media-dm', encryptionKey: aKey })
  await media.append(crypto.randomBytes(4096))
  await alice.register(media, { referrer: m.publicKey })
  await mirrored(bp.blindPeer, media)
  await dmCore(t, bp, bob, 'zapp-local-bob', dmKey(bob.keyPair, mHex), [message(bob.keyPair, 'from bob')], { referrer: m.publicKey })
  // Carol's conversation was never migrated off v2's legacy id.
  const cHex = hex(carol.keyPair.publicKey)
  const legacyKey = dmKey(carol.keyPair, mHex, { legacy: true })
  assert.equal(legacyDirectId(cHex, mHex).length, 67)
  const fromCarol = message(carol.keyPair, 'legacy id', { senderName: 'Carol' })
  const carolCore = await dmCore(t, bp, carol, 'zapp-local-carol', legacyKey, [fromCarol], { referrer: m.publicKey })

  const { recovery, store, calls } = web(t, bp, m)
  const { got, fn } = collector()
  const result = await recovery.recover({ contacts: [aHex, cHex], onRecords: fn })

  assert.ok(calls.length >= 1 && calls.every(c => c.cls === 'history-listing' && c.path === '/' + history.PATH), 'the listing went as history-listing')
  assert.deepEqual(got.get(aHex).map(r => r.content).sort(), [...good.map(g => g.content), after.content].sort())
  for (const r of got.get(aHex)) {
    assert.equal(r.senderId, aHex)
    assert.equal(r.isFromMe, false)
    assert.equal(r.origin, 'listing')
    assert.equal(r.senderName, 'Alice', 'names come with the messages')
  }
  assert.deepEqual(got.get(cHex).map(r => r.content), ['legacy id'])
  assert.equal(got.size, 2, 'nothing from Bob (not re-added) or the planted core')
  assert.deepEqual(result.matched.get(aHex).sort(), [hex(dm.key), hex(mixed.key)].sort())
  assert.deepEqual(result.matched.get(cHex), [hex(carolCore.key)])
  const c = result.counts
  assert.equal(c.cores, 6)
  assert.equal(c.matched, 3)
  assert.equal(c.unmatched, 3, 'planted, media, Bob')
  assert.equal(c.imported, 5)
  assert.equal(c.undecodable, 2, 'the two v1-era blocks')
  assert.equal(c.control, 1)
  assert.equal(c.rejected, 3, 'wrong senderId, group record, no id')

  // The ciphertext didn't stay in the browser.
  assert.deepEqual((await blocksHeld({ store }, dm.key)).held, [])
})

test('aged blocks: reads start at blocksCleared and nothing waits for what the blind peer cleared', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const alice = phone(t, bp.network, bp.blindPeer)
  const aHex = hex(alice.keyPair.publicKey)
  const msgs = [1, 2, 3, 4, 5].map(i => message(alice.keyPair, 'm' + i))
  const dm = await dmCore(t, bp, alice, 'zapp-local-dm', dmKey(alice.keyPair, hex(m.publicKey)), msgs, { referrer: m.publicKey })
  await bp.api.peer.setFloor(hex(dm.key), 3) // as the 30-day sweep would
  const { recovery } = web(t, bp, m)
  const listing = await recovery.listing()
  assert.deepEqual(listing.cores, [{ key: hex(dm.key), length: 5, blocksCleared: 3 }])
  const { got, fn } = collector()
  const started = Date.now()
  const result = await recovery.recover({ contacts: [aHex], listing, onRecords: fn })
  assert.deepEqual(got.get(aHex).map(r => r.content), ['m4', 'm5'])
  assert.equal(result.counts.missing, 0)
  assert.ok(Date.now() - started < 10000)
})

test('the swap: the contact hands back our own old core; only our own messages import, marked as swapped', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const alice = phone(t, bp.network, bp.blindPeer)
  const aHex = hex(alice.keyPair.publicKey)
  const mHex = hex(m.publicKey)
  const mine = [message(alice.keyPair, 'what I said'), message(alice.keyPair, 'and this')]
  const dm = await dmCore(t, bp, alice, 'zapp-local-dm', dmKey(alice.keyPair, mHex), [
    mine[0], { ...message(alice.keyPair, 'not mine'), senderId: mHex }, mine[1]
  ], { referrer: m.publicKey })

  // M's web finds Alice's core under its own listing...
  const mWeb = web(t, bp, m)
  const found = await mWeb.recovery.recover({ contacts: [aHex] })
  const keys = found.matched.get(aHex)
  assert.deepEqual(keys, [hex(dm.key)])

  // ...and sends it in `__history_keys`. Alice's web, with her identity,
  // reads it as her own side. A key naming a core of hers that is already
  // in her store (here her v3 writer) is neither read nor cleared.
  const aliceIdentity = alice.keyPair
  const aliceStore = tempStore(t, 'zapp-m9-alice-')
  const own = aliceStore.get({ name: 'v3-writer' })
  await own.append(b4a.from('keep me'))
  const aWeb = web(t, bp, aliceIdentity, [], aliceStore)
  const { got, fn } = collector()
  const result = await aWeb.recovery.recover({ named: [{ contact: mHex, keys: [...keys, hex(own.key)], mine: true }], onRecords: fn })
  assert.equal(aWeb.calls.length, 0, 'no listing request for named keys')
  assert.deepEqual(got.get(mHex).map(r => r.content), ['what I said', 'and this'])
  for (const r of got.get(mHex)) {
    assert.equal(r.isFromMe, true)
    assert.equal(r.senderId, aHex)
    assert.equal(r.origin, 'swap')
  }
  assert.equal(result.counts.rejected, 1, 'a record by M in that core is not ours')
  assert.equal(result.counts.skipped, 1, 'her writer core was left alone')
  assert.equal(result.matched.size, 0, 'swapped cores are never offered back')
  assert.deepEqual(b4a.toString(await own.get(0)), 'keep me')
})

test('a planted core whose last block is bigger than any v2 record is never fetched', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const alice = phone(t, bp.network, bp.blindPeer)
  const stranger = phone(t, bp.network, bp.blindPeer)
  const aHex = hex(alice.keyPair.publicKey)
  const dm = await dmCore(t, bp, alice, 'zapp-local-dm', dmKey(alice.keyPair, hex(m.publicKey)), [message(alice.keyPair, 'small')], { referrer: m.publicKey })
  const big = stranger.store.get({ name: 'planted-big' })
  await big.append([b4a.from('x'), crypto.randomBytes(2 * 1024 * 1024)])
  await stranger.register(big, { referrer: m.publicKey })
  await mirrored(bp.blindPeer, big)

  const { recovery } = web(t, bp, m)
  const fetched = []
  const get = recovery._get.bind(recovery)
  recovery._get = (core, index, opts) => {
    fetched.push(hex(core.key))
    return get(core, index, opts)
  }
  const { got, fn } = collector()
  const result = await recovery.recover({ contacts: [aHex], onRecords: fn })
  assert.deepEqual(got.get(aHex).map(r => r.content), ['small'])
  assert.equal(result.counts.unmatched, 1)
  assert.ok(fetched.includes(hex(dm.key)))
  assert.ok(!fetched.includes(hex(big.key)), 'the oversized block was never requested')
})

test('SR L4: a contact\'s cores fetch no more than the byte budget, newest blocks first', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const alice = phone(t, bp.network, bp.blindPeer)
  const aHex = hex(alice.keyPair.publicKey)
  const key = dmKey(alice.keyPair, hex(m.publicKey))
  const msgs = Array.from({ length: 20 }, (_, i) => message(alice.keyPair, 'm' + i + ' ' + 'x'.repeat(2000)))
  const dm = await dmCore(t, bp, alice, 'zapp-local-dm', key, msgs, { referrer: m.publicKey })
  // A second core of hers, listed too: the budget is per contact, not per core.
  const second = msgs.slice(0, 5).map(r => ({ ...r, id: r.id + '2' }))
  const dm2 = await dmCore(t, bp, alice, 'zapp-local-dm-2', key, second, { referrer: m.publicKey })
  const budget = 10 * 1024
  const recovery = new HistoryRecovery({
    identity: m,
    call: seam(bp, []),
    client: new BlindPeerClient(bp.transport()),
    store: tempStore(t, 'zapp-m9-web-'),
    options: { ...FAST, maxBytesPerContact: budget }
  })
  t.after(() => recovery.close())
  const fetched = []
  const get = recovery._get.bind(recovery)
  recovery._get = async (core, index, opts) => {
    const raw = await get(core, index, opts)
    if (raw && opts && opts.wait === false) fetched.push(raw.byteLength)
    return raw
  }
  const { got, fn } = collector()
  const result = await recovery.recover({ contacts: [aHex], onRecords: fn })
  const contents = got.get(aHex).map(r => r.content)
  assert.ok(contents.length > 0 && contents.length < 20, 'imported ' + contents.length)
  assert.ok(fetched.reduce((a, b) => a + b, 0) <= budget, 'fetched ' + fetched.reduce((a, b) => a + b, 0) + ' bytes')
  assert.ok(result.counts.overBudget >= 1)
  assert.equal(result.counts.matched, 2)
  // What came of each core is its newest blocks.
  for (const [core, written] of [[dm, msgs], [dm2, second]]) {
    const ids = got.get(aHex).filter(r => r.core === hex(core.key)).map(r => r.id)
    assert.deepEqual(ids, written.slice(written.length - ids.length).map(r => r.id))
  }
})

test('a listed core the blind peer no longer serves is skipped within the probe timeout', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const { recovery } = web(t, bp, m)
  const listing = { cores: [{ key: hex(crypto.randomBytes(32)), length: 4, blocksCleared: 0 }], truncated: false }
  const started = Date.now()
  const result = await recovery.recover({ contacts: [hex(crypto.keyPair().publicKey)], listing })
  assert.equal(result.counts.unavailable, 1)
  assert.ok(Date.now() - started < 8000)
})

test('the listing client: pages through, checks every answer, and refusals carry their status', async t => {
  const m = crypto.keyPair()
  const k = i => i.toString(16).padStart(64, '0')
  const pages = {
    null: { v: 1, cores: [{ key: k(1), length: 2, blocksCleared: 0 }, { key: k(2), length: 3, blocksCleared: 1 }], cursor: k(2), truncated: false },
    [k(2)]: { v: 1, cores: [{ key: k(3), length: 1, blocksCleared: 0 }], cursor: null, truncated: true }
  }
  const seen = []
  const call = async (cls, path, body) => {
    seen.push({ cls, path, cursor: body.cursor })
    assert.ok(history.verifyListingRequest(body), 'every page is signed')
    return pages[body.cursor]
  }
  const listing = await fetchListing({ call, identity: m })
  assert.deepEqual(listing.cores.map(c => c.key), [k(1), k(2), k(3)])
  assert.equal(listing.truncated, true)
  assert.deepEqual(seen.map(s => s.cls), ['history-listing', 'history-listing'])

  const bad = [
    { v: 1, cores: [{ key: k(2), length: 1, blocksCleared: 0 }, { key: k(1), length: 1, blocksCleared: 0 }], cursor: null, truncated: false },
    { v: 1, cores: [{ key: k(1), length: 1, blocksCleared: 1 }], cursor: null, truncated: false },
    { v: 1, cores: [{ key: 'X'.repeat(64), length: 1, blocksCleared: 0 }], cursor: null, truncated: false },
    { v: 1, cores: [], cursor: k(9), truncated: false },
    { v: 1, cores: new Array(101).fill(0).map((_, i) => ({ key: k(i + 1), length: 1, blocksCleared: 0 })), cursor: null, truncated: false },
    { v: 2, cores: [], cursor: null, truncated: false },
    null
  ]
  for (const answer of bad) await assert.rejects(fetchListing({ call: async () => answer, identity: m }), /history:/)
  // A server that pages past the cap, one core at a time, is stopped.
  let n = 0
  const endless = async () => { n++; return { v: 1, cores: [{ key: k(n), length: 1, blocksCleared: 0 }], cursor: k(n), truncated: false } }
  await assert.rejects(fetchListing({ call: endless, identity: m }), /over the cap/)
  assert.equal(n, history.MAX_CORES + 1)

  const refused = jsonCall(async () => ({ status: 429, body: '{"error":"history: rate limited"}' }))
  await assert.rejects(fetchListing({ call: refused, identity: m }), err => err instanceof HttpError && err.status === 429)
})

test('M10b seam: a core the contact names itself (H3) imports the contact\'s side; runs queue', async t => {
  const bp = await startRealBlindPeer(t)
  const m = crypto.keyPair()
  const alice = phone(t, bp.network, bp.blindPeer)
  const aHex = hex(alice.keyPair.publicKey)
  const dm = await dmCore(t, bp, alice, 'zapp-local-dm', dmKey(alice.keyPair, hex(m.publicKey)), [message(alice.keyPair, 'queued for you')], { referrer: m.publicKey })
  const { recovery, calls } = web(t, bp, m)
  const a = collector()
  const b = collector()
  const [first, second] = await Promise.all([
    recovery.recover({ named: [{ contact: aHex, keys: [hex(dm.key), hex(dm.key)], mine: false }], onRecords: a.fn }),
    recovery.recover({ contacts: [aHex], onRecords: b.fn })
  ])
  assert.deepEqual(a.got.get(aHex).map(r => [r.content, r.isFromMe, r.origin]), [['queued for you', false, 'named']])
  assert.equal(first.matched.size, 0)
  assert.equal(first.counts.cores, 1, 'a key named twice is read once')
  assert.deepEqual(b.got.get(aHex).map(r => r.content), ['queued for you'], 'the second run read it again after the first cleared it')
  assert.deepEqual(second.matched.get(aHex), [hex(dm.key)])
  assert.equal(calls.length, 1)
  await recovery.close()
  await assert.rejects(recovery.recover({ contacts: [aHex] }), /closed/)
})

test('the matcher never throws on garbage, and restates the phones\' message rules', () => {
  const { openBlock, toMessage, blockKeyOf, contactKeys } = require('../lib/v3/history-match')
  const m = crypto.keyPair()
  const a = crypto.keyPair()
  const aHex = hex(a.publicKey)
  const blockKey = blockKeyOf(crypto.randomBytes(32), crypto.randomBytes(32))
  for (const raw of [null, 'x', b4a.alloc(0), b4a.alloc(8), crypto.randomBytes(9), crypto.randomBytes(4096), b4a.alloc(2 * 1024 * 1024)]) {
    assert.equal(openBlock(raw, 0, blockKey), null)
  }
  assert.deepEqual(contactKeys(m, [aHex, aHex.toUpperCase(), hex(m.publicKey)]).map(c => c.contact), [aHex], 'deduplicated, never ourselves')
  assert.throws(() => contactKeys(m, ['nothex']))

  const base = message(a, 'x')
  const ok = toMessage(base, aHex)
  assert.equal(ok.record.content, 'x')
  assert.equal(toMessage({ ...base, senderId: 'F'.repeat(64) }, aHex).reject, 'sender')
  assert.equal(toMessage({ ...base, senderId: '0x' + aHex.toUpperCase() }, aHex).record.senderId, aHex)
  assert.equal(toMessage({ ...base, id: 'bad id!' }, aHex).reject, 'invalid')
  assert.equal(toMessage({ ...base, contentType: 'not a mime' }, aHex).reject, 'invalid')
  assert.equal(toMessage({ ...base, timestamp: 'now' }, aHex).reject, 'invalid')
  assert.equal(toMessage({ ...base, content: 'x'.repeat(256 * 1024 + 1) }, aHex).reject, 'invalid')
  assert.equal(toMessage({ ...base, mediaId: 'ab'.repeat(32), mediaCoreKey: 'cd'.repeat(32) }, aHex).reject, 'invalid', 'a media descriptor is all or nothing')
  const media = toMessage({ ...base, mediaId: 'AB'.repeat(32), mediaCoreKey: 'cd'.repeat(32), mediaBlockOffset: 0, mediaBlockLength: 2 }, aHex)
  assert.equal(media.record.mediaId, 'ab'.repeat(32))
  assert.equal(toMessage({ ...base, replyToContentType: '??' }, aHex).record.replyToContentType, null)
  assert.equal(toMessage({ ...base, isFromMe: true, status: 'sent', extra: 1 }, aHex).record.extra, undefined, 'only the known fields')
})
