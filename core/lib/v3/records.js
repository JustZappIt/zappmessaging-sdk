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
 *   { v: 3, t: 'group_renamed', ts, name }                owner only
 *
 * A core binding ties a core key to an identity inside one conversation, and
 * is signed from both ends:
 *
 *   binding = {
 *     key:    hex(coreKey),
 *     sig:    hex(Ed25519_identity("zapp-core:v3" ‖ ctx ‖ coreKey)),
 *     signer: hex(the core's manifest signer key),
 *     proof:  hex(Ed25519_signer("zapp-core-writer:v3" ‖ ctx ‖ identity))
 *   }
 *   with coreKey = Hypercore.key(signer): a quorum-1, single ed25519 manifest
 *
 * `sig` says the identity claims the core; `proof` says the core's own key
 * agrees. Without the proof any member could sign a binding over another
 * member's core key and have that member's messages filed under its own name.
 *
 * It travels with the core key everywhere a core key travels (the `cores`
 * frame, mailbox invites, `group_member_added`, `next-core`), so a core is
 * attributed to its writer, never to whoever passed it on or claimed it. And
 * it needs no block of the core, which matters once the blind peer has
 * cleared old blocks.
 */

const sodium = require('sodium-universal')
const b4a = require('b4a')
const Hypercore = require('hypercore')
const { toKey } = require('./kdf')

const VERSION = 3
const CORE_PREFIX = b4a.from('zapp-core:v3')
const WRITER_PREFIX = b4a.from('zapp-core-writer:v3')
const MAX_RECORD_BYTES = 64 * 1024
const MAX_ID_LENGTH = 64
const MAX_NAME_BYTES = 64
const HEX32 = /^[0-9a-f]{64}$/
const HEX64 = /^[0-9a-f]{128}$/

const TYPES = Object.freeze({
  MESSAGE: 'msg',
  NEXT_CORE: 'next-core',
  MEMBER_ADDED: 'group_member_added',
  MEMBER_REMOVED: 'group_member_removed',
  RENAMED: 'group_renamed'
})

function bindingBytes (ctx, coreKey) {
  return b4a.concat([CORE_PREFIX, toKey(ctx, 'ctx'), toKey(coreKey, 'core key')])
}

function proofBytes (ctx, identity) {
  return b4a.concat([WRITER_PREFIX, toKey(ctx, 'ctx'), toKey(identity, 'identity')])
}

/** The key of a quorum-1 core whose single ed25519 signer is `signer`. */
function coreKeyOf (signer) {
  return Hypercore.key(toKey(signer, 'core signer'), { version: 1 })
}

/**
 * Sign that the core of `coreKeyPair` (our writer core's key pair) is ours in
 * the conversation `ctx`.
 */
function signCoreBinding (identity, ctx, coreKeyPair) {
  const coreKey = coreKeyOf(coreKeyPair.publicKey)
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, bindingBytes(ctx, coreKey), identity.secretKey)
  const proof = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(proof, proofBytes(ctx, identity.publicKey), coreKeyPair.secretKey)
  return {
    key: b4a.toString(coreKey, 'hex'),
    sig: b4a.toString(sig, 'hex'),
    signer: b4a.toString(coreKeyPair.publicKey, 'hex'),
    proof: b4a.toString(proof, 'hex')
  }
}

/** True when `binding` is `writer`'s signed core in `ctx`. Never throws. */
function verifyCoreBinding (binding, writer, ctx) {
  try {
    const b = normalizeBinding(binding)
    if (!b) return false
    const key = b4a.from(b.key, 'hex')
    const signer = b4a.from(b.signer, 'hex')
    const identity = toKey(writer, 'writer')
    return b4a.equals(coreKeyOf(signer), key) &&
      sodium.crypto_sign_verify_detached(b4a.from(b.sig, 'hex'), bindingBytes(ctx, key), identity) &&
      sodium.crypto_sign_verify_detached(b4a.from(b.proof, 'hex'), proofBytes(ctx, identity), signer)
  } catch (_) {
    return false
  }
}

function normalizeBinding (binding) {
  if (!binding || typeof binding.key !== 'string' || typeof binding.sig !== 'string' ||
      typeof binding.signer !== 'string' || typeof binding.proof !== 'string') return null
  const out = {
    key: binding.key.toLowerCase(),
    sig: binding.sig.toLowerCase(),
    signer: binding.signer.toLowerCase(),
    proof: binding.proof.toLowerCase()
  }
  return HEX32.test(out.key) && HEX64.test(out.sig) && HEX32.test(out.signer) && HEX64.test(out.proof) ? out : null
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

// Controls, bidi overrides, marks and isolates, and invisible characters: in a
// name they can reorder or hide the text around it (W12's audit). ZWJ and
// ZWNJ stay, for emoji and for scripts that need them.
const UNSAFE_NAME = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb]/ // eslint-disable-line no-control-regex

/** A name others are shown (a group's new name, a link's hint): free text without those. */
function isSafeName (name) {
  return typeof name === 'string' && !UNSAFE_NAME.test(name)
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
    case TYPES.RENAMED: {
      const name = boundedName(record.name)
      if (!isSafeName(name)) throw new Error('record: name has control or invisible characters')
      return { v: VERSION, t: record.t, ts: record.ts, name }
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
  newMessageId,
  isSafeName
}
