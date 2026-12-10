'use strict'

/**
 * The push sender's configuration and key tooling: the environment is
 * checked at start, the key script writes a 0600 P-256 key and never
 * overwrites one, and the shipped env example carries no secret.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { makeConfig, fromEnv } = require('../../server/push/config')
const { VapidKey, VapidKeys } = require('../../server/push/vapid')
const { generate } = require('../../server/push/scripts/generate-vapid-key')

const deploy = path.join(__dirname, '..', '..', 'server', 'push', 'deploy')

test('fromEnv: the required values and the parsing', () => {
  assert.throws(() => fromEnv({}), /PUSH_DATA_DIR/)
  assert.throws(() => fromEnv({ PUSH_DATA_DIR: '/x' }), /VAPID_KEY_FILE/)
  assert.throws(() => fromEnv({ PUSH_DATA_DIR: '/x', PUSH_VAPID_KEY_FILE: '/k' }), /VAPID_SUBJECT/)
  const c = fromEnv({
    PUSH_DATA_DIR: '/x',
    PUSH_VAPID_KEY_FILE: '/k',
    PUSH_VAPID_SUBJECT: 'mailto:ops@example.invalid',
    PUSH_ALLOWED_ORIGINS: 'https://a.example, https://b.example',
    PUSH_PORT: '9000',
    PUSH_SUBSCRIPTION_DAILY_PINGS: '10'
  })
  assert.deepEqual(c.allowedOrigins, ['https://a.example', 'https://b.example'])
  assert.equal(c.port, 9000)
  assert.equal(c.subscriptionDailyPings, 10)
  assert.equal(c.host, '127.0.0.1', 'loopback by default')
  assert.ok(Object.isFrozen(c))
})

test('makeConfig refuses bad values', () => {
  for (const bad of [
    { port: 70000 }, { port: -1 }, { maxSubscriptions: 1.5 }, { tokenBurst: 0 }, { sendConcurrency: 0 },
    { allowedOrigins: ['http://evil.example'] }, { allowedOrigins: ['https://a.example/path'] }, { allowedOrigins: '*' },
    { vapidSubject: 'ops@example.invalid' }, { pushTopic: 'has space' }, { pushTopic: 'x'.repeat(33) }, { pushUrgency: 'urgent' },
    { endpointHosts: ['https://fcm.googleapis.com'] }
  ]) assert.throws(() => makeConfig(bad), JSON.stringify(bad))
  assert.equal(makeConfig({ pushTtlSeconds: 3600 }).pushTopic, 'msg')
})

test('generate-vapid-key: a 0600 P-256 key that loads, never overwritten', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-vapid-'))
  try {
    const file = path.join(dir, 'keys', 'vapid.pem')
    const key = generate(file)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    const loaded = VapidKey.fromFile(file)
    assert.equal(loaded.publicKeyText, key.publicKeyText)
    assert.equal(loaded.id, key.id)
    assert.throws(() => generate(file), /EEXIST/)
    assert.throws(() => generate(), /usage/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('vapid keys: only P-256 private keys; the previous key is ignored when it equals the current', () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  assert.throws(() => new VapidKey(privateKey), /P-256/)
  const { privateKey: ed } = crypto.generateKeyPairSync('ed25519')
  assert.throws(() => new VapidKey(ed), /P-256/)
  const k = VapidKey.generate()
  const keys = new VapidKeys({ current: k, previous: VapidKey.fromPem(k.toPem()) })
  assert.equal(keys.previous, null)
  assert.equal(keys.forId(k.id), k)
  assert.equal(keys.forId('0000000000000000'), null)
})

test('the deploy files carry no secret and mark what the owner supplies', () => {
  const env = fs.readFileSync(path.join(deploy, 'push.env.example'), 'utf8')
  assert.doesNotMatch(env, /BEGIN (EC )?PRIVATE KEY/)
  assert.match(env, /OWNER/)
  const wg = fs.readFileSync(path.join(deploy, 'wg0.pi.conf.example'), 'utf8')
  assert.match(wg, /PrivateKey = OWNER-SUPPLIES/)
  assert.doesNotMatch(wg, /PrivateKey = [A-Za-z0-9+/]{43}=/)
  const caddy = fs.readFileSync(path.join(deploy, 'Caddyfile.pi.example'), 'utf8')
  assert.doesNotMatch(caddy.replace(/#.*$/gm, ''), /\blog\b/, 'no access log')
  const unit = fs.readFileSync(path.join(deploy, 'zapp-push.service'), 'utf8')
  assert.match(unit, /^User=zapp-push$/m)
  assert.match(unit, /^NoNewPrivileges=yes$/m)
})
