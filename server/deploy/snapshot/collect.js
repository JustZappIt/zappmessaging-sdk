#!/usr/bin/env node
'use strict'

/**
 * O1 / G1 step 0: a read-only snapshot of what the blind-peer host really
 * runs. Run ON THE HOST, by the owner, as root. Node 18+ and nothing else.
 *
 *   node collect.js --discover
 *       Lists the systemd units that look like ours, the code they run, and
 *       any code the allowlist does not cover (the doorbell, if it lives
 *       somewhere unexpected). Reads nothing else. Review before collecting.
 *
 *   read -rs SNAPSHOT_PASSPHRASE; export SNAPSHOT_PASSPHRASE
 *   node collect.js --out /root/zapp-snapshot-YYYYMMDD
 *       redacted/            allowlisted code verbatim, configs as templates
 *       manifest.json        what was read, hashes, versions, refusals
 *       scan.json            the secret scan of redacted/
 *       full-snapshot.zsnap  the unredacted allowlisted files, encrypted under
 *                            the passphrase; it never touches disk in clear
 *
 *   node collect.js --decrypt FILE --out DIR     (owner only, off-repo)
 *
 * Options: --allowlist FILE (default: allowlist.json beside this script),
 * --no-full (skip the encrypted archive), --allow-uncovered (do not fail when
 * discovery finds code the allowlist misses), --root DIR (tests only: read the
 * host tree from under DIR).
 *
 * Exit: 0 clean; 2 secret scan findings; 3 uncovered code; 1 any other error.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { redact, redactCommandLine, joinContinuations, kinds } = require('./redact')
const { scan, scanFile, refuseToCopy } = require('./secret-scan')
const archive = require('./archive')

// Never read, whatever the allowlist says. Globs over the host's absolute paths.
const DENY = [
  '/etc/zapp-blind-push/firebase-service-account.json',
  '/var/lib/**',
  '/etc/letsencrypt/**',
  '/etc/ssl/private/**',
  '/root/**',
  '/home/**',
  '**/node_modules/**',
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/*.db',
  '**/*.sqlite*'
]
const DENY_NAME = /(secret|private|credential|service-account|vapid|token|passw|\.age$|\.gpg$)/i
const MAX_BYTES = 5 * 1024 * 1024
const UNIT_DIRS = ['/etc/systemd/system', '/lib/systemd/system', '/usr/lib/systemd/system']
const UNIT_NAME = /(zapp|blind|ntfy|caddy|push|doorbell|relay)[^/]*\.service$/i

function globToRegex (glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += glob[i + 2] === '/' ? 2 : 1
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$')
}

function checkGlob (glob) {
  if (typeof glob !== 'string' || !glob.startsWith('/') || glob.split('/').includes('..')) {
    throw new Error('allowlist entries must be absolute paths without "..": ' + glob)
  }
  return glob
}

const denyRegexes = DENY.map(globToRegex)
function denied (logical) {
  return denyRegexes.some(re => re.test(logical)) || DENY_NAME.test(path.posix.basename(logical))
}

/**
 * Expands a glob against the host tree. Never follows symlinks, never enters
 * node_modules unless the glob names it literally.
 * @returns {string[]} logical (host) paths of regular files
 */
function expand (root, glob) {
  const re = globToRegex(checkGlob(glob))
  const fixed = glob.split('/').slice(0, glob.split('/').findIndex(s => /[*?]/.test(s)))
  const start = /[*?]/.test(glob) ? fixed.join('/') || '/' : glob
  const found = []
  const visit = (logical, depth) => {
    let st
    try { st = fs.lstatSync(path.join(root, logical)) } catch (_) { return }
    if (st.isSymbolicLink()) return
    if (st.isFile()) {
      if (re.test(logical)) found.push(logical)
      return
    }
    if (!st.isDirectory() || depth > 8) return
    for (const name of fs.readdirSync(path.join(root, logical)).sort()) {
      if (name === 'node_modules' && !glob.includes('/node_modules/')) continue
      visit(path.posix.join(logical, name), depth + 1)
    }
  }
  visit(start, 0)
  return found
}

function sha256 (data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function readUnit (root, logical) {
  const text = joinContinuations(fs.readFileSync(path.join(root, logical), 'utf8'))
  const get = name => (text.match(new RegExp('^\\s*' + name + '=(.*)$', 'gm')) || []).map(l => l.trim().slice(name.length + 1).trim())
  // systemd's '-' prefix means "ignore if missing"; '~' and relative paths are not walked.
  const dir = (get('WorkingDirectory')[0] || '').replace(/^-/, '')
  const workingDirectory = path.posix.isAbsolute(dir) && !dir.split('/').includes('..') ? dir : null
  const execStart = get('ExecStart')
  const scripts = []
  for (const line of execStart) {
    for (const token of line.split(/\s+/)) {
      if (!/\.(c|m)?js$/.test(token)) continue
      scripts.push(token.startsWith('/') ? token : workingDirectory ? path.posix.join(workingDirectory, token) : token)
    }
  }
  // The command lines go into manifest.json and onto the console: redact them
  // like a unit template, since they can carry a token as an argument.
  return { path: logical, workingDirectory, execStart: execStart.map(redactCommandLine), scripts }
}

/**
 * @returns {{ units: object[], code: string[], uncovered: string[], deniedCode: string[] }}
 */
function discover (root, allowlist) {
  const units = []
  for (const dir of UNIT_DIRS) {
    let names = []
    try { names = fs.readdirSync(path.join(root, dir)) } catch (_) { continue }
    for (const name of names.sort()) if (UNIT_NAME.test(name)) units.push(readUnit(root, path.posix.join(dir, name)))
  }
  const code = new Set()
  for (const unit of units) {
    for (const script of unit.scripts) code.add(script)
    if (!unit.workingDirectory) continue
    for (const file of expand(root, unit.workingDirectory + '/**/*')) if (/\.(c|m)?js$/.test(file)) code.add(file)
  }
  const codeRes = allowlist.code.map(globToRegex)
  const templateRes = allowlist.templates.map(t => globToRegex(t.glob))
  const uncovered = []
  const deniedCode = []
  for (const file of [...code].sort()) {
    if (denied(file)) deniedCode.push(file)
    else if (!codeRes.some(re => re.test(file))) uncovered.push(file)
  }
  for (const unit of units) if (!templateRes.some(re => re.test(unit.path))) uncovered.push(unit.path)
  return { units, code: [...code].sort(), uncovered, deniedCode }
}

function loadAllowlist (file) {
  const list = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const glob of list.code || []) checkGlob(glob)
  for (const t of list.templates || []) {
    checkGlob(t.glob)
    if (!kinds.includes(t.kind)) throw new Error('unknown template kind ' + t.kind)
  }
  for (const glob of list.hashOnly || []) checkGlob(glob)
  return { code: list.code || [], templates: list.templates || [], hashOnly: list.hashOnly || [] }
}

function writeFile (file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, data, { mode: 0o600 })
}

/**
 * @param {object} opts
 * @param {string} opts.root host tree ('/' on the host)
 * @param {string} opts.out output directory, must not exist yet
 * @param {object} opts.allowlist
 * @param {string|null} opts.passphrase null with full === false
 * @param {boolean} [opts.full=true]
 * @param {boolean} [opts.allowUncovered=false]
 * @param {boolean} [opts.requireGitleaks=false]
 */
function collect ({ root, out, allowlist, passphrase, full = true, allowUncovered = false, requireGitleaks = false }) {
  if (full && (!passphrase || passphrase.length < archive.MIN_PASSPHRASE)) {
    throw new Error('set SNAPSHOT_PASSPHRASE (12+ characters) or pass --no-full')
  }
  if (fs.existsSync(out)) throw new Error('output directory already exists: ' + out)
  fs.mkdirSync(out, { recursive: true, mode: 0o700 })

  const found = discover(root, allowlist)
  const manifest = {
    createdAt: new Date().toISOString(),
    node: process.version,
    units: found.units,
    uncovered: found.uncovered,
    deniedCode: found.deniedCode,
    files: [],
    hashOnly: [],
    refused: []
  }
  const originals = []
  const take = (logical, kind) => {
    if (denied(logical)) return manifest.refused.push({ path: logical, reason: 'deny list' })
    const data = fs.readFileSync(path.join(root, logical))
    if (data.length > MAX_BYTES) return manifest.refused.push({ path: logical, reason: 'larger than 5 MB' })
    const why = refuseToCopy(data.toString('utf8'))
    if (why) return manifest.refused.push({ path: logical, reason: 'content: ' + why })
    let output = data
    if (kind !== 'code') {
      try {
        output = Buffer.from(redact(kind, data.toString('utf8')))
      } catch (_) {
        return manifest.refused.push({ path: logical, reason: 'could not parse as ' + kind })
      }
    }
    writeFile(path.join(out, 'redacted', logical), output)
    originals.push({ path: logical, mode: fs.statSync(path.join(root, logical)).mode & 0o777, data })
    // A template's original hash could confirm a guessed secret; record it for code only.
    manifest.files.push({ path: logical, kind, sha256: kind === 'code' ? sha256(data) : null, redactedSha256: sha256(output) })
  }
  const seen = new Set()
  for (const glob of allowlist.code) for (const f of expand(root, glob)) if (!seen.has(f)) { seen.add(f); take(f, 'code') }
  for (const t of allowlist.templates) for (const f of expand(root, t.glob)) if (!seen.has(f)) { seen.add(f); take(f, t.kind) }
  for (const glob of allowlist.hashOnly) {
    for (const f of expand(root, glob)) {
      const data = fs.readFileSync(path.join(root, f))
      let version = null
      if (f.endsWith('/package.json')) try { version = JSON.parse(data).version || null } catch (_) {}
      manifest.hashOnly.push({ path: f, sha256: sha256(data), version })
    }
  }

  if (full) writeFile(path.join(out, 'full-snapshot.zsnap'), archive.seal(originals, passphrase))
  writeFile(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  fs.mkdirSync(path.join(out, 'redacted'), { recursive: true, mode: 0o700 })
  const result = scan(path.join(out, 'redacted'), { requireGitleaks })
  // manifest.json leaves the host with redacted/, so it is scanned too.
  const manifestFindings = scanFile(path.join(out, 'manifest.json'), 'manifest.json')
  if (manifestFindings.length) {
    result.findings.push(...manifestFindings)
    result.clean = false
  }
  writeFile(path.join(out, 'scan.json'), JSON.stringify(result, null, 2) + '\n')

  const status = !result.clean ? 2 : (found.uncovered.length && !allowUncovered ? 3 : 0)
  return { status, manifest, scan: result }
}

function parseArgs (argv) {
  const args = { root: '/', allowlist: path.join(__dirname, 'allowlist.json'), full: true, allowUncovered: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--discover') args.discover = true
    else if (a === '--no-full') args.full = false
    else if (a === '--allow-uncovered') args.allowUncovered = true
    else if (a === '--require-gitleaks') args.requireGitleaks = true
    else if (['--out', '--root', '--allowlist', '--decrypt'].includes(a)) args[a.slice(2)] = argv[++i]
    else throw new Error('unknown argument ' + a)
  }
  return args
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  if (args.decrypt) {
    if (!args.out) throw new Error('--decrypt needs --out')
    archive.extract(archive.open(fs.readFileSync(args.decrypt), process.env.SNAPSHOT_PASSPHRASE || ''), args.out)
    console.log('extracted to ' + args.out)
    return 0
  }
  const allowlist = loadAllowlist(args.allowlist)
  if (args.discover) {
    const found = discover(args.root, allowlist)
    for (const unit of found.units) console.log('unit ' + unit.path + '\n  ExecStart ' + unit.execStart.join(' | ') + '\n  WorkingDirectory ' + unit.workingDirectory)
    console.log('\ncode seen:\n  ' + (found.code.join('\n  ') || '(none)'))
    console.log('\nNOT covered by the allowlist (add after reading, or explain):\n  ' + (found.uncovered.join('\n  ') || '(none)'))
    if (found.deniedCode.length) console.log('\ndenied, never read:\n  ' + found.deniedCode.join('\n  '))
    return found.uncovered.length ? 3 : 0
  }
  if (!args.out) throw new Error('pass --discover or --out DIR')
  const { status, manifest, scan: result } = collect({
    root: args.root,
    out: path.resolve(args.out),
    allowlist,
    passphrase: process.env.SNAPSHOT_PASSPHRASE || null,
    full: args.full,
    allowUncovered: args.allowUncovered,
    requireGitleaks: !!args.requireGitleaks
  })
  console.log(manifest.files.length + ' file(s) copied, ' + manifest.hashOnly.length + ' hashed, ' + manifest.refused.length + ' refused')
  for (const r of manifest.refused) console.log('  refused ' + r.path + ': ' + r.reason)
  console.log('gitleaks: ' + (result.gitleaks.ran ? 'ran' : 'NOT RUN (' + result.gitleaks.error + '); verify.js reruns it off-host'))
  for (const f of result.findings) console.log('  SECRET? ' + f.file + ':' + f.line + ' ' + f.rule)
  for (const u of manifest.uncovered) console.log('  uncovered ' + u)
  console.log(status === 0 ? 'clean' : status === 2 ? 'SECRET SCAN FAILED: do not copy redacted/ anywhere' : 'uncovered code: extend the allowlist or pass --allow-uncovered')
  return status
}

if (require.main === module) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error('snapshot failed: ' + error.message)
    process.exitCode = 1
  }
}

module.exports = { collect, discover, expand, denied, globToRegex, loadAllowlist, DENY }
