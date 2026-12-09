'use strict'

/**
 * Rotating secret topics (plan b2 point 11).
 *
 * topicKey(day) = KH(secret, "zapp-topic:v3:" ‖ uint32BE(day))
 * topic(day)    = discoveryKey(topicKey(day))        (what the DHT sees)
 *
 * The day boundary is shifted by a per-conversation secret offset,
 * KH(secret, "zapp-topic-offset:v3") read as a big-endian uint48, mod 24 h.
 * Conversations therefore don't all switch at the same moment, and both sides
 * agree on the switch because the offset comes from the shared secret.
 *
 * There is no overlap window: at the switch a client leaves the old topic and
 * joins the new one with a fresh per-session key (session.js), so nothing on
 * the network ties two days together.
 */

const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { kh, toKey, LABEL, readUintBE, writeUintBE } = require('./kdf')

const DAY_MS = 24 * 60 * 60 * 1000

/** The conversation's secret offset into the UTC day, in ms (0 ≤ offset < 24 h). */
function topicOffset (secret) {
  const digest = kh(toKey(secret, 'conversation secret'), LABEL.TOPIC_OFFSET)
  // 48 bits keep the modulo bias below 2^-20.
  const value = readUintBE(digest, 0, 6)
  return value % DAY_MS
}

/** The topic-day a timestamp falls in, for this conversation. */
function dayIndex (secret, now, offset = topicOffset(secret)) {
  if (!Number.isFinite(now) || now < 0) throw new Error('dayIndex: bad time')
  return Math.floor((now - offset) / DAY_MS)
}

function encodeDay (day) {
  if (!Number.isInteger(day) || day < 0 || day > 0xffffffff) throw new Error('topic day out of range')
  return writeUintBE(b4a.alloc(4), day, 0, 4)
}

/** The secret topic key of one day. Seals that day's hellos (kdf.helloKey). */
function topicKey (secret, day) {
  return kh(toKey(secret, 'conversation secret'), b4a.concat([b4a.from(LABEL.TOPIC), encodeDay(day)]))
}

/** The 32-byte topic a client announces and looks up on the DHT for that day. */
function topicFor (secret, day) {
  return crypto.discoveryKey(topicKey(secret, day))
}

/** When the day that contains `now` ends, i.e. the next switch, in epoch ms. */
function nextSwitchAt (secret, now, offset = topicOffset(secret)) {
  return offset + (dayIndex(secret, now, offset) + 1) * DAY_MS
}

/** Everything a session needs for the day containing `now`. */
function currentTopic (secret, now) {
  const offset = topicOffset(secret)
  const day = dayIndex(secret, now, offset)
  const key = topicKey(secret, day)
  return {
    day,
    topicKey: key,
    topic: crypto.discoveryKey(key),
    switchAt: offset + (day + 1) * DAY_MS
  }
}

module.exports = { DAY_MS, topicOffset, dayIndex, topicKey, topicFor, nextSwitchAt, currentTopic }
