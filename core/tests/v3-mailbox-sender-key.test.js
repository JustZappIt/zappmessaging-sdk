'use strict'

/**
 * SR (client): a mailbox entry signed under a key that is not an identity.
 *
 * Its signature verifies, so it used to open; then the DM it asked for threw
 * (no X25519 for that key), the entry was never acknowledged, and it stayed
 * in the recipient's mailbox. With the real server's per-recipient cap, a
 * stranger who knew someone's public key could fill their mailbox for 30
 * days: no first contact, no group invite, join or re-key reached them (a
 * member who misses a re-key keeps writing under the secret the removed
 * member holds). Now such an entry is junk: it is acknowledged away.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const sodium = require('sodium-universal')
const hcrypto = require('hypercore-crypto')
const Corestore = require('corestore')
const mb = require('../lib/v3/mailbox')
const pow = require('../lib/v3/pow')
const kdf = require('../lib/v3/kdf')
const { Messenger, MemoryKV } = require('../lib/v3')
const { corePost } = require('../lib/browser/http')
const { startMailbox } = require('./helpers/mailbox-server')
const { FAST } = require('./helpers/v3-harness')
const { mixedOrderSigner, smallOrderSigner, sealFrom, dmInvite } = require('./helpers/bad-sender-keys')

const stamp4 = (box, to) => pow.stampDeposit(box, to, { bits: 4 })
const hexOf = (key) => b4a.toString(key, 'hex')

test('SR: openEnvelope refuses a sender key no identity can have, and still opens a real one', () => {
  const bob = hcrypto.keyPair()
  const mixed = mixedOrderSigner(sodium)
  const payload = dmInvite(sodium)
  const signed = b4a.concat([b4a.from('zapp-mailbox:v3'), bob.publicKey, b4a.from(JSON.stringify(payload))])
  assert.equal(sodium.crypto_sign_verify_detached(mixed.sign(signed), signed, mixed.publicKey), true, 'the signature verifies')

  assert.throws(() => mb.openEnvelope(bob, sealFrom(sodium, mixed, bob.publicKey, payload)), /not an identity key/)
  assert.throws(() => mb.openEnvelope(bob, sealFrom(sodium, smallOrderSigner(), bob.publicKey, payload)))
  const alice = hcrypto.keyPair()
  assert.equal(mb.openEnvelope(bob, mb.sealEnvelope(alice, bob.publicKey, payload)).sender, hexOf(alice.publicKey))
})

test('SR: entries from a non-identity sender are acknowledged away, so they can\'t fill a mailbox', async t => {
  const env = await startMailbox(t, { config: { maxPerRecipient: 3 } })
  const post = corePost(env.request)
  const peers = []
  const dirs = []
  t.after(async () => {
    for (const p of peers) await p.close().catch(() => {})
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
  })
  async function messenger (identity) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-sr-'))
    dirs.push(dir)
    const store = new Corestore(dir)
    const m = new Messenger({ identity, store, kv: new MemoryKV(), mailbox: { post, stamp: stamp4 }, options: FAST })
    peers.push({ close: async () => { await m.close(); await store.close() } })
    await m.ready()
    return m
  }

  const victim = hcrypto.keyPair()
  const to = b4a.toString(kdf.mailboxRecipientTag(victim.publicKey), 'hex')
  const mixed = mixedOrderSigner(sodium)
  for (let i = 0; i < 3; i++) {
    const box = sealFrom(sodium, mixed, victim.publicKey, dmInvite(sodium, Date.now() + i))
    await post(mb.PATHS.PUT, { v: 3, to, box: box.toString('base64'), pow: await stamp4(box, to) })
  }

  const v = await messenger(victim)
  await v.drainMailbox()
  const left = await post(mb.PATHS.LIST, mb.createAuthRequest(victim, 'list'))
  assert.deepEqual(left.entries, [], 'every junk entry was acknowledged')

  // The mailbox is open again: a real contact's invite gets through.
  const alice = hcrypto.keyPair()
  const a = await messenger(alice)
  const dm = await a.startDirect(hexOf(victim.publicKey))
  await v.drainMailbox()
  assert.ok(v.conversation(dm), 'the real invite opened its DM')
  assert.equal(v.conversation(dm).peer, hexOf(alice.publicKey))
})
