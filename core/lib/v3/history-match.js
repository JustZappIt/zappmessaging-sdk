'use strict'

/**
 * Matching recovered v2 blocks (plan c H4 step 3, audit M-l; PR M9).
 *
 * The blind peer stores a v2 core's blocks encrypted with the conversation's
 * v2 key (conversation-keys.js; hypercore's default block encryption, which
 * has no MAC). So a block "matches" a contact when it decrypts, under the
 * DM key the web derives with that contact, into a JSON object, and is then
 * imported only if it is a chat message whose `senderId` is the expected
 * author:
 *
 * - a core from the listing was written by the contact, to us: senderId
 *   must be the contact;
 * - a core a contact handed over in `__history_keys` (the swap) is one we
 *   wrote from the old phone: senderId must be us.
 *
 * Every block is judged on its own, never on block 0: a core can hold
 * v1-era blocks (keys anyone could compute, so forgeable) before the v2
 * cutover and v2 blocks after it. Only blocks that decode under a v2 key
 * count; v1-era history is never imported. Integrity is hypercore's: every
 * block verified against the core's signed tree when it replicated.
 *
 * The phones validate a replicated record with peer-record.js; that module
 * needs bare-crypto, so the message rules are restated here, field for
 * field, for the browser.
 */

const b4a = require('b4a')
const DefaultEncryption = require('hypercore/lib/default-encryption')
const { deriveDirectKey } = require('../conversation-keys')
const { directConversationId, toKey, requireIdentity } = require('./kdf')

const PADDING = DefaultEncryption.PADDING
const MAX_CONTENT = 256 * 1024
const MAX_THUMBNAIL = 1024 * 1024
const MAX_RECORD = MAX_THUMBNAIL + 2 * MAX_CONTENT
const FIELDS = ['id', 'senderName', 'content', 'contentType', 'timestamp', 'mediaId', 'mediaSize', 'mediaWidth', 'mediaHeight',
  'thumbnailData', 'replyToId', 'replyToSenderName', 'replyToContent', 'replyToContentType',
  'mediaCoreKey', 'mediaBlockOffset', 'mediaBlockLength']
const MEDIA_FIELDS = ['mediaCoreKey', 'mediaBlockOffset', 'mediaBlockLength']
const IDENTIFIER = /^[a-zA-Z0-9_-]+$/
const HEX32 = /^(0x)?[a-fA-F0-9]{64}$/
const MIME = /^[\w.+-]+\/[\w.+-]+(?:;[^\r\n]*)?$/
const decoder = new TextDecoder('utf-8', { fatal: true })

const hexOf = b => b4a.toString(b, 'hex')

/** v2's pre-migration DM id (chat-store.js _legacyDirectChatId). */
function legacyDirectConversationId (a, b) {
  const sorted = [String(a).toLowerCase(), String(b).toLowerCase()].sort()
  return 'dm_' + sorted[0].substring(0, 32) + sorted[1].substring(0, 32)
}

/**
 * The v2 DM keys to try for each re-added contact: the key under today's
 * conversation id and under v2's legacy id (a conversation the phone never
 * migrated). Both need the ECDH secret, so neither is forgeable.
 * @returns {{ contact: string, keys: Buffer[] }[]}
 */
function contactKeys (identity, contacts) {
  requireIdentity(identity)
  const self = hexOf(identity.publicKey)
  const out = []
  const seen = new Set()
  for (const raw of contacts) {
    const contact = hexOf(toKey(raw, 'contact'))
    if (contact === self || seen.has(contact)) continue
    seen.add(contact)
    const ids = [directConversationId(self, contact), legacyDirectConversationId(self, contact)]
    out.push({ contact, keys: ids.map(id => deriveDirectKey(identity, contact, id, 0)) })
  }
  return out
}

/** The block key hypercore uses for `encryptionKey` on the core `coreKey`. */
function blockKeyOf (encryptionKey, coreKey, { compat = false } = {}) {
  return DefaultEncryption.deriveKeys(encryptionKey, coreKey, { compat }).block
}

/**
 * Decrypt one stored block (padding included, as a session without
 * encryption returns it) and parse it. Returns a plain object, or null when
 * it isn't one under this key. Never throws on bad input.
 */
function openBlock (raw, index, blockKey) {
  if (!b4a.isBuffer(raw) || raw.byteLength <= PADDING || raw.byteLength > MAX_RECORD + PADDING) return null
  const block = b4a.from(raw) // decrypt works in place: keep the stored copy intact
  DefaultEncryption.decrypt(index, block, blockKey)
  let value
  try {
    value = JSON.parse(decoder.decode(block.subarray(PADDING)))
  } catch (_) {
    return null
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function string (value, max) {
  return value == null || (typeof value === 'string' && b4a.byteLength(value) <= max)
}

function identifier (value, required = false) {
  if (value == null) return !required
  return string(value, 128) && value.length > 0 && IDENTIFIER.test(value)
}

function key (value) {
  return typeof value === 'string' && HEX32.test(value) ? value.toLowerCase().replace(/^0x/, '') : null
}

/**
 * A decoded block as a chat message by `sender`, or { reject } with why.
 * Controls (`type` set: receipts, core keys, group records) are skipped:
 * only messages are history. Group records never belong in a DM; a group's
 * core (M10b) passes `groupTopicHex`, and then only that group's records do.
 */
function toMessage (value, sender, { groupTopicHex = null } = {}) {
  if (value.type != null) return { reject: 'control' }
  if (groupTopicHex !== null ? value.groupTopicHex !== groupTopicHex : value.groupTopicHex != null) return { reject: 'group' }
  if (typeof value.senderId !== 'string' || value.senderId.toLowerCase().replace(/^0x/, '') !== sender) return { reject: 'sender' }
  const record = {}
  for (const field of FIELDS) if (value[field] != null) record[field] = value[field]
  if (!identifier(record.id, true)) return { reject: 'invalid' }
  for (const field of ['content', 'replyToContent']) if (!string(record[field], MAX_CONTENT)) return { reject: 'invalid' }
  for (const field of ['senderName', 'replyToSenderName']) if (!string(record[field], 1024)) return { reject: 'invalid' }
  if (!string(record.thumbnailData, MAX_THUMBNAIL)) return { reject: 'invalid' }
  if (record.contentType != null && !(typeof record.contentType === 'string' && b4a.byteLength(record.contentType) <= 256 && MIME.test(record.contentType))) return { reject: 'invalid' }
  if (record.replyToContentType != null && !(typeof record.replyToContentType === 'string' && MIME.test(record.replyToContentType))) record.replyToContentType = null
  if (!identifier(record.replyToId)) return { reject: 'invalid' }
  for (const field of ['timestamp', 'mediaSize', 'mediaWidth', 'mediaHeight']) {
    if (record[field] != null && (typeof record[field] !== 'number' || !Number.isFinite(record[field]))) return { reject: 'invalid' }
  }
  if (record.mediaId != null && !(record.mediaId = key(record.mediaId))) return { reject: 'invalid' }
  const media = MEDIA_FIELDS.filter(f => record[f] != null)
  if (media.length) {
    if (media.length !== MEDIA_FIELDS.length || record.mediaId == null) return { reject: 'invalid' }
    if (!(record.mediaCoreKey = key(record.mediaCoreKey))) return { reject: 'invalid' }
    if (!Number.isSafeInteger(record.mediaBlockOffset) || record.mediaBlockOffset < 0) return { reject: 'invalid' }
    if (!Number.isSafeInteger(record.mediaBlockLength) || record.mediaBlockLength < 1) return { reject: 'invalid' }
  }
  record.senderId = sender
  return { record }
}

/**
 * Which candidate's key opens `raw` (block `index` of `coreKey`).
 * @param {{ contact: string, keys: Buffer[] }[]} candidates
 * @returns {{ contact: string, blockKey: Buffer } | null}
 */
function findOwner (raw, index, coreKey, candidates, opts) {
  for (const { contact, keys } of candidates) {
    for (const k of keys) {
      const blockKey = blockKeyOf(k, coreKey, opts)
      if (openBlock(raw, index, blockKey)) return { contact, blockKey }
    }
  }
  return null
}

module.exports = {
  contactKeys,
  legacyDirectConversationId,
  blockKeyOf,
  openBlock,
  toMessage,
  findOwner,
  MAX_RECORD,
  PADDING
}
