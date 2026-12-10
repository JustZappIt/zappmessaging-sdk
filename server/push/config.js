'use strict'

/**
 * Configuration for the push sender. Everything has a safe default except the
 * VAPID key file and subject, which the owner supplies (deploy/push.env.example).
 * Every number is checked: a typo fails at start, not at the first push.
 */

const DAY_MS = 24 * 60 * 60 * 1000

// Push services browsers use today. A subscription's endpoint must be on one
// of these: the server never sends to any other host (no SSRF into the Pi's
// home network). A leading dot matches subdomains.
const DEFAULT_ENDPOINT_HOSTS = [
  'fcm.googleapis.com', // Chrome, Edge on Android, Brave, Opera
  'updates.push.services.mozilla.com', // Firefox
  'web.push.apple.com', // Safari, installed web apps on iOS 16.4+
  '.push.apple.com',
  '.notify.windows.com' // Edge on Windows (WNS)
]

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 8790,
  allowedOrigins: [],
  dataDir: null,
  vapidKeyFile: null,
  vapidPreviousKeyFile: null,
  vapidSubject: null,
  endpointHosts: DEFAULT_ENDPOINT_HOSTS,

  // Retention (b3): kept until notifications are turned off, or 30 days with
  // no successful delivery.
  retentionMs: 30 * DAY_MS,
  sweepIntervalMs: 60 * 60 * 1000,
  persistDebounceMs: 2000,
  maxTokenTtlMs: 31 * DAY_MS,

  // Bounds (memory and disk). An attacker can fill all of them within hours,
  // so they are sized for that: a store full to every bound, with 1 KB
  // endpoints, loads and saves within node's --max-old-space-size=256 and
  // the unit's MemoryMax=512M (deploy/zapp-push.service). 50,000
  // subscriptions and 500,000 revocations needed over 600 MB.
  maxSubscriptions: 20000,
  maxRevocationsPerSubscription: 256,
  maxRevocationsTotal: 100000,
  maxRevokeBatch: 64,
  maxBodyBytes: 8192, // a full revoke batch: 64 tokens of 60 characters
  maxEndpointBytes: 1024,
  maxTrackedTokens: 100000,

  // Abuse (g): 1 ping per 20 s per token with a small burst; a daily cap per
  // subscription; management calls per subscription; global guards.
  tokenBurst: 3,
  tokenRefillMs: 20000,
  // Pushes sent to the push service per subscription per UTC day (M5): pings
  // coalesced into one push count once. The name is kept for the deploy
  // environment (PUSH_SUBSCRIPTION_DAILY_PINGS).
  subscriptionDailyPings: 1000,
  // The share of those one token may cause, so one sender can't use up a
  // recipient's day. The client pings a member at most once per conversation
  // every 2 minutes, at most 30 pushes an hour per token: 250 is over eight
  // hours of nonstop messaging to someone who never opens Zapp, and it takes
  // four tokens to reach the daily cap.
  tokenDailyPushes: 250,
  subscriptionHourlyCalls: 60,
  registerPerMinute: 120,
  requestsPerMinute: 12000,

  // Outbound.
  pushTtlSeconds: 3600,
  pushTopic: 'msg',
  pushUrgency: 'high',
  // The notice is always "New message", so one push a minute says it all.
  coalesceMs: 60000,
  sendConcurrency: 8,
  sendQueueMax: 5000,
  sendTimeoutMs: 10000,
  hostBackoffMaxMs: 10 * 60 * 1000,

  metricsIntervalMs: 60 * 60 * 1000
})

const NUMERIC = Object.keys(DEFAULTS).filter(k => typeof DEFAULTS[k] === 'number')

function makeConfig (overrides = {}) {
  const config = { ...DEFAULTS, ...overrides }
  for (const key of NUMERIC) {
    const v = config[key]
    if (!Number.isSafeInteger(v) || v < 0) throw new Error('push config: ' + key + ' must be a non-negative integer')
  }
  if (config.port > 65535) throw new Error('push config: port out of range')
  if (!Array.isArray(config.allowedOrigins) || !config.allowedOrigins.every(isOrigin)) {
    throw new Error('push config: allowedOrigins must be https origins')
  }
  if (!Array.isArray(config.endpointHosts) || !config.endpointHosts.every(h => typeof h === 'string' && /^\.?[a-z0-9.-]+$/.test(h))) {
    throw new Error('push config: endpointHosts must be host names')
  }
  if (config.vapidSubject !== null && !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(config.vapidSubject)) {
    throw new Error('push config: vapidSubject must be a mailto: or https: URL (RFC 8292)')
  }
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(config.pushTopic)) throw new Error('push config: pushTopic must be base64url, at most 32 characters')
  if (!['very-low', 'low', 'normal', 'high'].includes(config.pushUrgency)) throw new Error('push config: bad pushUrgency')
  if (config.tokenBurst < 1 || config.sendConcurrency < 1) throw new Error('push config: burst and concurrency must be at least 1')
  return Object.freeze(config)
}

function isOrigin (s) {
  if (typeof s !== 'string') return false
  try {
    const u = new URL(s)
    return u.origin === s && (u.protocol === 'https:' || u.hostname === 'localhost')
  } catch (_) {
    return false
  }
}

/** Read the configuration from the environment (deploy/push.env.example). */
function fromEnv (env = process.env) {
  const list = (v) => v ? v.split(',').map(s => s.trim()).filter(Boolean) : undefined
  const int = (v) => v === undefined || v === '' ? undefined : Number(v)
  const o = {
    host: env.PUSH_HOST || undefined,
    port: int(env.PUSH_PORT),
    allowedOrigins: list(env.PUSH_ALLOWED_ORIGINS),
    dataDir: env.PUSH_DATA_DIR || undefined,
    vapidKeyFile: env.PUSH_VAPID_KEY_FILE || undefined,
    vapidPreviousKeyFile: env.PUSH_VAPID_PREVIOUS_KEY_FILE || undefined,
    vapidSubject: env.PUSH_VAPID_SUBJECT || undefined,
    endpointHosts: list(env.PUSH_ENDPOINT_HOSTS),
    maxSubscriptions: int(env.PUSH_MAX_SUBSCRIPTIONS),
    subscriptionDailyPings: int(env.PUSH_SUBSCRIPTION_DAILY_PINGS),
    tokenDailyPushes: int(env.PUSH_TOKEN_DAILY_PUSHES),
    registerPerMinute: int(env.PUSH_REGISTER_PER_MINUTE),
    requestsPerMinute: int(env.PUSH_REQUESTS_PER_MINUTE)
  }
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
  const config = makeConfig(o)
  if (!config.dataDir) throw new Error('push config: PUSH_DATA_DIR is required')
  if (!config.vapidKeyFile) throw new Error('push config: PUSH_VAPID_KEY_FILE is required')
  if (!config.vapidSubject) throw new Error('push config: PUSH_VAPID_SUBJECT is required')
  return config
}

module.exports = { makeConfig, fromEnv, DEFAULTS, DEFAULT_ENDPOINT_HOSTS, DAY_MS }
