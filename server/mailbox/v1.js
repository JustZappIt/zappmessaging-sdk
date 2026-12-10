'use strict'

/**
 * The phones' v1 mailbox wire format, unchanged by M7: signed envelopes
 * filed under the recipient's identity key, and signed list/ack requests
 * over HTTPS (over Protomux the Noise connection is the identity). The
 * shipped phone SDK (core/lib/invite-mailbox.js at 58f3cc7) builds these
 * bytes; nothing here may change shape.
 */

const b4a = require('b4a')
const sodium = require('sodium-universal')

const SIGNING_PREFIX = b4a.from('zapp-invite-mailbox:v1')
// What the phones' client sends at most (core/lib/invite-mailbox.js).
const MAX_ENVELOPE_BYTES = 16 * 1024
const MAX_HTTP_BODY_BYTES = 32 * 1024
const AUTH_MAX_AGE_MS = 5 * 60 * 1000
const RECIPIENT_KEY = /^[0-9a-f]{64}$/

function normalizeKey (value) {
  const key = typeof value === 'string' ? value.toLowerCase() : ''
  return RECIPIENT_KEY.test(key) ? key : null
}

function validId (value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
}

function readRecipient (request) {
  const recipient = normalizeKey(request && request.recipient)
  if (!recipient) throw new Error('invalid invite mailbox recipient')
  return recipient
}

function readEnvelope (request) {
  const envelope = request && request.envelope
  if (typeof envelope !== 'string' || Buffer.byteLength(envelope) > MAX_ENVELOPE_BYTES) {
    throw new Error('invalid invite mailbox envelope')
  }
  return envelope
}

function readIds (request) {
  const ids = request && request.ids
  return Array.isArray(ids) ? ids.filter(validId) : []
}

/**
 * Check an envelope's shape and its sender signature.
 * @param {string} envelopeString
 * @param {string} recipientHex mailbox the envelope is being filed under
 * @param {string|null} expectedSender connection identity, when the transport has one
 * @returns {string} verified sender key, hex
 */
function verifyEnvelope (envelopeString, recipientHex, expectedSender) {
  let envelope
  try {
    envelope = JSON.parse(envelopeString)
  } catch (_) {
    throw new Error('invalid invite mailbox envelope')
  }
  if (!envelope || envelope.v !== 1) throw new Error('unsupported invite mailbox envelope')

  const recipient = b4a.from(recipientHex, 'hex')
  const sender = b4a.from(typeof envelope.sender === 'string' ? envelope.sender : '', 'hex')
  const ephemeralPublicKey = b4a.from(typeof envelope.epk === 'string' ? envelope.epk : '', 'hex')
  const nonce = b4a.from(typeof envelope.nonce === 'string' ? envelope.nonce : '', 'hex')
  const ciphertext = b4a.from(typeof envelope.ciphertext === 'string' ? envelope.ciphertext : '', 'hex')
  const signature = b4a.from(typeof envelope.signature === 'string' ? envelope.signature : '', 'hex')
  const senderHex = b4a.toString(sender, 'hex')

  if (recipient.byteLength !== sodium.crypto_sign_PUBLICKEYBYTES ||
      sender.byteLength !== sodium.crypto_sign_PUBLICKEYBYTES ||
      ephemeralPublicKey.byteLength !== sodium.crypto_box_PUBLICKEYBYTES ||
      nonce.byteLength !== sodium.crypto_box_NONCEBYTES ||
      ciphertext.byteLength < sodium.crypto_box_MACBYTES ||
      signature.byteLength !== sodium.crypto_sign_BYTES ||
      (expectedSender && senderHex !== expectedSender)) {
    throw new Error('malformed invite mailbox envelope')
  }

  const signed = b4a.concat([SIGNING_PREFIX, recipient, ephemeralPublicKey, nonce, ciphertext])
  if (!sodium.crypto_sign_verify_detached(signature, signed, sender)) {
    throw new Error('invite mailbox signature verification failed')
  }
  return senderHex
}

function authBytes (action, identity, timestamp, nonce, ids) {
  return b4a.from(JSON.stringify({ v: 1, action, identity, timestamp, nonce, ids }))
}

/**
 * Verify a signed v1 HTTP list/ack request and record its nonce, so a
 * captured request can't be replayed inside the freshness window.
 * @param {object} request
 * @param {string} expectedAction
 * @param {import('./nonces').NonceTable} nonces
 * @param {number} now
 * @returns {string} the authenticated identity, hex
 */
function verifyAuth (request, expectedAction, nonces, now = Date.now()) {
  const identity = normalizeKey(request && request.identity)
  const timestamp = request && request.timestamp
  const nonce = request && typeof request.nonce === 'string' ? request.nonce.toLowerCase() : ''
  const signature = b4a.from(request && typeof request.signature === 'string' ? request.signature : '', 'hex')
  const ids = request && request.ids

  if (!request || request.v !== 1 || request.action !== expectedAction || !identity ||
      !Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > AUTH_MAX_AGE_MS ||
      !/^[0-9a-f]{32}$/.test(nonce) || signature.byteLength !== sodium.crypto_sign_BYTES ||
      !Array.isArray(ids) || ids.some(id => !validId(id))) {
    throw new Error('invalid invite mailbox authentication')
  }

  // Signature first, so an unauthenticated caller can't reach the nonce table.
  if (!sodium.crypto_sign_verify_detached(
    signature,
    authBytes(expectedAction, identity, timestamp, nonce, ids),
    b4a.from(identity, 'hex')
  )) {
    throw new Error('invite mailbox authentication failed')
  }
  if (!nonces.use('v1:' + identity + ':' + nonce)) throw new Error('replayed invite mailbox request')
  return identity
}

module.exports = {
  MAX_ENVELOPE_BYTES,
  MAX_HTTP_BODY_BYTES,
  AUTH_MAX_AGE_MS,
  normalizeKey,
  validId,
  readRecipient,
  readEnvelope,
  readIds,
  verifyEnvelope,
  verifyAuth
}
