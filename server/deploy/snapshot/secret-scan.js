'use strict'

/**
 * Secret scan for the redacted snapshot: gitleaks when it is installed, plus a
 * built-in pass for the shapes this host is known to hold (the Firebase
 * service account, VAPID and ntfy keys, Caddy basic_auth hashes, Ed25519
 * secret keys). Both must be clean before anything is committed. Findings
 * name the file, line and rule, never the matched text.
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const RULES = [
  ['pem-private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['service-account', /"(private_key|private_key_id|client_secret)"\s*:/],
  ['service-account-type', /"type"\s*:\s*"service_account"/],
  ['google-api-key', /AIza[0-9A-Za-z_-]{35}/],
  ['bcrypt-hash', /\$2[aby]\$\d\d\$[./A-Za-z0-9]{53}/],
  ['jwt', /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['github-token', /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|github_pat_[A-Za-z0-9_]{40,}/],
  ['slack-token', /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['ntfy-token', /\btk_[a-z0-9]{29}\b/],
  ['url-credentials', /[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]+@/i],
  ['ed25519-secret-hex', /(?<![0-9a-fA-F])[0-9a-fA-F]{128}(?![0-9a-fA-F])/],
  ['assigned-secret', /(secret|password|passwd|api[_-]?key|private[_-]?key|auth[_-]?token)['"]?\s*[:=]\s*['"](?!REDACTED|REPLACE_|<)[^'"\s]{8,}['"]/i]
]

// Config templates only: a bare 43-character base64url token is the shape of a
// VAPID private key. Too noisy to apply to code.
const TEMPLATE_RULES = [
  ['vapid-private-key', /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_=-])/]
]

const CODE = /\.(c|m)?js$|(^|\/)package(-lock)?\.json$/

function walk (dir, base = dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, base, files)
    else if (entry.isFile()) files.push(path.relative(base, full))
  }
  return files
}

/**
 * @param {string} dir
 * @returns {Array<{ file: string, line: number, rule: string }>}
 */
function builtinScan (dir) {
  const findings = []
  for (const file of walk(dir)) findings.push(...scanFile(path.join(dir, file), file))
  return findings
}

/**
 * The built-in rules over one file (manifest.json is scanned this way).
 * @param {string} full path to read
 * @param {string} file name to report, and to pick the rule set by
 * @returns {Array<{ file: string, line: number, rule: string }>}
 */
function scanFile (full, file) {
  const findings = []
  const rules = CODE.test(file) ? RULES : RULES.concat(TEMPLATE_RULES)
  fs.readFileSync(full, 'utf8').split('\n').forEach((text, index) => {
    for (const [rule, pattern] of rules) {
      if (pattern.test(text)) findings.push({ file, line: index + 1, rule })
    }
  })
  return findings
}

/**
 * @param {string} dir
 * @returns {{ ran: boolean, findings: Array<{ file: string, line: number, rule: string }>, error?: string }}
 */
function gitleaksScan (dir) {
  const report = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-gitleaks-')), 'report.json')
  try {
    let run = spawnSync('gitleaks', ['dir', dir, '--redact', '--no-banner', '--report-format', 'json', '--report-path', report, '--exit-code', '3'], { encoding: 'utf8' })
    if (run.error && run.error.code === 'ENOENT') return { ran: false, findings: [], error: 'gitleaks is not installed' }
    if (run.status !== 0 && run.status !== 3 && /unknown command/i.test(run.stderr || '')) {
      run = spawnSync('gitleaks', ['detect', '--no-git', '--source', dir, '--redact', '--no-banner', '--report-format', 'json', '--report-path', report, '--exit-code', '3'], { encoding: 'utf8' })
    }
    if (run.status !== 0 && run.status !== 3) return { ran: false, findings: [], error: 'gitleaks failed: exit ' + run.status }
    const raw = fs.existsSync(report) ? JSON.parse(fs.readFileSync(report, 'utf8') || '[]') : []
    const findings = raw.map(f => ({ file: path.relative(dir, path.resolve(dir, f.File)), line: f.StartLine, rule: 'gitleaks:' + f.RuleID }))
    return { ran: true, findings }
  } finally {
    fs.rmSync(path.dirname(report), { recursive: true, force: true })
  }
}

/**
 * @param {string} dir
 * @param {{ requireGitleaks?: boolean }} [opts]
 * @returns {{ clean: boolean, gitleaks: object, findings: Array }}
 */
function scan (dir, { requireGitleaks = false } = {}) {
  const gitleaks = gitleaksScan(dir)
  const findings = builtinScan(dir).concat(gitleaks.findings)
  const clean = findings.length === 0 && (gitleaks.ran || !requireGitleaks)
  return { clean, gitleaks: { ran: gitleaks.ran, error: gitleaks.error || null }, findings }
}

/**
 * Content checks applied before a file is copied at all, to the full
 * snapshot as much as to the redacted one: these never leave the host.
 * @param {string} text
 * @returns {string|null} the rule that refused it
 */
function refuseToCopy (text) {
  for (const [rule, pattern] of RULES.slice(0, 3)) if (pattern.test(text)) return rule
  return null
}

module.exports = { scan, scanFile, builtinScan, gitleaksScan, refuseToCopy, walk }
