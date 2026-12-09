'use strict'

/**
 * What a v3 writer core holds, and how a core is tied to its writer.
 *
 * Each member writes its own Hypercore per conversation, encrypted with the
 * conversation key (v2's keys, plan D8). Blocks are JSON records:
 *
 *   { v: 3, t: 'msg', id, ts, body }
 *   { v: 3, t: 'next-core', ts, core: binding }          last record of a rotated core
 *   { v: 3, t: 'group_member_added', ts, member, name, core: binding }   owner only
 *   { v: 3, t: 'group_member_removed', ts, member }       owner only
 *
 * A core binding ties a core key to an identity inside one conversation:
 *
 *   binding = { key: hex(coreKey), sig: hex(Ed25519_identity("zapp-core:v3" ‖ ctx ‖ coreKey)) }
 *
 * It travels with the core key everywhere a core key travels (the `cores`
 * frame, mailbox invites, `group_member_added`, `next-core`), so a core is
 * attributed to whoever signed its binding. Not the distributor: a group
 * owner can't pass off a core as someone else's. And it needs no block of the
 * core, which matters once the blind peer has cleared old blocks.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const { toKey } = require('./kdf')

const VERSION = 3
const CORE_PREFIX = b4a.from('zapp-core:v3')
const MAX_RECORD_BYTES = 64 * 1024
const MAX_ID_LENGTH = 64
const MAX_NAME_BYTES = 64
const HEX32 = /^[0-9a-f]{64}$/
const HEX64 = /^[0-9a-f]{128}$/

const TYPES = Object.freeze({
  MESSAGE: 'msg',
  NEXT_CORE: 'next-core',
  MEMBER_ADDED: 'group_member_added',
  MEMBER_REMOVED: 'group_member_removed'
})

function bindingBytes (ctx, coreKey) {
  return b4a.concat([CORE_PREFIX, toKey(ctx, 'ctx'), toKey(coreKey, 'core key')])
}

/** Sign that `coreKey` is our core in the conversation `ctx`. */
function signCoreBinding (identity, ctx, coreKey) {
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, bindingBytes(ctx, coreKey), identity.secretKey)
  return { key: b4a.toString(toKey(coreKey, 'core key'), 'hex'), sig: b4a.toString(sig, 'hex') }
}

/** True when `binding` is `writer`'s signed core in `ctx`. Never throws. */
function verifyCoreBinding (binding, writer, ctx) {
  try {
    if (!binding || !HEX32.test(binding.key) || !HEX64.test(binding.sig)) return false
    return sodium.crypto_sign_verify_detached(
      b4a.from(binding.sig, 'hex'),
      bindingBytes(ctx, b4a.from(binding.key, 'hex')),
      toKey(writer, 'writer')
    )
  } catch (_) {
    return false
  }
}

function normalizeBinding (binding) {
  if (!binding || typeof binding.key !== 'string' || typeof binding.sig !== 'string') return null
  const out = { key: binding.key.toLowerCase(), sig: binding.sig.toLowerCase() }
  return HEX32.test(out.key) && HEX64.test(out.sig) ? out : null
}

function isTimestamp (ts) {
  return Number.isSafeInteger(ts) && ts >= 0
}

function boundedName (name) {
  if (name === undefined || name === null) return ''
  if (typeof name !== 'string') throw new Error('record: name must be a string')
  if (b4a.byteLength(name) > MAX_NAME_BYTES) throw new Error('record: name too long')
  return name
}

/**
 * Validate a decoded record. Returns a normalized copy, or throws.
 * Unknown types are rejected rather than passed on: a later version adds its
 * types here together with the code that understands them.
 */
function validateRecord (record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('record: not an object')
  if (record.v !== VERSION) throw new Error('record: unsupported version')
  if (!isTimestamp(record.ts)) throw new Error('record: bad ts')

  switch (record.t) {
    case TYPES.MESSAGE: {
      if (typeof record.id !== 'string' || record.id.length === 0 || record.id.length > MAX_ID_LENGTH) {
        throw new Error('record: bad message id')
      }
      if (!record.body || typeof record.body !== 'object' || Array.isArray(record.body)) {
        throw new Error('record: message body must be an object')
      }
      return { v: VERSION, t: record.t, id: record.id, ts: record.ts, body: record.body }
    }
    case TYPES.NEXT_CORE: {
      const core = normalizeBinding(record.core)
      if (!core) throw new Error('record: bad next-core binding')
      return { v: VERSION, t: record.t, ts: record.ts, core }
    }
    case TYPES.MEMBER_ADDED: {
      if (typeof record.member !== 'string' || !HEX32.test(record.member.toLowerCase())) {
        throw new Error('record: bad member')
      }
      const core = record.core == null ? null : normalizeBinding(record.core)
      if (record.core != null && !core) throw new Error('record: bad member core binding')
      return {
        v: VERSION,
        t: record.t,
        ts: record.ts,
        member: record.member.toLowerCase(),
        name: boundedName(record.name),
        core
      }
    }
    case TYPES.MEMBER_REMOVED: {
      if (typeof record.member !== 'string' || !HEX32.test(record.member.toLowerCase())) {
        throw new Error('record: bad member')
      }
      return { v: VERSION, t: record.t, ts: record.ts, member: record.member.toLowerCase() }
    }
    default:
      throw new Error('record: unknown type')
  }
}

/** Build and size-check a record for appending. */
function encodeRecord (record) {
  const normalized = validateRecord(record)
  if (b4a.byteLength(JSON.stringify(normalized)) > MAX_RECORD_BYTES) throw new Error('record: too large')
  return normalized
}

function newMessageId () {
  const id = b4a.alloc(16)
  sodium.randombytes_buf(id)
  return b4a.toString(id, 'hex')
}

module.exports = {
  VERSION,
  TYPES,
  MAX_RECORD_BYTES,
  signCoreBinding,
  verifyCoreBinding,
  normalizeBinding,
  validateRecord,
  encodeRecord,
  newMessageId
}
