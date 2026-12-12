/**
 * The O2 deployment kit (server/deploy/): the env templates cover every
 * variable the server code reads and parse with it, the alert forwarder
 * picks the right journal lines, and the no-log check passes a clean host
 * and fails a logging one. Everything runs against files; no host is touched.
 */

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { scan, main } = require('../../server/deploy/alert/o2-alert')
const { builtinScan } = require('../../server/deploy/snapshot/secret-scan')

const SERVER = path.join(__dirname, '../../server')
const DEPLOY = path.join(SERVER, 'deploy')
const HAS_BASH = !spawnSync('bash', ['--version']).error

function temporary (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-o2-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Variable names a source file reads from `env.` / `process.env.`. */
function readsEnv (file, prefix) {
  const text = fs.readFileSync(path.join(SERVER, file), 'utf8')
  return [...new Set([...text.matchAll(/env\.([A-Z][A-Z0-9_]+)/g)].map(m => m[1]))]
    .filter(name => name.startsWith(prefix))
}

/** KEY=value pairs of an env template; `commented` includes `#KEY=` lines. */
function template (file, { commented = false } = {}) {
  const out = {}
  for (const line of fs.readFileSync(path.join(SERVER, file), 'utf8').split('\n')) {
    const m = (commented ? /^#?([A-Z][A-Z0-9_]+)=(.*)$/ : /^([A-Z][A-Z0-9_]+)=(.*)$/).exec(line)
    if (m) out[m[1]] = m[2].replace(/\s+\(.*$/, '')
  }
  return out
}

test('o2 env templates name every variable the code reads', () => {
  const cases = [
    ['deploy/vm/blind-api.env.example', [...readsEnv('blind-api/config.js', 'BLIND_API_'), ...readsEnv('blind-peer-relay.js', '')]],
    // INVITE_MAILBOX_DISK_BUDGET is the legacy single budget: named in a comment, never set.
    ['deploy/vm/mailbox.env.example', readsEnv('mailbox/config.js', 'INVITE_MAILBOX_').filter(n => n !== 'INVITE_MAILBOX_DISK_BUDGET')],
    ['push/deploy/push.env.example', readsEnv('push/config.js', 'PUSH_')]
  ]
  for (const [file, names] of cases) {
    assert.ok(names.length > 5, file + ': found the variables')
    const keys = template(file, { commented: true })
    for (const name of names) assert.ok(name in keys, file + ' lacks ' + name)
  }
  assert.match(fs.readFileSync(path.join(SERVER, 'deploy/vm/mailbox.env.example'), 'utf8'), /INVITE_MAILBOX_DISK_BUDGET beside/)
})

test('o2 env templates parse and hold the launch values', () => {
  const blindApi = require('../../server/blind-api/config')
  const mailbox = require('../../server/mailbox/config')
  const filled = env => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace(/CHANGE_ME_[A-Z0-9_]+/g, '192.0.2.10')]))

  const apiEnv = template('deploy/vm/blind-api.env.example')
  assert.equal(apiEnv.BLIND_API_V2_SWEEP_FROM, undefined, 'the v2 sweep stays unset until W17 is dated')
  const api = blindApi.resolve(blindApi.fromEnv(filled(apiEnv)))
  assert.equal(api.httpHost, '127.0.0.1')
  assert.deepEqual(api.corsOrigins, ['https://app.justzappit.xyz'])
  assert.equal(api.maxHeldMediaCores, 4000)
  assert.equal(api.heldAlertPercent, 50)
  assert.equal(api.v2SweepFrom, null)
  assert.equal(api.compactIntervalMs, 24 * 60 * 60 * 1000)
  assert.deepEqual(api.hostCaps, { '192.0.2.10': 10 * 1000 ** 3 })

  const box = mailbox.resolve(mailbox.fromEnv(filled(template('deploy/vm/mailbox.env.example'))))
  assert.equal(box.httpHost, '127.0.0.1')
  assert.deepEqual(box.corsOrigins, ['https://app.justzappit.xyz'])
  assert.equal(box.v1DiskBudgetBytes, 250 * 1000 * 1000)
  assert.equal(box.v3DiskBudgetBytes, 750 * 1000 * 1000)
  assert.equal(box.sourceHeader, 'x-forwarded-for')
})

test('o2 kit files hold placeholders, no secrets and no Caddy log directive', () => {
  const findings = builtinScan(DEPLOY).filter(f => !String(f.file || f.path || '').includes('snapshot'))
  assert.deepEqual(findings, [])
  for (const file of ['deploy/vm/Caddyfile.vm.example', 'deploy/relay-box/Caddyfile.relay.example', 'push/deploy/Caddyfile.pi.example']) {
    const text = fs.readFileSync(path.join(SERVER, file), 'utf8')
    // Only the global `log default {` that drops loggers; no site logs.
    assert.doesNotMatch(text.replace(/^\s*log default \{$/m, ''), /^\s*log(\s|\{|$)/m, file)
  }
  assert.match(fs.readFileSync(path.join(SERVER, 'deploy/relay-box/Caddyfile.relay.example'), 'utf8'), /^\s*exclude http\.log\.error layer4$/m)
  assert.match(fs.readFileSync(path.join(SERVER, 'push/deploy/Caddyfile.pi.example'), 'utf8'), /^\s*bind 10\.66\.0\.2$/m)
})

test('o2-alert forwards the alert line and counter rises only', () => {
  const metrics = (counters, gauges = {}) => 'blind api metrics ' + JSON.stringify({ counters, gauges })
  const counters = ['holdRefused.full', 'purged.lapsed', 'dedupeDropped']
  const first = scan([
    'blind-peer ready: abc',
    metrics({ 'holdRefused.full': 0, 'http.ok': 9 }),
    'blind api alert: text holds at 50% of their quota (125000 of 250000)',
    metrics({ 'holdRefused.full': 3, 'purged.lapsed': 2 }),
    'invite mailbox metrics ' + JSON.stringify({ counters: {}, gauges: { dedupeDropped: 5 } }),
    'Blind relay session error: blind api alert: not the API\'s own line'
  ], {}, counters)
  assert.deepEqual(first.messages, [
    'blind api alert: text holds at 50% of their quota (125000 of 250000)',
    'blind api holdRefused.full +3 (now 3)',
    'blind api purged.lapsed +2 (now 2)',
    'invite mailbox dedupeDropped +5 (now 5)'
  ])

  const same = scan([metrics({ 'holdRefused.full': 3, 'purged.lapsed': 2 })], first.state, counters)
  assert.deepEqual(same.messages, [], 'no rise, no alert')

  const restarted = scan([metrics({ 'holdRefused.full': 1, 'purged.lapsed': 2 }), 'blind api metrics {broken'], same.state, counters)
  assert.deepEqual(restarted.messages, ['blind api holdRefused.full +1 (now 1)'], 'a lower value is a restart')
})

test('o2-alert dry run against a journal file', async t => {
  const dir = temporary(t)
  const journal = path.join(dir, 'journal.txt')
  fs.writeFileSync(journal, [
    'blind api metrics {"counters":{"holdRefused.media-full":4},"gauges":{"heldMediaPercent":51}}',
    'blind api alert: media holds at 50% of their quota (2000 of 4000)'
  ].join('\n'))
  const env = { ALERT_STATE_DIR: path.join(dir, 'state') }
  const out = []
  const write = process.stdout.write
  process.stdout.write = chunk => { out.push(String(chunk)); return true }
  try {
    await main(['--journal-file', journal, '--dry-run'], env)
    await main(['--journal-file', journal, '--dry-run'], env)
  } finally {
    process.stdout.write = write
  }
  const text = out.join('')
  assert.match(text, /holdRefused\.media-full \+4 \(now 4\)/)
  assert.equal(text.match(/media holds at 50%/g).length, 2, 'the alert line is forwarded each time it is read')
  assert.equal(text.match(/media-full \+4/g).length, 1, 'a counter is forwarded once per rise')
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'state/counters.json'), 'utf8')), { 'blind api:holdRefused.media-full': 4 })
  await assert.rejects(main(['--journal-file', journal], env), /ALERT_WEBHOOK_URL/)
})

test('o2-nolog-check passes a clean host and fails a logging one', { skip: !HAS_BASH }, t => {
  const dir = temporary(t)
  const file = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name) }
  const run = (...args) => spawnSync('bash', [path.join(DEPLOY, 'o2-nolog-check.sh'), 'vm', ...args, '--own-ips', '198.51.100.7'], { encoding: 'utf8' })

  const clean = run(
    '--caddyfile', path.join(DEPLOY, 'vm/Caddyfile.vm.example'),
    '--journal', file('clean.txt', [
      'blind-peer ready: yry' + 'b'.repeat(49),
      'invite mailbox sweep {"removed":0}',
      'blind api metrics {"counters":{"http.ok":12,"holdRefused.full":0},"gauges":{"heldTextPercent":1}}',
      'started at 12:34:56 on 198.51.100.7'
    ].join('\n')),
    '--caddy-journal', file('caddy.txt', '{"level":"info","msg":"serving initial configuration"}')
  )
  assert.equal(clean.status, 0, clean.stdout + clean.stderr)
  assert.match(clean.stdout, /PASSED/)

  const dirty = run(
    '--caddyfile', file('Caddyfile', 'x.invalid {\n\tlog\n\treverse_proxy 127.0.0.1:1\n}\n'),
    '--journal', file('dirty.txt', [
      'Blind relay session error: connect to 203.0.113.9:4000 failed',
      'blind api metrics {"counters":{"' + 'ab'.repeat(16) + '":1},"gauges":{}}'
    ].join('\n')),
    '--caddy-journal', file('caddy-dirty.txt', '{"logger":"http.log.access","remote_ip":"203.0.113.9"}')
  )
  assert.equal(dirty.status, 1)
  assert.match(dirty.stdout, /FAIL {2}caddy: a log directive/)
  assert.match(dirty.stdout, /FAIL {2}journal .*IP address/)
  assert.match(dirty.stdout, /203\.0\.113\.9/)
  assert.match(dirty.stdout, /FAIL {2}metrics/)
  assert.match(dirty.stdout, /FAIL {2}caddy journal: access-log/)

  // IPv6 in any form, and Caddy's error loggers, which name the client.
  const v6 = run(
    '--caddyfile', path.join(DEPLOY, 'relay-box/Caddyfile.relay.example'),
    '--journal', file('v6.txt', 'connect to 2001:db8:1::5 failed\nprefix 2001:db8::\n'),
    '--caddy-journal', file('caddy-err.txt', '{"level":"warn","logger":"layer4","msg":"matching connection","remote":"203.0.113.9:4000"}')
  )
  assert.equal(v6.status, 1)
  assert.match(v6.stdout, /PASS {2}caddy: no log directive/)
  assert.match(v6.stdout, /2001:db8:1::5/)
  assert.match(v6.stdout, /2001:db8::/)
  assert.match(v6.stdout, /FAIL {2}caddy journal: client addresses in error lines/)
})

test('o2-nolog-check reads access logging from the adapted config', { skip: !HAS_BASH }, t => {
  const dir = temporary(t)
  const file = (name, text, mode) => { fs.writeFileSync(path.join(dir, name), text, { mode }); return path.join(dir, name) }
  // A stand-in for `caddy adapt` that prints the JSON in $ADAPTED.
  fs.mkdirSync(path.join(dir, 'bin'))
  fs.writeFileSync(path.join(dir, 'bin/caddy'), '#!/bin/sh\ncat "$ADAPTED"\n', { mode: 0o755 })
  const journal = file('j.txt', 'blind api metrics {"counters":{"http.ok":1},"gauges":{}}')
  const run = adapted => spawnSync('bash', [path.join(DEPLOY, 'o2-nolog-check.sh'), 'relay',
    '--caddyfile', path.join(DEPLOY, 'relay-box/Caddyfile.relay.example'), '--journal', journal, '--caddy-journal', journal, '--own-ips', '198.51.100.7'],
  { encoding: 'utf8', env: { ...process.env, PATH: path.join(dir, 'bin') + path.delimiter + process.env.PATH, ADAPTED: file('adapted.json', JSON.stringify(adapted)) } })

  const runtimeOnly = run({ logging: { logs: { default: { exclude: ['http.log.error', 'layer4'] } } }, apps: { http: { servers: { srv0: { listen: [':8443'] } } } } })
  assert.equal(runtimeOnly.status, 0, runtimeOnly.stdout)
  assert.match(runtimeOnly.stdout, /PASS {2}caddy: the adapted config/)

  const access = run({ apps: { http: { servers: { srv0: { listen: [':8443'], logs: { logger_names: { 'x.invalid': ['log0'] } } } } } } })
  assert.equal(access.status, 1)
  assert.match(access.stdout, /FAIL {2}caddy: access logging on in the adapted config .*srv0/)
})
