'use strict'

/**
 * Two messengers in a DM on a local testnet with the fake blind peer, and
 * the helpers the v3 media tests share (v3-media.test.js,
 * v3-media-abuse.test.js).
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { createHarness, until } = require('./v3-harness')
const media = require('../../lib/v3/media')
const fx = require('./media-fixtures')

const JPEG = (size = 200 * 1000, width = 1200, height = 900) => ({ bytes: fx.jpeg(width, height, size), meta: { mime: 'image/jpeg', width, height } })

async function setup (t, { aOpts = {}, bOpts = {} } = {}) {
  const h = await createHarness({ blindPeer: true })
  t.after(() => h.teardown())
  const skew = { ms: 0 }
  const a = await h.createPeer({ now: () => Date.now() + skew.ms, ...aOpts })
  const b = await h.createPeer(bOpts)
  await Promise.all([a.started(), b.started()])
  const conv = await a.messenger.startDirect(b.hex)
  await b.messenger.drainMailbox()
  await a.messenger.drainMailbox()
  await until(() => a.messenger.session(conv)?.peers.has(b.hex) && b.messenger.session(conv)?.peers.has(a.hex), { what: 'DM connection' })
  await until(() => a.messenger.view(conv).isOnline(b.hex) && b.messenger.view(conv).isOnline(a.hex), { what: 'both online in the view' })
  return { h, a, b, conv, skew }
}

/** Stop `b`, and move `a`'s clock past b's last claim, so b is absent from a's view at once. */
async function goOffline (a, b, conv, skew) {
  const kv = b.kv
  await b.stop()
  skew.ms += 31 * 1000
  await until(() => !a.messenger.view(conv).isOnline(b.hex), { what: 'b absent' })
  return kv
}

const refOf = (m) => ({ from: m.from, ts: m.ts, media: m.body.media })
const statusOf = (peer, conv, ref) => peer.messenger.media.status(conv, ref)
const untilState = (peer, conv, ref, state, opts = {}) =>
  until(async () => (await statusOf(peer, conv, ref)).state === state, { what: 'media ' + state, timeout: 30000, ...opts })
const mediaHolds = (h, core) => h.blind.log.holds.filter(x => x.core === core)

async function stored (store, coreHex) {
  const s = await store.storage.resumeCore(hcrypto.discoveryKey(b4a.from(coreHex, 'hex')))
  if (!s) return false
  await s.close()
  return true
}

/**
 * A media core with `bytes` (zero-padded, or as `padding` makes them: bytes,
 * or the blocks themselves), and a
 * descriptor saying what the caller likes about it, signed by `peer`: sizes
 * in `over` are signed into the binding too.
 */
async function forged (peer, conv, bytes, over = {}, { id = media.mediaIdOf(bytes), serve = true, padding = null } = {}) {
  const key = hcrypto.randomBytes(32)
  const core = peer.store.get({ name: 'forged/' + b4a.toString(hcrypto.randomBytes(8), 'hex'), encryption: { key } })
  await core.ready()
  const size = over.size ?? bytes.byteLength
  const sizes = { size, stored: over.stored ?? media.paddedSize(size) }
  const data = padding ? padding(bytes) : media.pad(bytes)
  await core.append(Array.isArray(data) ? data : media.toBlocks(data))
  const info = media.imageInfo(bytes)
  const descriptor = {
    v: media.VERSION,
    id,
    mime: info.mime,
    ...sizes,
    width: info.width,
    height: info.height,
    key: b4a.toString(key, 'hex'),
    core: media.signMediaBinding(peer.identity, conv, { id, ...sizes }, core.keyPair),
    ...over
  }
  if (serve) peer.messenger.session(conv).forEachPeer(p => core.replicate(p.conn))
  return { core, descriptor }
}

module.exports = { JPEG, setup, goOffline, refOf, statusOf, untilState, mediaHolds, stored, forged }
