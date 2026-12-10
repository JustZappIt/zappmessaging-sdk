'use strict'

/**
 * Shared pieces for the M9 tests: signed listing requests against the real
 * blind peer, records planted straight into its database, and v2 DM cores
 * written the way the shipped phones write them (hypercore-manager.js:
 * `encryptionKey` from deriveDirectKey, JSON blocks).
 */

const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const history = require('../../lib/v3/history')
const { deriveDirectKey } = require('../../lib/conversation-keys')
const { directConversationId } = require('../../lib/v3/kdf')

const hex = b => b4a.toString(b, 'hex')

/** One signed page request on the API's clock. */
function request (bp, identity, { cursor = null, ts, nonce } = {}) {
  return history.signListingRequest(identity, { cursor, ts: ts ?? bp.clock.now(), nonce })
}

/** POST a body; resolves { status, body } and never throws on a refusal. */
async function post (bp, body) {
  const response = await fetch(bp.base + history.PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

/** Every page of `identity`'s listing, checked with the client's parser. */
async function listAll (bp, identity) {
  const cores = []
  let cursor = null
  let truncated = false
  for (let pages = 0; pages < 10; pages++) {
    const { status, body } = await post(bp, request(bp, identity, { cursor }))
    if (status !== 200) throw new Error('listing refused: ' + status + ' ' + JSON.stringify(body))
    const page = history.parseListingPage(body, { after: cursor })
    cores.push(...page.cores)
    truncated = page.truncated
    if (page.cursor === null) return { cores, truncated, pages: pages + 1 }
    cursor = page.cursor
  }
  throw new Error('listing never ended')
}

/** A blind-peer record written directly, as if a phone had registered it. */
async function plant (blindPeer, { key = crypto.randomBytes(32), referrer, length = 3, blocksCleared = 0, updated = Date.now(), announce = false }) {
  await blindPeer.db.db.insert('@blind-peer/cores', {
    key,
    length,
    bytesAllocated: length * 100,
    updated,
    active: updated,
    priority: 0,
    announce,
    referrer: referrer || null,
    blocksCleared,
    bytesCleared: 0
  })
  await blindPeer.db.db.flush()
  return hex(key)
}

/** The v2 DM key both sides derive (conversation-keys.js). */
function dmKey (self, peerHex, { legacy = false } = {}) {
  const selfHex = hex(self.publicKey)
  const id = legacy ? legacyDirectId(selfHex, peerHex) : directConversationId(selfHex, peerHex)
  return deriveDirectKey(self, peerHex, id, 0)
}

function legacyDirectId (a, b) {
  const sorted = [a, b].sort()
  return 'dm_' + sorted[0].substring(0, 32) + sorted[1].substring(0, 32)
}

/** v1's key: a function of the conversation id alone, so anyone can make it. */
function v1Key (convId) {
  const out = b4a.alloc(32)
  require('sodium-universal').crypto_generichash(out, b4a.from('zapp-enc:' + convId))
  return out
}

/**
 * A v2 message block as the phone appends it (ipc-handler.js `send`, then
 * p2p-manager.js _outgoingRecord): the writer's own senderId and name.
 */
function message (sender, text, extra = {}) {
  return {
    id: hex(crypto.randomBytes(16)),
    content: text,
    contentType: 'text/plain',
    senderId: hex(sender.publicKey),
    senderName: extra.senderName || 'Alice',
    timestamp: Date.now(),
    isFromMe: true,
    ...extra
  }
}

module.exports = { hex, request, post, listAll, plant, dmKey, legacyDirectId, v1Key, message }
