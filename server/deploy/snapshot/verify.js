#!/usr/bin/env node
'use strict'

/**
 * O1 off-host check of a snapshot made by collect.js. Run in this repo, on the
 * owner's machine, after copying the snapshot's redacted/, manifest.json and
 * scan.json down (never the .zsnap).
 *
 *   node server/deploy/snapshot/verify.js SNAPSHOT_DIR [--android-repo PATH]
 *
 * 1. Secret scan again: gitleaks (required; --no-gitleaks to skip, which also
 *    means the result must not be committed) plus the built-in rules.
 * 2. Diff every known file against the upstream it should equal
 *    (expected-upstream.json): the Android repo's deployment copy, or this
 *    repo's server/ at the shipped commit for vendored modules. Config
 *    templates are compared after redacting the upstream example the same way.
 *    With --android-repo the differences are printed as unified diffs.
 * 3. Lists code in the snapshot that no repository has: the doorbell and the
 *    register-push-endpoint responder are expected here.
 * 4. Checks the installed blind-peer is byte-identical to npm 3.12.2.
 * 5. Says whether any live code reads wakeup. If it does, the doorbell trigger
 *    must move to server/doorbell-trigger.js before G1.
 *
 * Writes SNAPSHOT_DIR/verify-report.json. Exit: 0 clean, 2 secrets found or
 * the scan could not run, 1 error.
 *
 *   node server/deploy/snapshot/verify.js --write-expected --android-repo PATH [--android-ref REF]
 *       regenerates expected-upstream.json (maintainers only)
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { spawnSync } = require('child_process')
const { redact } = require('./redact')
const { scan, scanFile, walk } = require('./secret-scan')

const REPO = path.resolve(__dirname, '../../..')
const EXPECTED_FILE = path.join(__dirname, 'expected-upstream.json')
const SDK_REF = '58f3cc72792d5efe663ebb4fd397f845dfcec2ac'
const DEPLOY = 'docs/notifications/deployment/blind-push/'
const OPT = '/opt/zapp-blind-push/'

// live path -> where its upstream lives. `kind` set means a redacted template.
const MAP = [
  { live: OPT + 'blind-peer-server.js', repo: 'android', path: DEPLOY + 'blind-peer-server.js' },
  { live: OPT + 'vendor/blind-relay.js', repo: 'sdk', path: 'server/blind-relay.js', vendored: true },
  { live: OPT + 'vendor/invite-mailbox.js', repo: 'sdk', path: 'server/invite-mailbox.js', vendored: true },
  { live: OPT + 'vendor/media-retention.js', repo: 'sdk', path: 'server/media-retention.js', vendored: true },
  { live: OPT + 'package.json', repo: 'android', path: DEPLOY + 'package.json' },
  { live: OPT + 'package-lock.json', repo: 'android', path: DEPLOY + 'package-lock.json' },
  { live: '/etc/systemd/system/zapp-blind-peer.service', repo: 'android', path: DEPLOY + 'zapp-blind-peer.service', kind: 'systemd' },
  { live: '/etc/systemd/system/zapp-blind-push-gateway.service', repo: 'android', path: DEPLOY + 'zapp-blind-push-gateway.service', kind: 'systemd' },
  { live: '/etc/zapp-blind-push/blind-peer.json', repo: 'android', path: DEPLOY + 'blind-peer.json.example', kind: 'json' },
  { live: '/etc/zapp-blind-push/gateway.json', repo: 'android', path: DEPLOY + 'gateway.json.example', kind: 'json' },
  { live: '/opt/blind-peer/server/blind-peer-relay.js', repo: 'sdk', path: 'server/blind-peer-relay.js' },
  { live: '/opt/blind-peer/server/blind-relay.js', repo: 'sdk', path: 'server/blind-relay.js' },
  { live: '/opt/blind-peer/server/invite-mailbox.js', repo: 'sdk', path: 'server/invite-mailbox.js' },
  { live: '/opt/blind-peer/server/media-retention.js', repo: 'sdk', path: 'server/media-retention.js' },
  { live: '/opt/blind-peer/server/package.json', repo: 'sdk', path: 'server/package.json' },
  { live: '/etc/systemd/system/blind-peer.service', repo: 'sdk', path: 'scripts/blind-peer.service', kind: 'systemd' }
]
// npm blind-peer@3.12.2, as installed by `npm ci` from server/package-lock.json.
const MODULE_FILES = ['index.js', 'lib/db.js', 'lib/top-k.js', 'package.json']

const WAKEUP = [
  /\bwakeup\b/i, /getSessions/, /_onwakeup/, /announceToReferrer/, /WakeupHandler/,
  /protomux-wakeup/, /activeWakeup/, /onpeeractive/, /onpeeradd/
]
const TRIGGERS = [/core-activity/, /['"]add-core['"]/, /add-new-core/, /add-cores-done/, /\.on\(\s*['"]append['"]/, /cores-by-referrer/, /referrer/]

function sha256 (data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function git (cwd, args) {
  const run = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (run.status !== 0) throw new Error('git ' + args.join(' ') + ' failed in ' + cwd)
  return run.stdout
}

function stripVendorHeader (text) {
  if (!text.startsWith('// GENERATED FILE')) return text
  const blank = text.indexOf('\n\n')
  return blank < 0 ? text : text.slice(blank + 2)
}

function normalise (entry, text) {
  if (entry.kind) return redact(entry.kind, text)
  if (entry.vendored) return stripVendorHeader(text).trimEnd() + '\n'
  return text
}

function upstream (entry, androidRepo, androidRef) {
  if (entry.repo === 'sdk') return git(REPO, ['show', SDK_REF + ':' + entry.path])
  if (!androidRepo) return null
  return git(androidRepo, ['show', androidRef + ':' + entry.path])
}

function unifiedDiff (expected, actual, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-verify-'))
  try {
    fs.writeFileSync(path.join(dir, 'upstream'), expected)
    fs.writeFileSync(path.join(dir, 'live'), actual)
    const run = spawnSync('git', ['diff', '--no-index', '--no-color', '-U2', 'upstream', 'live'], { cwd: dir, encoding: 'utf8' })
    return '--- ' + label + '\n' + run.stdout.split('\n').slice(2).join('\n')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function writeExpected ({ androidRepo, androidRef }) {
  if (!androidRepo) throw new Error('--write-expected needs --android-repo')
  const ref = git(androidRepo, ['rev-parse', androidRef]).trim()
  const files = MAP.map(entry => ({
    ...entry,
    sha256: sha256(normalise(entry, upstream(entry, androidRepo, ref)))
  }))
  const modules = MODULE_FILES.map(file => ({
    file: 'node_modules/blind-peer/' + file,
    sha256: sha256(fs.readFileSync(path.join(REPO, 'server/node_modules/blind-peer', file)))
  }))
  const version = JSON.parse(fs.readFileSync(path.join(REPO, 'server/node_modules/blind-peer/package.json'))).version
  if (version !== '3.12.2') throw new Error('server/node_modules has blind-peer ' + version + ', expected 3.12.2: run npm ci in server/')
  fs.writeFileSync(EXPECTED_FILE, JSON.stringify({ sdkRef: SDK_REF, androidRef: ref, blindPeer: version, files, modules }, null, 2) + '\n')
  console.log('wrote ' + path.relative(REPO, EXPECTED_FILE) + ' against android ' + ref.slice(0, 12))
}

/**
 * @returns {{ status: number, report: object }}
 */
function verify (snapshotDir, { androidRepo = null, androidRef = null, requireGitleaks = true } = {}) {
  const expected = JSON.parse(fs.readFileSync(EXPECTED_FILE, 'utf8'))
  const redactedDir = path.join(snapshotDir, 'redacted')
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'))
  const ref = androidRef || expected.androidRef
  const report = { secrets: null, files: [], extra: [], modules: [], wakeup: [], triggers: [], refused: manifest.refused, uncovered: manifest.uncovered }

  report.secrets = scan(redactedDir, { requireGitleaks })
  const manifestFindings = scanFile(path.join(snapshotDir, 'manifest.json'), 'manifest.json')
  if (manifestFindings.length) {
    report.secrets.findings.push(...manifestFindings)
    report.secrets.clean = false
  }

  const present = new Set(walk(redactedDir).map(f => '/' + f.split(path.sep).join('/')))
  const read = live => fs.readFileSync(path.join(redactedDir, live), 'utf8')
  for (const entry of expected.files) {
    if (!present.has(entry.live)) continue
    present.delete(entry.live)
    const live = read(entry.live)
    const comparable = entry.vendored ? normalise(entry, live) : live
    const match = sha256(comparable) === entry.sha256
    const row = { live: entry.live, upstream: entry.repo + ':' + entry.path, status: match ? 'MATCH' : 'DIFFERS' }
    if (!match) {
      let up = null
      try { up = upstream(entry, androidRepo, ref) } catch (_) {}
      if (up !== null) row.diff = unifiedDiff(normalise(entry, up), comparable, entry.live)
    }
    report.files.push(row)
  }
  report.extra = [...present].sort()

  for (const want of expected.modules) {
    for (const got of manifest.hashOnly.filter(h => h.path.endsWith('/' + want.file))) {
      report.modules.push({ path: got.path, status: got.sha256 === want.sha256 ? 'MATCH' : 'DIFFERS' })
    }
  }

  // Files identical to upstream are known; only the rest can hide a wakeup reader.
  const known = new Set(report.files.filter(row => row.status === 'MATCH').map(row => row.live))
  for (const file of walk(redactedDir).map(f => '/' + f.split(path.sep).join('/'))) {
    if (!/\.(c|m)?js$/.test(file) || known.has(file)) continue
    read(file).split('\n').forEach((text, i) => {
      if (WAKEUP.some(re => re.test(text))) report.wakeup.push(file + ':' + (i + 1) + ': ' + text.trim().slice(0, 160))
      else if (TRIGGERS.some(re => re.test(text))) report.triggers.push(file + ':' + (i + 1) + ': ' + text.trim().slice(0, 160))
    })
  }
  report.usesWakeup = report.wakeup.length > 0

  fs.writeFileSync(path.join(snapshotDir, 'verify-report.json'), JSON.stringify(report, null, 2) + '\n')
  return { status: report.secrets.clean ? 0 : 2, report }
}

function print (report) {
  const s = report.secrets
  console.log('Secret scan: ' + (s.clean ? 'clean' : 'FAILED') + ' (gitleaks ' + (s.gitleaks.ran ? 'ran' : 'did not run: ' + s.gitleaks.error) + ')')
  for (const f of s.findings) console.log('  ' + f.file + ':' + f.line + ' ' + f.rule)
  console.log('\nAgainst upstream:')
  for (const row of report.files) {
    console.log('  ' + row.status.padEnd(8) + row.live + '  <-  ' + row.upstream)
    if (row.diff) console.log(row.diff.replace(/^/gm, '      '))
  }
  console.log('\nIn the snapshot, in no repository (read every one; the doorbell should be here):')
  console.log('  ' + (report.extra.join('\n  ') || '(none)'))
  console.log('\nInstalled blind-peer vs npm 3.12.2:')
  console.log('  ' + (report.modules.map(m => m.status + ' ' + m.path).join('\n  ') || '(no hashes in manifest)'))
  if (report.refused.length) console.log('\nRefused on the host:\n  ' + report.refused.map(r => r.path + ': ' + r.reason).join('\n  '))
  if (report.uncovered.length) console.log('\nCode the allowlist did not cover:\n  ' + report.uncovered.join('\n  '))
  console.log('\nLive code that reads wakeup:\n  ' + (report.wakeup.join('\n  ') || '(none)'))
  console.log('\nOther push trigger candidates:\n  ' + (report.triggers.join('\n  ') || '(none)'))
  console.log('\nVERDICT: ' + (report.usesWakeup
    ? 'live code reads wakeup. Move its trigger to server/doorbell-trigger.js (enabled: true) before G1.'
    : 'no live code reads wakeup. G1 is the constructor change only.'))
}

function main () {
  const argv = process.argv.slice(2)
  const opts = { requireGitleaks: true }
  let dir = null
  let write = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--android-repo') opts.androidRepo = path.resolve(argv[++i])
    else if (argv[i] === '--android-ref') opts.androidRef = argv[++i]
    else if (argv[i] === '--no-gitleaks') opts.requireGitleaks = false
    else if (argv[i] === '--write-expected') write = true
    else if (!argv[i].startsWith('--') && !dir) dir = path.resolve(argv[i])
    else throw new Error('unknown argument ' + argv[i])
  }
  if (write) return writeExpected({ androidRepo: opts.androidRepo, androidRef: opts.androidRef || 'origin/main' }) || 0
  if (!dir) throw new Error('usage: verify.js SNAPSHOT_DIR [--android-repo PATH] [--android-ref REF] [--no-gitleaks]')
  const { status, report } = verify(dir, opts)
  print(report)
  return status
}

if (require.main === module) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error('verify failed: ' + error.message)
    process.exitCode = 1
  }
}

module.exports = { verify, stripVendorHeader, MAP }
