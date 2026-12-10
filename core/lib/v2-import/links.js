'use strict'

/**
 * Link-join (plan c H5) and the v2 mailbox, for the import session.
 *
 * H5 reaches groups someone else created. The person pastes a live link the
 * group's creator shared; the session asks to join with the phones' own
 * request (group-link.js createJoinRequest: signed by the link's proof key
 * and by the identity, deposited under a throwaway key in the link's
 * mailbox). The creator's phone sees a member asking again and re-sends the
 * group invite, with the current secret and a `viaLink` admission signed by
 * the link's rendezvous key, to the identity's v2 mailbox (or live, if it is
 * connected to the session). The session drains that mailbox with the
 * phones' signed list and ack and takes the invite only if it answers one
 * of its own requests. A link to a group the person created themselves gets
 * no answer: the creator's phone is the person's own old phone, which drops
 * a request from its own key (group-link-service.js:504).
 *
 * Every call goes through the session's Nym-only `call` (nym-only.js), as
 * the phones' HTTPS mailbox routes: POST /put, /list, /ack
 * (invite-mailbox.js throughHttps, the same bodies and signatures).
 */

const b4a = require('b4a')
const sodium = require('sodium-universal')
const gl = require('../group-link')
const { putInvite, drainInvites, createAuthRequest, PUT_METHOD } = require('../invite-mailbox')
const { deriveGroupChatTopic } = require('../rooms')

const HEX32 = /^[0-9a-f]{64}$/
const WAITING = new Set(['requested', 'pending_approval'])
const MAX_LINKS = 20
const MAX_PARTICIPANTS = 100

const hex = b => b4a.toString(b, 'hex')
const norm = k => (typeof k === 'string' ? k.toLowerCase().replace(/^0x/, '') : '')

function throwawayKeyPair () {
  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_keypair(publicKey, secretKey)
  return { publicKey, secretKey }
}

/**
 * The phones' mailbox request(method, body) over the session's call: reads
 * and acks signed by `keyPair` (the identity), deposits carried as is.
 */
function mailboxRequest (call, keyPair) {
  return (method, body) => call('/' + method, method === PUT_METHOD ? body : createAuthRequest(method, keyPair, body.ids || []))
}

/**
 * A join request for `link`, or why there is none. The link's secret is
 * used here and dropped: only the signed request is kept.
 * @returns {{ status: 'requested', record: object } | { status: string, linkId?: string }}
 */
function prepareJoin (link, { identity, joinerName, now }) {
  const inspected = gl.inspectLink(link, Math.floor(now / 1000))
  if (inspected.status !== 'ok') return { status: inspected.status, linkId: inspected.linkId }
  const parsed = gl.parseLink(link)
  try {
    const request = gl.createJoinRequest({
      secret: parsed.secret,
      rendezvousPublicKey: parsed.rendezvousPublicKey,
      joinerKeyPair: identity,
      joinerName,
      requestedAt: now
    })
    return {
      status: 'requested',
      record: {
        linkId: request.linkId,
        rendezvousPublicKey: hex(parsed.rendezvousPublicKey),
        nameHint: parsed.nameHint || null,
        expiresAt: parsed.expiresAt === null ? null : parsed.expiresAt * 1000,
        request,
        status: 'requested',
        sendCount: 0,
        lastSentAt: 0,
        topic: null
      }
    }
  } finally {
    parsed.secret.fill(0)
  }
}

/** Deposit the record's request in the link's mailbox, under a throwaway key. */
async function depositJoin (call, record) {
  await putInvite(mailboxRequest(call, null), throwawayKeyPair(), record.rendezvousPublicKey, record.request)
  return true
}

/** Drain the identity's v2 mailbox: `deliver(entry)` says whether each entry is finished with. */
function drainMailbox (call, identity, deliver) {
  return drainInvites(mailboxRequest(call, identity), identity, deliver)
}

/**
 * The record a signed `group_join_result` answers, and its new status; null
 * if it answers none (or doesn't verify).
 */
function joinResult (result, sender, records, self) {
  if (!result || result.type !== 'group_join_result') return null
  const record = records.find(r => r.linkId === norm(result.linkId))
  if (!record || !WAITING.has(record.status)) return null
  if (norm(sender) !== record.rendezvousPublicKey || norm(result.joinerKey) !== self) return null
  if (!gl.verifyJoinResult(result, b4a.from(record.rendezvousPublicKey, 'hex'))) return null
  return { record, status: result.status }
}

/**
 * A group invite that admits the session through one of its link requests,
 * checked as the phones check any group invite (ipc-handler.js
 * _handleGroupInvite) plus the admission signature (group-link-service.js
 * _admittedRecord). `sender` is authenticated: the mailbox envelope's
 * signer, or the Noise peer for a live invite.
 * @returns {{ record: object, group: { groupId, topic, name, creatorKey, members: string[] } } | null}
 */
function admission (invite, sender, records, self) {
  if (!invite || invite.type !== 'group_invite' || !invite.viaLink || invite.rekeyOf) return null
  const from = norm(sender)
  const groupId = norm(invite.groupId)
  const creatorKey = norm(invite.creatorKey)
  if (!HEX32.test(groupId) || norm(invite.senderKey) !== from || creatorKey !== from) return null
  if (!Array.isArray(invite.participants) || invite.participants.length > MAX_PARTICIPANTS + 1) return null
  const participants = invite.participants.map(norm)
  if (participants.some(k => !HEX32.test(k)) || !participants.includes(from) || !participants.includes(self)) return null
  const linkId = norm(invite.viaLink.linkId)
  const record = records.find(r => r.linkId === linkId)
  if (!record || !WAITING.has(record.status)) return null
  const ok = gl.verifyAdmit(invite.viaLink.admitSig, b4a.from(record.rendezvousPublicKey, 'hex'), {
    linkId, joinerKey: self, groupId, creatorKey
  })
  if (!ok) return null
  const name = typeof invite.groupName === 'string' ? invite.groupName.slice(0, 256) : (record.nameHint || null)
  const coreKey = norm(invite.localCoreKey)
  return {
    record,
    group: {
      groupId,
      topic: hex(deriveGroupChatTopic(groupId)),
      name,
      creatorKey,
      members: [...new Set(participants.filter(k => k !== self))],
      linkId,
      creatorCore: HEX32.test(coreKey) ? coreKey : null
    }
  }
}

/**
 * Whether a waiting request should go (again): first send, then daily, three
 * sends at most (as the phones). A deposit that failed waits `retryMs`.
 */
function sendDue (record, now, { resendMs = 24 * 60 * 60 * 1000, maxSends = 3, retryMs = 10 * 60 * 1000 } = {}) {
  if (!WAITING.has(record.status) || !record.request) return false
  if (record.failedAt && now - record.failedAt < retryMs) return false
  return record.sendCount === 0 || (record.sendCount < maxSends && now - record.lastSentAt >= resendMs)
}

module.exports = {
  prepareJoin,
  depositJoin,
  drainMailbox,
  joinResult,
  admission,
  sendDue,
  mailboxRequest,
  WAITING,
  MAX_LINKS
}
