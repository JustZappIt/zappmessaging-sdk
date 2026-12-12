#!/usr/bin/env node
'use strict'

/**
 * O2 alert forwarding. Run by zapp-o2-alert.timer on the blind-peer VM: reads
 * the journal lines written since its last run and POSTs one plain-text
 * message to the owner's webhook (ntfy topic, mail-to-webhook, anything that
 * takes a text body) when it finds:
 *
 * - a `blind api alert:` line (a held-core quota reached
 *   BLIND_API_HELD_ALERT_PERCENT, SDK #36), forwarded as it is;
 * - a rise in a watched counter of the hourly `... metrics {json}` lines
 *   (ALERT_COUNTERS: holdRefused.full, holdRefused.media-full, purged.lapsed,
 *   dedupeDropped, compactionErrors by default). Counters restart at 0 with the process; a
 *   value below the last one seen counts as a restart.
 *
 * Every line it reads is already aggregate (plan i): counts, never an address
 * or a key. It forwards nothing else, and never logs the webhook URL.
 *
 *   node o2-alert.js                       from the journal (ALERT_UNITS)
 *   node o2-alert.js --journal-file FILE   from a file of lines, for a dry run
 *   node o2-alert.js --dry-run             print the message instead of POSTing
 *
 * Environment (alert.env.example): ALERT_WEBHOOK_URL, ALERT_UNITS,
 * ALERT_COUNTERS, ALERT_TITLE, ALERT_STATE_DIR (default: systemd's
 * STATE_DIRECTORY). The journal cursor only moves on once the message is
 * delivered, so a failed POST is retried at the next run.
 *
 * Node built-ins only. Exit: 0 done (sent or nothing to send), 1 error.
 */

const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const { spawnSync } = require('child_process')

const DEFAULT_COUNTERS = ['holdRefused.full', 'holdRefused.media-full', 'purged.lapsed', 'dedupeDropped', 'compactionErrors']
// Anchored: the API writes the line itself (--output=cat), so the same words
// inside another line (an error message, say) are never forwarded.
const ALERT_LINE = /^blind api alert: .*/
// "blind api metrics {...}", "invite mailbox metrics {...}", "push metrics {...}"
const METRICS_LINE = /^(?:.*?: )?([a-z][a-z ]*?) metrics (\{.*\})\s*$/
const MAX_MESSAGE = 4000

function list (value, fallback) {
  if (value === undefined || value === '') return fallback
  return String(value).split(/[\s,]+/).map(s => s.trim()).filter(Boolean)
}

/**
 * Pure: the alert texts for these journal lines, and the counter state after
 * them. `state` maps "source:counter" to the last value seen.
 * @param {string[]} lines
 * @param {Record<string, number>} state
 * @param {string[]} counters
 */
function scan (lines, state, counters) {
  const next = { ...state }
  const messages = []
  for (const line of lines) {
    const alert = ALERT_LINE.exec(line)
    if (alert) {
      messages.push(alert[0])
      continue
    }
    const metrics = METRICS_LINE.exec(line)
    if (!metrics) continue
    let parsed
    try {
      parsed = JSON.parse(metrics[2])
    } catch {
      continue
    }
    const source = metrics[1]
    const values = { ...(parsed && parsed.gauges), ...(parsed && parsed.counters) }
    for (const name of counters) {
      const value = values[name]
      if (!Number.isSafeInteger(value) || value < 0) continue
      const key = source + ':' + name
      const last = Number.isSafeInteger(next[key]) ? next[key] : 0
      const rise = value < last ? value : value - last
      next[key] = value
      if (rise > 0) messages.push(source + ' ' + name + ' +' + rise + ' (now ' + value + ')')
    }
  }
  return { messages, state: next }
}

function readJson (file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeAtomic (file, text) {
  fs.writeFileSync(file + '.tmp', text, { mode: 0o600 })
  fs.renameSync(file + '.tmp', file)
}

/** Lines since the cursor in `cursorFile` (which journalctl advances). */
function journalLines (units, cursorFile, firstRun) {
  const args = ['--no-pager', '--quiet', '--output=cat', '--cursor-file=' + cursorFile]
  for (const unit of units) args.push('--unit=' + unit)
  // No cursor yet: start an hour back rather than at the start of the journal.
  if (firstRun) args.push('--since=-1h')
  const run = spawnSync('journalctl', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (run.error) throw new Error('journalctl: ' + run.error.message)
  if (run.status !== 0) throw new Error('journalctl exited ' + run.status + ': ' + String(run.stderr).trim().slice(0, 200))
  return run.stdout.split('\n')
}

function post (url, title, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null
    if (!client) return reject(new Error('ALERT_WEBHOOK_URL must be http(s)'))
    const req = client.request(target, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8', title, 'content-length': Buffer.byteLength(body) },
      timeout: 15000
    }, res => {
      res.resume()
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300)
        ? resolve()
        : reject(new Error('webhook answered ' + res.statusCode)))
    })
    req.on('timeout', () => req.destroy(new Error('webhook timed out')))
    req.on('error', reject)
    req.end(body)
  })
}

async function main (argv = process.argv.slice(2), env = process.env) {
  const dryRun = argv.includes('--dry-run')
  const fileAt = argv.indexOf('--journal-file')
  const journalFile = fileAt >= 0 ? argv[fileAt + 1] : null
  if (fileAt >= 0 && !journalFile) throw new Error('--journal-file needs a path')

  const stateDir = env.ALERT_STATE_DIR || (env.STATE_DIRECTORY || '').split(':')[0]
  if (!stateDir) throw new Error('set ALERT_STATE_DIR (or run under systemd with StateDirectory=)')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const url = env.ALERT_WEBHOOK_URL || ''
  if (!dryRun && (!url || /CHANGE_ME/.test(url))) throw new Error('set ALERT_WEBHOOK_URL in the alert environment file')
  const title = env.ALERT_TITLE || 'Zapp servers'
  const counters = list(env.ALERT_COUNTERS, DEFAULT_COUNTERS)
  const units = list(env.ALERT_UNITS, ['zapp-blind-peer.service'])

  const stateFile = path.join(stateDir, 'counters.json')
  const cursorFile = path.join(stateDir, 'cursor')
  const pendingCursor = cursorFile + '.next'

  let lines
  if (journalFile) {
    lines = fs.readFileSync(journalFile, 'utf8').split('\n')
  } else {
    const firstRun = !fs.existsSync(cursorFile)
    if (firstRun) fs.rmSync(pendingCursor, { force: true })
    else fs.copyFileSync(cursorFile, pendingCursor)
    lines = journalLines(units, pendingCursor, firstRun)
  }

  const { messages, state } = scan(lines, readJson(stateFile, {}), counters)
  if (messages.length > 0) {
    let body = messages.join('\n')
    if (body.length > MAX_MESSAGE) body = body.slice(0, MAX_MESSAGE) + '\n…'
    if (dryRun) process.stdout.write('[dry run] ' + title + '\n' + body + '\n')
    else await post(url, title, body)
  }
  // Delivered (or nothing to deliver): only now move the cursor and the counters on.
  writeAtomic(stateFile, JSON.stringify(state) + '\n')
  if (!journalFile && fs.existsSync(pendingCursor)) fs.renameSync(pendingCursor, cursorFile)
  process.stdout.write('o2-alert: ' + lines.filter(Boolean).length + ' line(s), ' + messages.length + ' alert(s)' + (dryRun ? ' (dry run)' : '') + '\n')
}

if (require.main === module) {
  main().catch(err => {
    process.stderr.write('o2-alert: ' + err.message + '\n')
    process.exitCode = 1
  })
}

module.exports = { scan, main, DEFAULT_COUNTERS }
