'use strict'

/**
 * Group links, the wire (link-wire.js): the link codec, the join request's
 * MAC and the owner's approval proof. Pure functions; the protocol over the
 * mailbox is v3-group-links.test.js.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const w = require('../lib/v3/link-wire')
const { validateInvite } = require('../lib/v3/invites')
const legacy = require('../lib/group-link')

const HOUR = 60 * 60 * 1000
const CONV = 'g3_' + 'ab'.repeat(16)
const OTHER_CONV = 'g3_' + 'cd'.repeat(16)

function material () {
  const { secret, rendezvous } = w.createLinkMaterial()
  return { secret, rendezvous, token: w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt: Date.now() + HOUR }) }
}

test('link: round trip, as a token and as a URL; no group, owner or seed inside', () => {
  const { secret, rendezvous } = w.createLinkMaterial()
  const expiresAt = Math.floor((Date.now() + 2 * HOUR) / 1000) * 1000
  const token = w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt, name: 'Hiking club' })
  assert.match(token, /^[A-Za-z0-9_-]+$/)
  for (const text of [token, w.linkUrl('https://app.example/', token), ' ' + w.linkUrl('https://app.example', token) + '\n']) {
    const got = w.parseLink(text)
    assert.ok(b4a.equals(got.secret, secret))
    assert.ok(b4a.equals(got.rendezvous, rendezvous.publicKey))
    assert.equal(got.expiresAt, expiresAt)
    assert.equal(got.name, 'Hiking club')
  }
  assert.equal(w.linkUrl('https://app.example/', token), 'https://app.example/chats/join#g=' + token)
  // 2 + 32 + 32 + 4 + 1 + 11 + 4 bytes: nothing else rides along.
  assert.equal(b4a.from(token.replace(/-/g, '+').replace(/_/g, '/'), 'base64').byteLength, 86)
  const plain = w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt })
  assert.equal(w.parseLink(plain).name, null, 'no name unless the owner gives one')
  assert.ok(plain.length < token.length)
})

test('link: refused when altered, truncated, padded, of another version or with unknown flags', () => {
  const { secret, rendezvous } = w.createLinkMaterial()
  const token = w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt: Date.now() + HOUR })
  const bytes = b4a.from(token.replace(/-/g, '+').replace(/_/g, '/') + '=', 'base64')
  const enc = (buf) => b4a.toString(buf, 'base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const code = (fn) => { try { fn(); return null } catch (err) { return err.code } }

  const flipped = b4a.from(bytes)
  flipped[10] ^= 1
  assert.equal(code(() => w.decodeToken(enc(flipped))), 'MALFORMED', 'checksum')
  assert.equal(code(() => w.decodeToken(token.slice(0, -4))), 'MALFORMED')
  assert.equal(code(() => w.decodeToken(token + '=')), 'MALFORMED', 'padding is not canonical')
  assert.equal(code(() => w.parseLink('https://app.example/chats/join#x=' + token)), 'MALFORMED')
  assert.equal(code(() => w.parseLink('x'.repeat(5000))), 'MALFORMED')

  // Re-checksummed with a changed version or flags byte.
  const reChecksum = (mutate) => {
    const body = b4a.from(bytes.subarray(0, bytes.byteLength - 4))
    mutate(body)
    const sum = b4a.alloc(32)
    require('sodium-universal').crypto_generichash(sum, b4a.concat([b4a.from(w.LABEL.CHECK), b4a.from([0]), body]))
    return enc(b4a.concat([body, sum.subarray(0, 4)]))
  }
  assert.equal(code(() => w.decodeToken(reChecksum(b => { b[0] = 4 }))), 'UNSUPPORTED_VERSION')
  assert.equal(code(() => w.decodeToken(reChecksum(b => { b[1] = 0x80 }))), 'NEWER_FORMAT')

  // A hint anyone can write: bidi overrides, isolates and invisible characters are refused both ways.
  const named = (hint) => {
    const raw = b4a.from(hint)
    const plain = b4a.from(bytes.subarray(0, bytes.byteLength - 4))
    const body = b4a.concat([b4a.from([plain[0], 1]), plain.subarray(2), b4a.from([raw.byteLength]), raw])
    const sum = b4a.alloc(32)
    require('sodium-universal').crypto_generichash(sum, b4a.concat([b4a.from(w.LABEL.CHECK), b4a.from([0]), body]))
    return enc(b4a.concat([body, sum.subarray(0, 4)]))
  }
  assert.equal(w.decodeToken(named('Club 👨\u200d👩\u200d👧')).name, 'Club 👨\u200d👩\u200d👧', 'emoji with ZWJ are fine')
  for (const bad of ['Club\u202egpj.exe', 'a\u2066b', 'a\u200bb', '\ufeffClub', 'a\u0085b', 'a\u200fb']) {
    assert.equal(code(() => w.decodeToken(named(bad))), 'MALFORMED', JSON.stringify(bad))
    assert.throws(() => w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt: Date.now(), name: bad }), /bidi/)
  }

  // A phone-era (v2) link payload is not a v3 link, and the reverse.
  const v2 = legacy.buildLink({ secret: b4a.alloc(16, 1), rendezvousPublicKey: rendezvous.publicKey })
  assert.notEqual(w.inspectLink(v2).status, 'ok')
  assert.notEqual(legacy.inspectLink('https://join.justzappit.xyz/g/v1#' + token).status, 'ok')

  assert.throws(() => w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt: Date.now(), name: 'a\nb' }))
  assert.throws(() => w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt: Date.now(), name: 'x'.repeat(49) }))
  assert.throws(() => w.encodeLink({ secret: b4a.alloc(16), rendezvous: rendezvous.publicKey, expiresAt: Date.now() }))
})

test('inspectLink shows the hint, expiry and link id, never the secret', () => {
  const { secret, rendezvous } = w.createLinkMaterial()
  const now = Date.now()
  const live = w.encodeLink({ secret, rendezvous: rendezvous.publicKey, expiresAt: now + HOUR, name: 'g' })
  const seen = w.inspectLink(live, now)
  assert.deepEqual(Object.keys(seen).sort(), ['expiresAt', 'linkId', 'name', 'status'])
  assert.equal(seen.status, 'ok')
  assert.equal(seen.linkId, b4a.toString(w.linkIdOf(secret), 'hex'))
  assert.ok(!JSON.stringify(seen).includes(b4a.toString(secret, 'hex')))
  assert.equal(w.inspectLink(live, now + 2 * HOUR).status, 'expired')
  assert.equal(w.inspectLink('nope').status, 'malformed')
})

test('join request: the MAC proves the link secret and binds joiner, nonce, time and name', () => {
  const { secret, rendezvous } = material()
  const joiner = hcrypto.keyPair()
  const ts = 1796817600000
  const req = w.createJoinRequest({ secret, rendezvous: rendezvous.publicKey, joiner: joiner.publicKey, ts, name: 'bob_1' })
  const ctx = { secret, rendezvous: rendezvous.publicKey, joiner: joiner.publicKey }
  assert.deepEqual(w.openJoinRequest(req, ctx), { nonce: req.nonce, ts, name: 'bob_1' })

  // The mailbox operator knows the rendezvous key (from the owner's signed
  // reads) but not the secret: a request it makes is refused.
  const forged = w.createJoinRequest({ secret: hcrypto.randomBytes(32), rendezvous: rendezvous.publicKey, joiner: joiner.publicKey, ts, name: 'bob_1' })
  assert.equal(w.openJoinRequest(forged, ctx), null)
  // Moved to another sender (the envelope names a different identity).
  assert.equal(w.openJoinRequest(req, { ...ctx, joiner: hcrypto.keyPair().publicKey }), null)
  // Moved to another link with the same secret but another rendezvous key.
  assert.equal(w.openJoinRequest(req, { ...ctx, rendezvous: hcrypto.keyPair().publicKey }), null)
  for (const change of [{ nonce: 'ff'.repeat(16) }, { ts: ts + 1 }, { name: 'eve_1' }, { mac: '00'.repeat(32) }, { v: 2 }, { t: 'link-withdraw' }, { nonce: 'xyz' }]) {
    assert.equal(w.openJoinRequest({ ...req, ...change }, ctx), null, JSON.stringify(change))
  }
})

test('join request: names follow W12\'s username rule', () => {
  const { secret, rendezvous } = material()
  const joiner = hcrypto.keyPair()
  const base = { secret, rendezvous: rendezvous.publicKey, joiner: joiner.publicKey, ts: 1 }
  for (const ok of ['', 'abc', 'a_1', 'x'.repeat(20)]) assert.ok(w.createJoinRequest({ ...base, name: ok }))
  for (const bad of ['ab', 'Alice', 'a b', 'x'.repeat(21), 'аbc', 'a‮b', null]) {
    assert.throws(() => w.createJoinRequest({ ...base, name: bad }), /username/, String(bad))
  }
  // A hostile client's name that breaks the rule arrives as '' (the app shows the key).
  const { mac, ...rest } = w.createJoinRequest({ ...base, name: '' })
  void mac
  const rogue = { ...rest, name: 'Alice W' }
  const sodium = require('sodium-universal')
  const reqKey = b4a.alloc(32)
  sodium.crypto_generichash(reqKey, b4a.from(w.LABEL.REQUEST), secret)
  const nameBuf = b4a.from(rogue.name)
  const ts = b4a.alloc(8)
  ts[7] = 1
  const msg = b4a.concat([b4a.from(w.LABEL.REQUEST), b4a.from([0]), rendezvous.publicKey, joiner.publicKey, b4a.from(rogue.nonce, 'hex'), ts, b4a.from([nameBuf.byteLength]), nameBuf])
  const out = b4a.alloc(32)
  sodium.crypto_generichash(out, msg, reqKey)
  rogue.mac = b4a.toString(out, 'hex')
  assert.deepEqual(w.openJoinRequest(rogue, { secret, rendezvous: rendezvous.publicKey, joiner: joiner.publicKey }), { nonce: rogue.nonce, ts: 1, name: '' })
})

test('approval proof: only the link\'s owner can make it, and it fits one request, joiner, owner and group', () => {
  const { secret, rendezvous } = material()
  const linkId = w.linkIdOf(secret)
  const joiner = hcrypto.keyPair()
  const owner = hcrypto.keyPair()
  const nonce = w.randomNonce()
  const fields = { linkId, joiner: joiner.publicKey, nonce, owner: owner.publicKey, conv: CONV }
  const proof = w.signAdmit(rendezvous, fields)
  assert.deepEqual(Object.keys(proof).sort(), ['id', 'nonce', 'sig'])
  const check = (p, over = {}, key = rendezvous.publicKey) => w.verifyAdmit(p, key, { joiner: joiner.publicKey, owner: owner.publicKey, conv: CONV, ...over })
  assert.equal(check(proof), true)

  // A third party holding the link knows the secret and the rendezvous public key, not its secret key.
  const thirdParty = w.signAdmit(hcrypto.keyPair(), fields)
  assert.equal(check(thirdParty), false)
  // The owner of a different link signs with that link's rendezvous key.
  const otherLink = w.createLinkMaterial()
  assert.equal(check(w.signAdmit(otherLink.rendezvous, fields)), false)
  assert.equal(check(w.signAdmit(otherLink.rendezvous, { ...fields, linkId: w.linkIdOf(otherLink.secret) })), false)
  // Moved: another joiner, another sender, another group, another request.
  assert.equal(check(proof, { joiner: hcrypto.keyPair().publicKey }), false)
  assert.equal(check(proof, { owner: hcrypto.keyPair().publicKey }), false)
  assert.equal(check(proof, { conv: OTHER_CONV }), false)
  assert.equal(check({ ...proof, nonce: b4a.toString(w.randomNonce(), 'hex') }), false)
  assert.equal(check({ ...proof, id: b4a.toString(w.linkIdOf(otherLink.secret), 'hex') }), false)
  // Flip one bit (the last byte of S is often 00 already, so overwriting it can change nothing).
  const flipped = b4a.from(proof.sig, 'hex')
  flipped[0] ^= 1
  assert.equal(check({ ...proof, sig: b4a.toString(flipped, 'hex') }), false)
  assert.equal(check(null), false)
  assert.equal(check({ ...proof, sig: 'zz' }), false)
  assert.equal(check(proof, { conv: 'dm_' + 'ab'.repeat(16) }), false)
})

test('a group invite may carry a link proof; a malformed one is refused', () => {
  const owner = 'aa'.repeat(32)
  const invite = { v: 3, t: 'group-invite', ts: 1, groupId: '11'.repeat(32), name: 'g', owner, members: [{ identity: owner }] }
  assert.equal(validateInvite(invite).link, undefined)
  const link = { id: 'AB'.repeat(16), nonce: 'cd'.repeat(16), sig: 'ef'.repeat(64) }
  assert.deepEqual(validateInvite({ ...invite, link }).link, { id: 'ab'.repeat(16), nonce: 'cd'.repeat(16), sig: 'ef'.repeat(64) })
  for (const bad of [{ ...link, sig: 'ef' }, { ...link, id: 'ab' }, { ...link, nonce: 1 }, 'x', { id: link.id }]) {
    assert.throws(() => validateInvite({ ...invite, link: bad }), /link proof/)
  }
})
