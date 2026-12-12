#!/usr/bin/env bash
# The O2 no-log config check (plan i, audit minor 8). Run it on each host, as
# root, after deploying and again after any Caddy or unit change:
#
#   sudo ./o2-nolog-check.sh vm      # blind peer + blind API + mailbox (Oracle)
#   sudo ./o2-nolog-check.sh relay   # dht-relay + Caddy with layer4 (Hetzner)
#   sudo ./o2-nolog-check.sh pi      # push sender (Orange Pi)
#
# It checks that:
#   1. Caddy has no `log` directive, so no access log (no server in the
#      adapted JSON has "logs", and no uncommented `log` line in the
#      Caddyfile other than the global `log default {` that drops loggers);
#   2. the services' journal lines hold no IP address other than the host's
#      own, loopback and the WireGuard pair;
#   3. their metrics lines are aggregate counters only: numbers under fixed
#      names, nothing that looks like a key or an address;
#   4. Caddy's own journal has no access-log line, and no address in an
#      error line (http.log.error, layer4). Other addresses in it are shown
#      as a warning: ACME validators' addresses appear when a certificate is
#      issued, and are not users'.
#
# Prints PASS / WARN / FAIL lines; exit 0 when nothing failed, 1 otherwise.
# Needs bash, grep and node (every host has it). Testing options, to run it
# against files instead of the host:
#   --caddyfile FILE  --journal FILE  --caddy-journal FILE  --since "7 days ago"
#   --own-ips "a b"   (default: hostname -I)

set -u

role="${1:-}"
shift || true
case "$role" in
  vm) units="zapp-blind-peer.service" ;;
  relay) units="zapp-dht-relay.service" ;;
  pi) units="zapp-push.service" ;;
  *) echo "usage: $0 vm|relay|pi [--caddyfile F] [--journal F] [--caddy-journal F] [--since S] [--own-ips 'a b']" >&2; exit 2 ;;
esac

caddyfile=/etc/caddy/Caddyfile
journal_file=""
caddy_journal_file=""
since="7 days ago"
own_ips="$(hostname -I 2>/dev/null || true)"
while [ $# -gt 0 ]; do
  case "$1" in
    --caddyfile) caddyfile="$2"; shift 2 ;;
    --journal) journal_file="$2"; shift 2 ;;
    --caddy-journal) caddy_journal_file="$2"; shift 2 ;;
    --since) since="$2"; shift 2 ;;
    --own-ips) own_ips="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

failed=0
pass () { echo "PASS  $*"; }
warn () { echo "WARN  $*"; }
fail () { echo "FAIL  $*"; failed=1; }

# IPv4; IPv6 with at least three colons; any IPv6 with a "::", whole (so
# 2001:db8:1::5 and a prefix like 2001:db8:: match as one). Times like
# 12:34:56 don't match.
ip_pattern='([0-9]{1,3}\.){3}[0-9]{1,3}|([0-9A-Fa-f]{1,4}:){3,7}[0-9A-Fa-f]{1,4}|([0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4})*)?::([0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4})*)?'
allowed_ips="127.0.0.1 0.0.0.0 ::1 :: 10.66.0.1 10.66.0.2 $own_ips"

# Addresses in stdin that aren't allowed, one per line, unique.
foreign_ips () {
  grep -oE "$ip_pattern" | sort -u | while read -r ip; do
    case " $allowed_ips " in *" $ip "*) ;; *) echo "$ip" ;; esac
  done
}

journal () {
  local file="$1"; shift
  if [ -n "$file" ]; then cat "$file"; return; fi
  local args=(--no-pager --quiet --output=cat --since "$since")
  for unit in "$@"; do args+=(--unit "$unit"); done
  journalctl "${args[@]}"
}

# 1. Caddy has no log directive.
if [ ! -f "$caddyfile" ]; then
  fail "caddy: $caddyfile not found"
else
  # The global `log default {` (it only drops loggers) is allowed; a site's
  # `log default` would also pass here, and the adapted config catches it.
  log_lines="$(grep -nE '^[[:space:]]*log([[:space:]]|\{|$)' "$caddyfile" | grep -vE '^[0-9]+:[[:space:]]*log[[:space:]]+default[[:space:]]*\{')"
  if [ -n "$log_lines" ]; then
    fail "caddy: a log directive in $caddyfile:"
    printf '%s\n' "$log_lines" | sed 's/^/      /'
  else
    pass "caddy: no log directive in $caddyfile"
  fi
  if command -v caddy >/dev/null 2>&1; then
    if adapted="$(caddy adapt --config "$caddyfile" --adapter caddyfile 2>/dev/null)"; then
      # Access logs exist only where a server has "logs" (any import included).
      logging_servers="$(printf '%s' "$adapted" | node -e '
        let c
        try { c = JSON.parse(require("fs").readFileSync(0, "utf8")) } catch { console.log("(unparsable)"); process.exit(0) }
        const servers = (((c || {}).apps || {}).http || {}).servers || {}
        for (const [name, s] of Object.entries(servers)) if (s && s.logs) console.log(name)
      ')"
      if [ -n "$logging_servers" ]; then
        fail "caddy: access logging on in the adapted config (an import may hold a log directive): $(echo $logging_servers)"
      else
        pass "caddy: the adapted config (imports included) has no access logging"
      fi
    else
      fail "caddy: caddy adapt failed on $caddyfile"
    fi
  else
    warn "caddy: no caddy binary here, imported files not checked"
  fi
fi

# 2. The services log no address.
# shellcheck disable=SC2086
service_lines="$(journal "$journal_file" $units)"
if [ -z "$service_lines" ]; then
  warn "journal ($units): no lines since $since; run it again once the service has run an hour"
fi
ips="$(printf '%s\n' "$service_lines" | foreign_ips)"
if [ -n "$ips" ]; then
  fail "journal ($units): lines with an IP address:"
  printf '%s\n' "$service_lines" | grep -E "$ip_pattern" | grep -F -f <(printf '%s\n' "$ips") | head -20 | sed 's/^/      /'
else
  pass "journal ($units): no IP addresses since $since"
fi

# 3. Metrics lines are aggregate counters only.
metrics_problems="$(printf '%s\n' "$service_lines" | node -e '
  const lines = require("fs").readFileSync(0, "utf8").split("\n")
  const name = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
  const suspicious = /[0-9a-fA-F]{16,}|[A-Za-z0-9_-]{43,}|\d+\.\d+\.\d+\.\d+|:.*:/
  let seen = 0
  const problems = []
  for (const line of lines) {
    let m = /^(?:.*?: )?([a-z][a-z ]*?) metrics (\{.*\})\s*$/.exec(line)
    if (m) {
      seen++
      let parsed
      try { parsed = JSON.parse(m[2]) } catch { problems.push("unparsable: " + line.slice(0, 120)); continue }
      const groups = Object.keys(parsed)
      if (groups.some(g => g !== "counters" && g !== "gauges")) problems.push(m[1] + ": unexpected groups " + groups.join(","))
      for (const g of ["counters", "gauges"]) {
        for (const [k, v] of Object.entries(parsed[g] || {})) {
          if (!name.test(k) || suspicious.test(k)) problems.push(m[1] + ": name " + JSON.stringify(k.slice(0, 40)))
          if (typeof v !== "number" || !Number.isFinite(v)) problems.push(m[1] + ": " + k + " is not a number")
        }
      }
      continue
    }
    if (/^clients=/.test(line)) {
      seen++
      if (!/^clients=\d+ addresses=\d+ opened=\d+ refused=\d+ firewalled=(true|false)$/.test(line)) problems.push("relay: " + line.slice(0, 120))
    }
  }
  console.log("seen " + seen)
  for (const p of problems) console.log(p)
')"
seen="$(printf '%s\n' "$metrics_problems" | sed -n 's/^seen //p')"
problems="$(printf '%s\n' "$metrics_problems" | grep -v '^seen ' || true)"
if [ -n "$problems" ]; then
  fail "metrics ($units): not aggregate-only:"
  printf '%s\n' "$problems" | head -20 | sed 's/^/      /'
elif [ "${seen:-0}" = "0" ]; then
  warn "metrics ($units): no metrics line yet (hourly; the relay's every minute)"
else
  pass "metrics ($units): $seen line(s), counters and gauges only"
fi

# 4. Caddy's own journal.
caddy_lines="$(journal "$caddy_journal_file" caddy.service)"
if printf '%s\n' "$caddy_lines" | grep -q 'http\.log\.access'; then
  fail "caddy journal: access-log lines (http.log.access) present"
else
  pass "caddy journal: no access-log lines"
fi
error_lines="$(printf '%s\n' "$caddy_lines" | grep -E '"logger":"(http\.log\.error|layer4)' || true)"
if [ -n "$(printf '%s\n' "$error_lines" | foreign_ips)" ]; then
  fail "caddy journal: client addresses in error lines (http.log.error, layer4); add the global 'log default { exclude ... }' from the example Caddyfile"
  printf '%s\n' "$error_lines" | head -3 | cut -c1-200 | sed 's/^/      /'
fi
caddy_ips="$(printf '%s\n' "$caddy_lines" | foreign_ips)"
if [ -n "$caddy_ips" ]; then
  warn "caddy journal: $(printf '%s\n' "$caddy_ips" | wc -l | tr -d ' ') address(es), expected only from ACME validation; check the lines:"
  printf '%s\n' "$caddy_lines" | grep -E "$ip_pattern" | grep -F -f <(printf '%s\n' "$caddy_ips") | head -5 | cut -c1-200 | sed 's/^/      /'
fi

if [ "$failed" = 0 ]; then echo "no-log check ($role): PASSED"; else echo "no-log check ($role): FAILED"; fi
exit "$failed"
