/**
 * The O1 snapshot tooling (server/deploy/snapshot/) against a fake host tree
 * laid out like the live blind-peer VM, seeded with the secrets that host
 * really holds. Nothing here touches a real host.
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { collect, discover, loadAllowlist, denied } = require('../../server/deploy/snapshot/collect')
const { redact } = require('../../server/deploy/snapshot/redact')
const { scan, gitleaksScan } = require('../../server/deploy/snapshot/secret-scan')
const archive = require('../../server/deploy/snapshot/archive')
const { verify } = require('../../server/deploy/snapshot/verify')

const REPO = path.join(__dirname, '../..')
const SNAPSHOT = path.join(REPO, 'server/deploy/snapshot')
const PASSPHRASE = 'correct horse battery staple'
const HAS_GITLEAKS = !spawnSync('gitleaks', ['version']).error

// Values that must never reach redacted/. Built at runtime so this file holds
// none of them as a literal a scanner would flag.
const SECRETS = {
  vapid: 'Vb' + 'x'.repeat(20) + 'Q9' + 'z'.repeat(19),
  ntfy: 'tk_' + 'a1b2c3d4e5'.repeat(3).slice(0, 29),
  bcrypt: '$2a$14$' + 'A'.repeat(53),
  cloudflare: 'cf' + 'Q7'.repeat(20),
  email: 'owner@example.org',
  env: 'envsecret' + '9'.repeat(12),
  pem: '-----BEGIN ' + 'PRIVATE KEY-----\nMIIabc\n-----END ' + 'PRIVATE KEY-----'
}
const GATEWAY_KEY = 'yry' + 'b'.repeat(49)

function temporary (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-snapshot-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function put (root, logical, text) {
  const file = path.join(root, logical)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

// What the live host runs: server/<name> as of the shipped commit. M7
// rewrote invite-mailbox.js, so its shipped copy is kept as a fixture (CI
// clones shallowly, so git history isn't there to read it from).
const SHIPPED = { 'invite-mailbox.js': path.join(__dirname, 'fixtures', 'live-invite-mailbox-58f3cc7.js.txt') }

function vendored (name) {
  return [
    '// GENERATED FILE — DO NOT EDIT.', '//', '// Vendored verbatim from zappMessaging server/' + name,
    '// Source commit: 58f3cc72792d5efe663ebb4fd397f845dfcec2ac (pinned in .zapp-deps)', '//',
    '// Edit the original in zappMessaging, then regenerate:', '//   node scripts/vendor-blind-push-server.js', '',
    fs.readFileSync(SHIPPED[name] || path.join(REPO, 'server', name), 'utf8').trimEnd(), ''
  ].join('\n')
}

function host (t, { doorbell = 'wakeup' } = {}) {
  const root = temporary(t)
  put(root, '/opt/zapp-blind-push/blind-peer-server.js', "const BlindPeer = require('blind-peer')\n// a launcher that differs from upstream\n")
  for (const name of ['blind-relay.js', 'invite-mailbox.js', 'media-retention.js']) put(root, '/opt/zapp-blind-push/vendor/' + name, vendored(name))
  put(root, '/opt/zapp-blind-push/package.json', '{ "name": "zapp-blind-push-deployment" }\n')
  put(root, '/opt/zapp-blind-push/node_modules/blind-peer/index.js', fs.readFileSync(path.join(REPO, 'server/node_modules/blind-peer/index.js')))
  put(root, '/opt/zapp-blind-push/node_modules/blind-peer/package.json', fs.readFileSync(path.join(REPO, 'server/node_modules/blind-peer/package.json')))
  put(root, '/opt/zapp-blind-push/node_modules/leftpad/index.js', 'module.exports = 1\n')
  put(root, '/opt/zapp-blind-push/lib/keys-backup.js', 'module.exports = `' + SECRETS.pem + '`\n')
  put(root, '/opt/zapp-doorbell/doorbell.js', doorbell === 'wakeup'
    ? "blindPeer.wakeup.getSessions(null, { discoveryKey })\n"
    : "blindPeer.on('core-activity', (core, record) => ring(record.referrer))\n")
  put(root, '/etc/zapp-blind-push/blind-peer.json', JSON.stringify({
    storage: '/var/lib/zapp-blind-peer', port: 49737, pushGatewayKeys: [GATEWAY_KEY],
    doorbellVapidPrivateKey: SECRETS.vapid, ntfyToken: SECRETS.ntfy, ntfyUrl: 'https://u:' + SECRETS.env + '@ntfy.example/x?auth=1'
  }, null, 2))
  put(root, '/etc/zapp-blind-push/gateway.json', JSON.stringify({ certPath: '/etc/zapp-blind-push/firebase-service-account.json', notification: { title: 'Zapp', body: 'New private message' } }))
  put(root, '/etc/zapp-blind-push/firebase-service-account.json', JSON.stringify({ type: 'service_account', private_key: SECRETS.pem }))
  put(root, '/etc/ntfy/server.yml', [
    '# ntfy', 'base-url: "https://ntfy.example"', 'auth-file: /var/lib/ntfy/user.db', 'auth-default-access: deny-all',
    'web-push-public-key: BPublicKeyStaysVisible', 'web-push-private-key: ' + SECRETS.vapid,
    'web-push-email-address: ' + SECRETS.email, 'auth-users:', '  - "admin:' + SECRETS.bcrypt + ':admin"',
    'visitor-subscriber-rate-limiting: false', ''
  ].join('\n'))
  put(root, '/etc/caddy/Caddyfile', [
    '{', '  email ' + SECRETS.email, '}', 'ntfy.example {', '  tls {', '    dns cloudflare ' + SECRETS.cloudflare, '  }',
    '  handle_path /zapp-invite/* {', '    reverse_proxy 127.0.0.1:49739', '  }',
    '  basic_auth /admin/* {', '    admin ' + SECRETS.bcrypt, '  }', '  reverse_proxy 127.0.0.1:2586', '}', ''
  ].join('\n'))
  put(root, '/etc/systemd/system/zapp-blind-peer.service', [
    '[Service]', 'WorkingDirectory=/opt/zapp-blind-push',
    'ExecStart=/usr/bin/node /opt/zapp-blind-push/blind-peer-server.js /etc/zapp-blind-push/blind-peer.json',
    'Environment=NODE_ENV=production NTFY_TOKEN=' + SECRETS.env, ''
  ].join('\n'))
  put(root, '/etc/systemd/system/zapp-doorbell.service', '[Service]\nWorkingDirectory=/opt/zapp-doorbell\nExecStart=/usr/bin/node doorbell.js --auth-token ' + SECRETS.env + '\n')
  put(root, '/var/lib/zapp-blind-peer/db/CURRENT', 'MANIFEST-1\n')
  return root
}

function allowlistWith (t, extraCode = []) {
  const list = JSON.parse(fs.readFileSync(path.join(SNAPSHOT, 'allowlist.json'), 'utf8'))
  list.code.push(...extraCode)
  const file = path.join(temporary(t), 'allowlist.json')
  fs.writeFileSync(file, JSON.stringify(list))
  return loadAllowlist(file)
}

function everything (dir) {
  const out = []
  const visit = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? visit(path.join(d, e.name)) : out.push(fs.readFileSync(path.join(d, e.name), 'utf8')) }
  visit(dir)
  return out.join('\n')
}

test('discovery finds code the allowlist misses, and collecting fails until it is covered', async t => {
  const root = host(t)
  const found = discover(root, allowlistWith(t))
  assert.ok(found.units.some(u => u.path === '/etc/systemd/system/zapp-doorbell.service'))
  assert.deepEqual(found.uncovered, ['/opt/zapp-doorbell/doorbell.js'], 'the doorbell is flagged')
  assert.ok(!found.code.some(f => f.includes('node_modules')))

  const blocked = collect({ root, out: path.join(temporary(t), 'snap'), allowlist: allowlistWith(t), passphrase: PASSPHRASE })
  assert.equal(blocked.status, 3)

  const cli = spawnSync(process.execPath, [path.join(SNAPSHOT, 'collect.js'), '--discover', '--root', root], { encoding: 'utf8' })
  assert.equal(cli.status, 3)
  assert.match(cli.stdout, /NOT covered[\s\S]*\/opt\/zapp-doorbell\/doorbell\.js/)
})

test('redacted/ keeps code and structure, and no secret survives', async t => {
  const root = host(t)
  const out = path.join(temporary(t), 'snap')
  const { status, manifest, scan: result } = collect({ root, out, allowlist: allowlistWith(t, ['/opt/zapp-doorbell/*.js']), passphrase: PASSPHRASE })
  assert.equal(status, 0, JSON.stringify(result.findings))
  const redactedDir = path.join(out, 'redacted')
  const all = everything(redactedDir)
  for (const [name, value] of Object.entries(SECRETS)) assert.ok(!all.includes(value), name + ' leaked')
  // manifest.json leaves the host too; the doorbell unit's --auth-token must not ride along in it.
  const manifestText = fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')
  for (const [name, value] of Object.entries(SECRETS)) assert.ok(!manifestText.includes(value), name + ' leaked into manifest.json')
  assert.ok(manifest.units.some(u => u.execStart.some(l => /--auth-token REDACTED/.test(l))))
  assert.ok(!fs.existsSync(path.join(redactedDir, 'etc/zapp-blind-push/firebase-service-account.json')))
  assert.ok(!fs.existsSync(path.join(redactedDir, 'var')))
  assert.ok(!fs.existsSync(path.join(redactedDir, 'opt/zapp-blind-push/node_modules')))
  assert.ok(manifest.refused.some(r => r.path === '/opt/zapp-blind-push/lib/keys-backup.js' && /pem/.test(r.reason)))

  const peer = JSON.parse(fs.readFileSync(path.join(redactedDir, 'etc/zapp-blind-push/blind-peer.json'), 'utf8'))
  assert.deepEqual(peer.pushGatewayKeys, [GATEWAY_KEY], 'public keys stay')
  assert.equal(peer.storage, '/var/lib/zapp-blind-peer')
  assert.equal(peer.doorbellVapidPrivateKey, 'REDACTED')
  assert.equal(peer.ntfyUrl, 'REDACTED')
  const caddy = fs.readFileSync(path.join(redactedDir, 'etc/caddy/Caddyfile'), 'utf8')
  assert.match(caddy, /handle_path \/zapp-invite\/\* \{\n\s+reverse_proxy 127\.0\.0\.1:49739/)
  assert.match(caddy, /dns REDACTED/)
  const ntfy = fs.readFileSync(path.join(redactedDir, 'etc/ntfy/server.yml'), 'utf8')
  assert.match(ntfy, /web-push-public-key: BPublicKeyStaysVisible/)
  assert.match(ntfy, /visitor-subscriber-rate-limiting: false/)
  assert.match(ntfy, /auth-default-access: deny-all/)
  const unit = fs.readFileSync(path.join(redactedDir, 'etc/systemd/system/zapp-blind-peer.service'), 'utf8')
  assert.match(unit, /Environment=NODE_ENV=production NTFY_TOKEN=REDACTED/)
  assert.equal(fs.readFileSync(path.join(redactedDir, 'opt/zapp-doorbell/doorbell.js'), 'utf8'), fs.readFileSync(path.join(root, 'opt/zapp-doorbell/doorbell.js'), 'utf8'))
  assert.equal(fs.statSync(path.join(out, 'manifest.json')).mode & 0o077, 0, 'owner-only files')
  if (HAS_GITLEAKS) assert.equal(scan(redactedDir, { requireGitleaks: true }).clean, true)
})

test('the full snapshot is encrypted, opens only with the passphrase, and still excludes the deny list', async t => {
  const root = host(t)
  const out = path.join(temporary(t), 'snap')
  collect({ root, out, allowlist: allowlistWith(t, ['/opt/zapp-doorbell/*.js']), passphrase: PASSPHRASE })
  const sealed = fs.readFileSync(path.join(out, 'full-snapshot.zsnap'))
  assert.ok(!sealed.includes(Buffer.from(SECRETS.vapid)), 'no clear text on disk')
  assert.throws(() => archive.open(sealed, 'wrong passphrase!!'))
  const files = archive.open(sealed, PASSPHRASE)
  const byPath = new Map(files.map(f => [f.path, f.data.toString()]))
  assert.ok(byPath.get('/etc/zapp-blind-push/blind-peer.json').includes(SECRETS.vapid), 'the original config is kept, encrypted')
  assert.ok(!byPath.has('/etc/zapp-blind-push/firebase-service-account.json'))
  assert.ok(![...byPath.keys()].some(p => p.startsWith('/var/lib/') || p.includes('node_modules')))

  const extracted = temporary(t)
  archive.extract(files, extracted)
  assert.ok(fs.existsSync(path.join(extracted, 'etc/caddy/Caddyfile')))
  // A crafted path cannot climb out of the output directory.
  const inner = path.join(extracted, 'a', 'b')
  archive.extract([{ path: '../../escape', mode: 0o600, data: Buffer.from('x') }], inner)
  assert.ok(fs.existsSync(path.join(inner, 'escape')))
  assert.ok(!fs.existsSync(path.join(extracted, 'escape')))

  assert.throws(() => collect({ root, out: path.join(temporary(t), 'x'), allowlist: allowlistWith(t), passphrase: 'short' }), /SNAPSHOT_PASSPHRASE/)
  assert.throws(() => collect({ root, out, allowlist: allowlistWith(t), full: false }), /already exists/)
})

test('the secret scan catches what redaction would have missed', async t => {
  const dir = temporary(t)
  put(dir, '/etc/leaky.yml', 'thing: ' + SECRETS.vapid + '\n')
  put(dir, '/opt/app/a.js', "const password = '" + SECRETS.env + "'\n")
  put(dir, '/opt/app/b.js', 'const k = `' + SECRETS.pem + '`\n')
  const result = scan(dir)
  const rules = result.findings.map(f => f.file + ' ' + f.rule).sort()
  assert.equal(result.clean, false)
  assert.ok(rules.includes(path.join('etc', 'leaky.yml') + ' vapid-private-key'))
  assert.ok(rules.includes(path.join('opt', 'app', 'a.js') + ' assigned-secret'))
  assert.ok(rules.includes(path.join('opt', 'app', 'b.js') + ' pem-private-key'))
  assert.equal(denied('/etc/zapp-blind-push/firebase-service-account.json'), true)
  assert.equal(denied('/opt/zapp-blind-push/vapid.json'), true)
  assert.equal(denied('/opt/zapp-blind-push/blind-peer-server.js'), false)
})

test('gitleaks runs when installed', { skip: !HAS_GITLEAKS && 'gitleaks not installed' }, async t => {
  const dir = temporary(t)
  // gitleaks ignores low-entropy strings, so the token is random.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const token = Array.from(require('node:crypto').randomBytes(36), b => alphabet[b % 62]).join('')
  put(dir, '/x/creds.js', "const gh = 'ghp_" + token + "'\n")
  const result = gitleaksScan(dir)
  assert.equal(result.ran, true)
  assert.deepEqual(result.findings.map(f => f.rule), ['gitleaks:github-pat'])
  assert.equal(result.findings[0].file, path.join('x', 'creds.js'))
})

for (const doorbell of ['wakeup', 'core-activity']) {
  test('verify diffs against upstream and says whether live code reads wakeup (' + doorbell + ')', async t => {
    const root = host(t, { doorbell })
    const out = path.join(temporary(t), 'snap')
    collect({ root, out, allowlist: allowlistWith(t, ['/opt/zapp-doorbell/*.js']), passphrase: PASSPHRASE })
    const { status, report } = verify(out, { requireGitleaks: HAS_GITLEAKS })
    assert.equal(status, 0)
    const row = live => report.files.find(r => r.live === live)
    for (const name of ['blind-relay.js', 'invite-mailbox.js', 'media-retention.js']) {
      assert.equal(row('/opt/zapp-blind-push/vendor/' + name).status, 'MATCH', name)
    }
    assert.equal(row('/opt/zapp-blind-push/blind-peer-server.js').status, 'DIFFERS')
    assert.ok(report.extra.includes('/opt/zapp-doorbell/doorbell.js'), 'the doorbell is in no repository')
    assert.deepEqual(report.modules.map(m => m.status), ['MATCH', 'MATCH'], 'installed blind-peer is npm 3.12.2')
    assert.equal(report.usesWakeup, doorbell === 'wakeup')
    assert.ok(fs.existsSync(path.join(out, 'verify-report.json')))
  })
}

test('redaction is a keep-list: unknown settings are redacted', () => {
  assert.equal(JSON.parse(redact('json', '{"somethingNew":"abc","n":3,"on":true}')).somethingNew, 'REDACTED')
  assert.match(redact('yaml', 'brand-new-option: value\n'), /brand-new-option: REDACTED/)
  assert.match(redact('caddyfile', 'site {\n  mystery_directive secret-ish\n}\n'), /mystery_directive REDACTED/)
  assert.match(redact('systemd', 'ExecStart=/bin/x --password hunter22 --port 1\n'), /--password REDACTED --port 1/)
})

test('redaction closes the shapes the M1 review found', () => {
  const v = 'q7Zk2mWq9vLp'
  const unit = redact('systemd', '[Service]\nExecStart=/usr/bin/env NTFY_PASS=' + v + ' NODE_ENV=production /usr/bin/node /opt/x.js \\\n  --api-key=' + v + 'a \\\n  --token ' + v + 'b\n')
  assert.ok(!unit.includes(v), unit)
  assert.match(unit, /^\[Service\]$/m)
  assert.match(unit, /NTFY_PASS=REDACTED NODE_ENV=production \/usr\/bin\/node \/opt\/x\.js/)
  const caddy = redact('caddyfile', [
    'site {', '  reverse_proxy 127.0.0.1:1 {', '    header_up X-Api-Key ' + v, '    header_up Host {upstream_hostport}', '  }',
    '  @k header X-Api-Key ' + v, '  @q query key=' + v, '  @p path /zapp/*', '  header /x X-Custom ' + v, '}', ''
  ].join('\n'))
  assert.ok(!caddy.includes(v), caddy)
  assert.match(caddy, /header_up Host \{upstream_hostport\}/)
  assert.match(caddy, /header_up X-Api-Key REDACTED/)
  assert.match(caddy, /@p path \/zapp\/\*/)
  assert.equal(JSON.parse(redact('json', '{"privateKey":"/ab+' + v + '","certPath":"/etc/c.json"}')).privateKey, 'REDACTED')
  assert.equal(JSON.parse(redact('json', '{"certPath":"/etc/c.json"}')).certPath, '/etc/c.json')
  assert.match(redact('yaml', 'smtp-sender-pass: /' + v + '\nauth-file: /var/lib/ntfy/user.db\n'), /smtp-sender-pass: REDACTED\nauth-file: \/var\/lib\/ntfy\/user\.db/)
})
