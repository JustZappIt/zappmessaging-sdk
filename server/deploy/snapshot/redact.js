'use strict'

/**
 * Turns live config files into templates that are safe to commit: the
 * structure and the non-secret settings stay, every value that is not known
 * to be harmless becomes REDACTED. Keep-lists, not deny-lists: a setting this
 * file has never heard of is redacted.
 *
 * Public keys stay as they are (the plan's rule), so the relay and gateway
 * identities can still be compared against what the phones ship.
 */

const REDACTED = 'REDACTED'

// JSON keys (blind-peer.json, gateway.json) whose string values are kept.
const JSON_KEEP = /^(storage|port|host|.*Host|.*Dir|.*Path|.*Port|pushGatewayKeys|.*PublicKeys?|apnsTopic|title|body|appId|logLevel)$/
const SECRET_NAME = /(secret|private|pass|token|credential|api[-_]?key|seed|mnemonic|auth(?![-_]default)|session|cookie|signature|hmac|salt)/i

// ntfy server.yml keys whose values are kept. Everything else is redacted,
// including web-push-private-key, auth-users, auth-tokens and smtp passwords.
const YAML_KEEP = new Set([
  'base-url', 'listen-http', 'listen-https', 'listen-unix', 'behind-proxy', 'cache-file',
  'cache-duration', 'cache-startup-queries', 'auth-file', 'auth-default-access',
  'attachment-cache-dir', 'attachment-total-size-limit', 'attachment-file-size-limit',
  'attachment-expiry-duration', 'keepalive-interval', 'manager-interval', 'upstream-base-url',
  'visitor-subscriber-rate-limiting', 'visitor-request-limit-burst', 'visitor-request-limit-replenish',
  'visitor-message-daily-limit', 'visitor-subscription-limit', 'visitor-attachment-total-size-limit',
  'global-topic-limit', 'enable-signup', 'enable-login', 'enable-reservations', 'web-root',
  'web-push-public-key', 'web-push-file', 'web-push-expiry-duration', 'web-push-expiry-warning-duration',
  'log-level', 'log-format', 'log-file', 'firebase-key-file'
])

// Systemd Environment= names whose values are kept.
const ENV_KEEP = /^(NODE_ENV|PORT|HOST|BLIND_PEER_(STORAGE|PORT|MAX_STORAGE)|INVITE_MAILBOX_(DIR|HTTP_PORT|HTTP_HOST|MAX_RPM|MAX_BYTES_PER_RECIPIENT)|MEDIA_RETENTION_(MAX_AGE_MS|MIN_INTERVAL_MS))$/

// Caddy directives whose arguments are kept (routing, not credentials).
const CADDY_KEEP = new Set([
  'handle', 'handle_path', 'handle_errors', 'route', 'reverse_proxy', 'to', 'encode', 'respond',
  'redir', 'rewrite', 'uri', 'file_server', 'root', 'try_files', 'path', 'path_regexp', 'host',
  'method', 'not', 'import', 'log', 'output', 'format', 'level', 'flush_interval', 'transport',
  'versions', 'header_up', 'header_down', 'lb_policy', 'health_uri', 'health_interval',
  'request_body', 'max_size', 'admin', 'auto_https', 'servers', 'protocols', 'timeouts',
  'read_body', 'read_header', 'write', 'idle', 'trusted_proxies', 'client_ip_headers', 'debug',
  'skip_log', 'log_skip', 'vars', 'abort', 'error', 'templates', 'push', 'request_header', 'tls'
])
const CADDY_SECRET_BLOCKS = new Set(['basic_auth', 'basicauth', 'forward_auth', 'dns', 'acme_dns', 'jwt', 'acme_eab'])
const CADDY_MATCHERS_KEEP = new Set(['path', 'path_regexp', 'host', 'method', 'remote_ip', 'client_ip', 'protocol'])
// Header fields whose values are kept; any other field's value (X-Api-Key,
// a custom auth header, ...) is redacted unless it is only {placeholders}.
const CADDY_HEADERS_KEEP = new Set([
  'host', 'x-real-ip', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-port',
  'strict-transport-security', 'x-content-type-options', 'x-frame-options', 'x-xss-protection',
  'referrer-policy', 'content-security-policy', 'permissions-policy', 'cache-control', 'content-type',
  'access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers',
  'access-control-expose-headers', 'access-control-max-age', 'server', 'via', 'connection', 'upgrade'
])

// tokens = [directive, matcher?, field, ...values]
function redactHeader (tokens) {
  let i = 1
  if (tokens[0] !== 'header_up' && tokens[0] !== 'header_down' && /^[@/*]/.test(tokens[i] || '')) i++
  const field = tokens[i]
  const values = tokens.slice(i + 1)
  if (!field || values.length === 0) return tokens.join(' ')
  const name = field.replace(/^[-+?>]/, '').toLowerCase()
  const placeholders = values.every(v => /^"?\{[A-Za-z0-9_.>-]+\}"?$/.test(v))
  if (CADDY_HEADERS_KEEP.has(name) || placeholders) return tokens.join(' ')
  return tokens.slice(0, i + 1).join(' ') + ' ' + REDACTED
}

function isPath (value) {
  return typeof value === 'string' && /^\/[A-Za-z0-9._/@+-]*$/.test(value) && !value.includes('..')
}

function isPlainNumberOrBool (value) {
  return /^(true|false|yes|no|on|off|-?\d+(\.\d+)?(ms|s|m|h|d|k|kb|mb|gb|b|K|M|G)?)$/i.test(value)
}

// Keep scheme, host, port and path; drop credentials, query and fragment.
function scrubUrl (value) {
  const match = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^@/]*@)?([^/?#]*)([^?#]*)/i.exec(value)
  return match ? match[1] + match[2] + match[3] : null
}

function redactJsonValue (key, value) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(item => redactJsonValue(key, item))
  if (typeof value === 'object') return redactJsonObject(value)
  if (typeof value !== 'string') return REDACTED
  // A secret name wins over a path-shaped value: base64 secrets can start with '/'.
  if (SECRET_NAME.test(key) && !/PublicKeys?$/i.test(key)) return REDACTED
  if (isPath(value)) return value
  if (JSON_KEEP.test(key)) return /:\/\//.test(value) ? (scrubUrl(value) || REDACTED) : value
  return REDACTED
}

function redactJsonObject (object) {
  const out = {}
  for (const [key, value] of Object.entries(object)) out[key] = redactJsonValue(key, value)
  return out
}

function redactJson (text) {
  return JSON.stringify(redactJsonObject(JSON.parse(text)), null, 2) + '\n'
}

function redactYaml (text) {
  const out = []
  let parentKeep = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').replace(/\s+$/, '')
    if (/^\s*(#|$)/.test(line)) continue // comments can hold anything
    const item = /^(\s*-\s+)(.*)$/.exec(line)
    if (item) {
      out.push(item[1] + (parentKeep && !/:\/\/[^/]*@/.test(item[2]) ? item[2] : REDACTED))
      continue
    }
    const pair = /^(\s*)([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
    if (!pair) {
      out.push(REDACTED)
      continue
    }
    const [, indent, key, rawValue] = pair
    const value = rawValue.replace(/^(['"])(.*)\1$/, '$2')
    const keep = YAML_KEEP.has(key)
    parentKeep = keep
    if (value === '') out.push(indent + key + ':')
    else if (keep || (!SECRET_NAME.test(key) && (isPath(value) || isPlainNumberOrBool(value)))) {
      const url = /:\/\//.test(value) ? scrubUrl(value) : value
      out.push(indent + key + ': ' + (url === value ? rawValue : '"' + (url || REDACTED) + '"'))
    } else out.push(indent + key + ': ' + REDACTED)
  }
  return out.join('\n') + '\n'
}

// systemd joins a line ending in a backslash with the next one.
function joinContinuations (text) {
  return text.replace(/\\\r?\n/g, ' ')
}

function redactSystemd (text) {
  const out = []
  for (const raw of joinContinuations(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    const kv = /^([A-Za-z]+)=(.*)$/.exec(line)
    if (!kv) {
      out.push(/^\[[A-Za-z0-9 _.-]+\]$/.test(line) ? line : REDACTED)
      continue
    }
    const [, name, value] = kv
    if (name === 'Environment') {
      const pairs = value.match(/"[^"]*"|\S+/g) || []
      out.push('Environment=' + pairs.map(pair => {
        const unquoted = pair.replace(/^"(.*)"$/, '$1')
        const eq = unquoted.indexOf('=')
        if (eq < 0) return REDACTED
        const env = unquoted.slice(0, eq)
        return ENV_KEEP.test(env) ? unquoted : env + '=' + REDACTED
      }).join(' '))
    } else if (/^Exec/.test(name)) {
      out.push(name + '=' + redactCommandLine(value))
    } else if (/^(PassEnvironment|SetCredential|SetCredentialEncrypted)$/.test(name)) {
      out.push(name + '=' + REDACTED)
    } else out.push(line)
  }
  return out.join('\n') + '\n'
}

// Flags whose names suggest a secret lose their value, and so does every
// NAME=value environment assignment (`env NAME=value cmd`) not on ENV_KEEP;
// everything else stays.
function redactCommandLine (value) {
  const parts = value.split(/\s+/)
  for (let i = 0; i < parts.length; i++) {
    const bare = parts[i].replace(/^(['"])(.*)\1$/, '$2')
    const flag = /^(--?[A-Za-z0-9-]+)=(.*)$/.exec(bare)
    const env = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(bare)
    if (flag && SECRET_NAME.test(flag[1])) parts[i] = flag[1] + '=' + REDACTED
    else if (env && !ENV_KEEP.test(env[1])) parts[i] = env[1] + '=' + REDACTED
    else if (/^--?[A-Za-z0-9-]+$/.test(parts[i]) && SECRET_NAME.test(parts[i]) && i + 1 < parts.length) {
      parts[i + 1] = REDACTED
      i++
    }
  }
  return parts.join(' ')
}

function redactCaddyfile (text) {
  const out = []
  const stack = [] // directive names of the open blocks
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').replace(/\s+$/, '')
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const indent = line.slice(0, line.length - line.trimStart().length)
    if (trimmed === '}') {
      stack.pop()
      out.push(indent + '}')
      continue
    }
    const opens = trimmed.endsWith('{')
    const body = opens ? trimmed.slice(0, -1).trim() : trimmed
    const tokens = body.split(/\s+/).filter(Boolean)
    const head = tokens[0] || ''
    let kept
    if (head.startsWith('@')) {
      // a named matcher: routing matchers stay, header matchers follow the
      // header rule, anything else (query, expression, ...) loses its arguments
      if (tokens[1] === 'header') kept = head + ' ' + redactHeader(tokens.slice(1))
      else kept = CADDY_MATCHERS_KEEP.has(tokens[1]) && !SECRET_NAME.test(body) ? body : head + (tokens.length > 1 ? ' ' + tokens[1] + ' ' + REDACTED : '')
    } else if (stack.length === 0) {
      kept = body // a site address or the global options block
    } else if (stack.some(name => CADDY_SECRET_BLOCKS.has(name)) || CADDY_SECRET_BLOCKS.has(head)) {
      kept = tokens.length > 1 ? head + ' ' + REDACTED : head
    } else if (head === 'header' || head === 'header_up' || head === 'header_down' || head === 'request_header') {
      kept = redactHeader(tokens)
    } else if (head === 'tls') {
      kept = tokens.length > 1 && tokens[1] !== 'internal' ? 'tls ' + REDACTED : body
    } else if (CADDY_KEEP.has(head) || CADDY_KEEP.has(stack[stack.length - 1])) {
      kept = body
    } else {
      kept = tokens.length > 1 ? head + ' ' + REDACTED : head
    }
    out.push(indent + kept + (opens ? (kept ? ' {' : '{') : ''))
    if (opens) stack.push(head)
  }
  return out.join('\n') + '\n'
}

const REDACTORS = {
  json: redactJson,
  yaml: redactYaml,
  systemd: redactSystemd,
  caddyfile: redactCaddyfile
}

/**
 * @param {'json'|'yaml'|'systemd'|'caddyfile'} kind
 * @param {string} text
 * @returns {string}
 */
function redact (kind, text) {
  const fn = REDACTORS[kind]
  if (!fn) throw new Error('unknown template kind: ' + kind)
  return fn(text)
}

module.exports = { redact, redactCommandLine, joinContinuations, REDACTED, kinds: Object.keys(REDACTORS) }
