'use strict'

/**
 * Configuration of the invite mailbox (v1 for phones, v3 sealed for the web;
 * v4 plan g, b3, PR M7). Every limit has a default here and an environment
 * variable in fromEnv(); the launcher logs none of the values that could
 * identify anyone.
 */

const { bytes } = require('../blind-api/config')

const DAY = 24 * 60 * 60 * 1000
const KIB = 1024
const MIB = 1024 * KIB

const DEFAULTS = Object.freeze({
  httpPort: 49739,
  httpHost: '127.0.0.1',
  // v3 routes answer browsers from these origins only. v1 routes are the
  // phones' (native HTTP, no Origin) and keep their old behaviour.
  corsOrigins: Object.freeze(['https://app.justzappit.xyz']),
  maxConnections: 256,
  requestTimeoutMs: 30 * 1000,
  // One aggregate ceiling over the phones' v1 HTTP requests, as before M7.
  maxHttpRequestsPerMinute: 600,
  // The phones' Protomux `put` (M4): bytes one source (address, IPv6 /64)
  // may send per day, checked first, then an aggregate ceiling. A phone
  // sends one envelope (16 KiB at most) per invite it can't hand over live,
  // so the byte cap is about a thousand full group invites, kept generous
  // for carrier NAT, where many phones share an address.
  protomuxPutsPerMinute: 600,
  protomuxDailyBytesPerSource: 16 * MIB,
  // The web's v3 routes: an overload guard over every request before it is
  // checked. Every web user shares the Nym exits, so a ceiling near honest
  // load would let one client 429 everyone (SR). Fairness is below.
  maxV3RequestsPerMinute: 12000,
  // v3 deposits, charged after the proof of work and only for a new box:
  // each writes a file.
  // Signed reads keep their per-identity limit only.
  v3DepositsPerMinute: 600,
  // The address a request came from, as the TLS terminator reports it. Used
  // only in memory, salted and hashed, to rank depositors for eviction;
  // never stored, never logged. '' = the socket's own address.
  sourceHeader: 'x-forwarded-for',

  // Retention (b3, D11): 30 days from deposit, for entries and for the
  // dedupe records left behind by an ack. The sweep runs on a timer.
  ttlMs: 30 * DAY,
  sweepIntervalMs: DAY,

  // Per recipient (g). v1 keeps the phones' limits.
  maxPerRecipient: 100,
  maxPerSender: 8,
  maxBytesPerRecipient: 256 * KIB,
  // v3: room for ten full group invites (96 KiB each, plan n).
  maxBytesPerRecipientV3: 1 * MIB,
  // Deposits one source may make to one recipient per day (accepted ones).
  // Counted per source, so one flooder can't use up everyone's allowance.
  dailyDepositsPerRecipient: 50,
  // Dedupe records kept per recipient (oldest dropped past this).
  maxGonePerRecipient: 1000,

  // Disk (g): 1 GB in all, charged in 4 KiB blocks per file, split so that
  // v1 and v3 each evict only within their own share (every web deposit
  // arrives from a few Nym exits, the largest sources). v1 deposits cost no
  // work, so a bigger v1 share only gives a free flood more room; 250 MB
  // still holds the phones' old 10,000-entry ceiling with every entry a full
  // 16 KB envelope in its own file (20 KiB charged). The web gets the rest.
  v1DiskBudgetBytes: 250 * 1000 * 1000,
  v3DiskBudgetBytes: 750 * 1000 * 1000,

  // Proof of work on v3 deposits: zero bits per 32 KiB unit (pow.js). The
  // web client stamps at pow.js DEPOSIT_BITS (19); raising this refuses
  // clients until they stamp harder, so change both together.
  powBits: 19,

  // Signed reads (list/ack), per identity.
  readsPerIdentityPerMinute: 30,
  metricsIntervalMs: 60 * 60 * 1000
})

function integer (value, fallback) {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invite mailbox: invalid integer ' + JSON.stringify(value))
  return n
}

function list (value, fallback) {
  if (value === undefined) return fallback
  return String(value).split(',').map(s => s.trim()).filter(Boolean)
}

/**
 * @param {Record<string, string|undefined>} env
 * @returns {object} options for attachInviteMailbox
 */
function fromEnv (env = process.env) {
  return {
    directory: env.INVITE_MAILBOX_DIR || null,
    httpPort: integer(env.INVITE_MAILBOX_HTTP_PORT, DEFAULTS.httpPort),
    httpHost: env.INVITE_MAILBOX_HTTP_HOST || DEFAULTS.httpHost,
    corsOrigins: list(env.INVITE_MAILBOX_CORS_ORIGINS, DEFAULTS.corsOrigins),
    sourceHeader: env.INVITE_MAILBOX_SOURCE_HEADER !== undefined ? env.INVITE_MAILBOX_SOURCE_HEADER.toLowerCase() : DEFAULTS.sourceHeader,
    maxHttpRequestsPerMinute: integer(env.INVITE_MAILBOX_MAX_RPM, DEFAULTS.maxHttpRequestsPerMinute),
    protomuxPutsPerMinute: integer(env.INVITE_MAILBOX_PROTOMUX_PUT_RPM, DEFAULTS.protomuxPutsPerMinute),
    protomuxDailyBytesPerSource: bytes(env.INVITE_MAILBOX_PROTOMUX_DAILY_BYTES, DEFAULTS.protomuxDailyBytesPerSource),
    maxV3RequestsPerMinute: integer(env.INVITE_MAILBOX_V3_MAX_RPM, DEFAULTS.maxV3RequestsPerMinute),
    v3DepositsPerMinute: integer(env.INVITE_MAILBOX_V3_DEPOSITS_RPM, DEFAULTS.v3DepositsPerMinute),
    maxBytesPerRecipient: bytes(env.INVITE_MAILBOX_MAX_BYTES_PER_RECIPIENT, DEFAULTS.maxBytesPerRecipient),
    maxBytesPerRecipientV3: bytes(env.INVITE_MAILBOX_V3_MAX_BYTES_PER_RECIPIENT, DEFAULTS.maxBytesPerRecipientV3),
    dailyDepositsPerRecipient: integer(env.INVITE_MAILBOX_DAILY_DEPOSITS, DEFAULTS.dailyDepositsPerRecipient),
    // Unset stays undefined, so resolve() can tell a legacy single budget
    // from the defaults.
    v1DiskBudgetBytes: bytes(env.INVITE_MAILBOX_V1_DISK_BUDGET, undefined),
    v3DiskBudgetBytes: bytes(env.INVITE_MAILBOX_V3_DISK_BUDGET, undefined),
    diskBudgetBytes: bytes(env.INVITE_MAILBOX_DISK_BUDGET, undefined),
    powBits: integer(env.INVITE_MAILBOX_POW_BITS, DEFAULTS.powBits),
    sweepIntervalMs: integer(env.INVITE_MAILBOX_SWEEP_INTERVAL_MS, DEFAULTS.sweepIntervalMs)
  }
}

/** Defaults overlaid with `opts`, with the shapes checked. */
function resolve (opts = {}) {
  const out = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    const value = opts[key]
    if (value === undefined || value === null) continue
    if (typeof DEFAULTS[key] === 'number' && !(Number.isSafeInteger(value) && value > 0) && !(key === 'powBits' && value === 0)) continue
    out[key] = value
  }
  // Earlier builds had one budget for both kinds (INVITE_MAILBOX_DISK_BUDGET).
  // A deploy that still sets it gets it split as the defaults are, never the
  // defaults silently; set beside either share's own, it is ambiguous.
  const legacy = opts.diskBudgetBytes
  if (legacy !== undefined && legacy !== null) {
    if (opts.v1DiskBudgetBytes != null || opts.v3DiskBudgetBytes != null) {
      throw new Error('invite mailbox: the single disk budget (INVITE_MAILBOX_DISK_BUDGET) is replaced by INVITE_MAILBOX_V1_DISK_BUDGET and INVITE_MAILBOX_V3_DISK_BUDGET; set only those')
    }
    if (!Number.isSafeInteger(legacy) || legacy <= 0) throw new Error('invite mailbox: invalid disk budget')
    out.v1DiskBudgetBytes = Math.floor(legacy * DEFAULTS.v1DiskBudgetBytes / (DEFAULTS.v1DiskBudgetBytes + DEFAULTS.v3DiskBudgetBytes))
    out.v3DiskBudgetBytes = legacy - out.v1DiskBudgetBytes
  }
  if (!Array.isArray(out.corsOrigins)) throw new Error('invite mailbox: corsOrigins must be a list')
  if (typeof out.sourceHeader !== 'string') throw new Error('invite mailbox: sourceHeader must be a string')
  if (out.powBits > 32) throw new Error('invite mailbox: powBits above 32')
  return out
}

module.exports = { DEFAULTS, DAY, KIB, MIB, fromEnv, resolve }
