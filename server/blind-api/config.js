'use strict'

/**
 * Configuration of the v3 blind-peer API (plan b2, b3, g; PR M8). Every limit
 * has a default here and an environment variable in fromEnv(), and the
 * launcher logs none of the values that could identify anyone.
 */

const DAY = 24 * 60 * 60 * 1000
const MB = 1000 * 1000

const DEFAULTS = Object.freeze({
  httpPort: 49741,
  httpHost: '127.0.0.1',
  // The web app's origin only (plan b2 point 9). Requests without an Origin
  // header (mixFetch, curl) are not browser requests and CORS doesn't apply.
  corsOrigins: Object.freeze(['https://app.justzappit.xyz']),
  maxBodyBytes: 16 * 1024,
  maxConnections: 256,
  requestTimeoutMs: 10 * 1000,

  // Retention (b3, D11): one cap for every block, record and stub.
  capMs: 30 * DAY,
  // A hold whose core never sends a block is purged after this.
  idleHoldMs: 60 * 60 * 1000,
  // Arrival checkpoints are coalesced to one per core per interval; a block
  // can therefore be cleared up to one interval before its 30 days are up.
  checkpointIntervalMs: 60 * 60 * 1000,
  maxCheckpoints: 800,
  sweepIntervalMs: 60 * 60 * 1000,
  // Least time between two RocksDB compactions, run after a sweep that
  // deleted something, so deleted bytes leave the disk (compaction.js).
  // 0 = never: the 30-day promise then rests on RocksDB's own compactions.
  compactIntervalMs: DAY,
  // D12: the v2 sweep starts at W17 + 30 days, by configuration. null = off.
  v2SweepFrom: null,

  // Abuse (g).
  powBits: 18,
  // Text holds at once. Photos (v2 holds of kind 'media') have their own
  // quota below, so they can never fill this one.
  maxHeldCores: 250000,
  // Photo holds at once. A media hold declares at most one 1 MiB unit, so
  // this bounds held photo bytes at about 4.2 GB, under half the default
  // 10 GB mirror ceiling: photos alone can't push the mirror into eviction.
  // Raise it together with BLIND_PEER_MAX_STORAGE.
  maxHeldMediaCores: 4000,
  // One aggregate alert line, and an `alert.*` counter, when either quota
  // reaches this share (and again after it falls below nine tenths of it).
  heldAlertPercent: 50,
  maxStubs: 2000000,
  hostDailyBytes: 200 * MB,
  // What a new v2 record costs its host against that cap (3,125 a day at the
  // defaults; a phone makes a few).
  newRecordBytes: 64 * 1000,
  // Hosts that front many users (the web app's dht-relay): their own cap.
  // Not Nym exits: web replication reaches the blind peer through the relay,
  // so an exit's address here would only raise the cap for raw UDP tunnelled
  // through a Nym IP-router exit.
  hostCaps: Object.freeze({}),
  // A guard against overload only, over every request before it is checked.
  // Every web user shares the Nym exits and the relay, so a ceiling near
  // honest load would let one client 429 everyone (SR): the fairness limits
  // are below, charged only once a request has proved something.
  maxRequestsPerMinute: 12000,
  // Holds for core keys the API has no record or stub of, charged after the
  // writer's signature and proof of work. Releases of such cores (no proof
  // of work) have their own bucket at this rate. Renewals and acks of cores
  // already held never touch either. Text and media each have their own
  // pair of buckets at this rate, so a burst of photos never delays text.
  newCoresPerMinute: 1200,
  holdsPerCorePerMinute: 20,
  acksPerTokenPerMinute: 10,
  acksPerCorePerMinute: 120,
  // v2 registrations that create a record carrying a referrer.
  referrerAddsPerKeyPerHour: 120,
  referrerAddsPerReferrerPerHour: 300,
  // The signed history listing (M9). A full listing is two pages; W7 may
  // send each up to three times. The nonce table outlives any flood the
  // aggregate limit lets through while a nonce is remembered, two 5-minute
  // windows (12,000 × 10 < 125,000).
  historyPerIdentityPerMinute: 10,
  historyMaxCores: 200,
  historyPageSize: 100,
  historyScanLimit: 1000,
  historyMaxNonces: 125000,
  metricsIntervalMs: 60 * 60 * 1000
})

const SCALE = { b: 1, kb: 1000, mb: MB, gb: 1000 * MB }

function bytes (value, fallback) {
  if (value === undefined || value === '') return fallback
  const match = /^(\d+)\s*(b|kb|mb|gb)?$/i.exec(String(value).trim())
  if (!match) throw new Error('blind api: invalid byte size ' + JSON.stringify(value))
  return Number(match[1]) * SCALE[(match[2] || 'b').toLowerCase()]
}

function integer (value, fallback) {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('blind api: invalid integer ' + JSON.stringify(value))
  return n
}

function list (value, fallback) {
  if (value === undefined) return fallback
  return String(value).split(',').map(s => s.trim()).filter(Boolean)
}

function date (value) {
  if (!value) return null
  const at = /^\d+$/.test(value) ? Number(value) : Date.parse(value)
  if (!Number.isSafeInteger(at) || at <= 0) throw new Error('blind api: invalid date ' + JSON.stringify(value))
  return at
}

/** "ip=200mb,ip=10gb" → { ip: bytes } */
function hostCaps (value) {
  const out = {}
  for (const item of list(value, [])) {
    const [host, size] = item.split('=')
    if (!host || !size) throw new Error('blind api: invalid host cap ' + JSON.stringify(item))
    out[host.trim()] = bytes(size)
  }
  return out
}

/**
 * @param {Record<string, string|undefined>} env
 * @returns {object} options for attachBlindApi
 */
function fromEnv (env = process.env) {
  return {
    httpPort: integer(env.BLIND_API_HTTP_PORT, DEFAULTS.httpPort),
    httpHost: env.BLIND_API_HTTP_HOST || DEFAULTS.httpHost,
    corsOrigins: list(env.BLIND_API_CORS_ORIGINS, DEFAULTS.corsOrigins),
    directory: env.BLIND_API_DIR || null,
    powBits: integer(env.BLIND_API_POW_BITS, DEFAULTS.powBits),
    v2SweepFrom: date(env.BLIND_API_V2_SWEEP_FROM),
    hostDailyBytes: bytes(env.BLIND_API_HOST_DAILY_BYTES, DEFAULTS.hostDailyBytes),
    hostCaps: hostCaps(env.BLIND_API_HOST_CAPS),
    maxHeldCores: integer(env.BLIND_API_MAX_HELD_CORES, DEFAULTS.maxHeldCores),
    maxHeldMediaCores: integer(env.BLIND_API_MAX_HELD_MEDIA_CORES, DEFAULTS.maxHeldMediaCores),
    heldAlertPercent: integer(env.BLIND_API_HELD_ALERT_PERCENT, DEFAULTS.heldAlertPercent),
    maxRequestsPerMinute: integer(env.BLIND_API_MAX_RPM, DEFAULTS.maxRequestsPerMinute),
    newCoresPerMinute: integer(env.BLIND_API_NEW_CORES_RPM, DEFAULTS.newCoresPerMinute),
    historyPerIdentityPerMinute: integer(env.BLIND_API_HISTORY_RPM, DEFAULTS.historyPerIdentityPerMinute),
    sweepIntervalMs: integer(env.BLIND_API_SWEEP_INTERVAL_MS, DEFAULTS.sweepIntervalMs),
    compactIntervalMs: integer(env.BLIND_API_COMPACT_INTERVAL_MS, DEFAULTS.compactIntervalMs)
  }
}

/** Defaults overlaid with `opts`, with the shapes checked. */
function resolve (opts = {}) {
  const out = { ...DEFAULTS }
  for (const [key, value] of Object.entries(opts)) if (value !== undefined && value !== null) out[key] = value
  if (opts.v2SweepFrom === null) out.v2SweepFrom = null
  if (!Array.isArray(out.corsOrigins)) throw new Error('blind api: corsOrigins must be a list')
  if (out.powBits > 32) throw new Error('blind api: powBits above 32')
  if (!(out.capMs > 0)) throw new Error('blind api: capMs must be positive')
  if (!Number.isSafeInteger(out.heldAlertPercent) || out.heldAlertPercent < 1 || out.heldAlertPercent > 100) {
    throw new Error('blind api: heldAlertPercent must be 1 to 100')
  }
  if (!Number.isSafeInteger(out.compactIntervalMs) || out.compactIntervalMs < 0) throw new Error('blind api: compactIntervalMs must be a non-negative integer')
  for (const key of ['newCoresPerMinute', 'historyPerIdentityPerMinute', 'historyMaxCores', 'historyPageSize', 'historyScanLimit', 'historyMaxNonces']) {
    if (!Number.isSafeInteger(out[key]) || out[key] < 1) throw new Error('blind api: ' + key + ' must be a positive integer')
  }
  return out
}

module.exports = { DEFAULTS, DAY, fromEnv, resolve, bytes }
