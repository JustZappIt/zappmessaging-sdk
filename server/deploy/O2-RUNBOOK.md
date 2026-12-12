# O2 runbook: deploying the v4 messaging servers

The owner runs this. Each step says what to run and what "done" looks like. Do
the steps in order: the blind peer must be upgraded before any client that
sends v2 holds or period-bound stamps, and the server refuses v1 stamps, so
the server and zapp-web's W17 build (#121) go together.

Three hosts:

| Host | Runs | Files here |
|---|---|---|
| Oracle VM (exists) | the live blind peer (`zapp-blind-peer.service`) with the mailbox and, after step 4, the v3 blind API; Caddy; ntfy; the FCM gateway | `vm/`, `alert/` |
| Relay box (Hetzner CX23, to buy) | the dht-relay fork behind Caddy (with caddy-l4); the WireGuard end of the Pi's tunnel | `relay-box/` |
| Orange Pi (home) | the push sender, reached only through WireGuard | `../push/deploy/`, `pi/` |

## What the owner provides

1. Host access to the three machines, and a maintenance window for the VM (step 4 restarts the phones' blind peer).
2. The relay box: bought, Ubuntu 24.04, with its public IPv4.
3. Three host names under a domain the owner controls (none can be `.invalid`, `sslip.io`-style or private: zapp-web's release check refuses them):
   - `relay.<domain>` → relay box (the `relay`, `wss://`),
   - `blind.<domain>` → Oracle VM (`blindPeer`, and `mailbox` at `/zapp-invite`),
   - `push.<domain>` → relay box too (passed through to the Pi).
4. An alert webhook URL that takes a plain-text POST: an ntfy topic (the VM's own ntfy, or ntfy.sh with a long random topic) or a mail-to-webhook bridge.
5. A contact for the VAPID subject (`mailto:` or `https:`), and optionally an e-mail for ACME expiry notices.
6. The Pi with full-disk encryption (LUKS) and Node 22+ (arm64).
7. The release date that turns R1 on (for step 11), once known.
8. Optionally, a preferred Nym gateway and IPR for `chats-launch.json` (`null` otherwise).

Keys are generated on the host that uses them and never leave it; only public keys are copied (WireGuard, VAPID, the blind peer's key).

Every template marks what to fill with `CHANGE_ME` (or `OWNER`). After filling a host's files, `grep -rn CHANGE_ME /etc/zapp-* /etc/wireguard /etc/caddy` must print nothing.

## 1. Buy the relay box

Hetzner CX23 (€5.99/month excl. VAT); fallback CPX12 or OVH VPS-1. Install Node 22 or newer, Caddy (official apt repo), WireGuard (`apt install wireguard`).

Firewall (Hetzner's and/or ufw): inbound TCP 22, 80, 443; UDP 51820 (WireGuard) and 49737-49742 (the relay's HyperDHT node). Nothing else. With ufw, also `ufw logging off`: its block log records the source address of every refused packet.

**Done:** SSH works; `node --version` is v22+; `ip -4 addr` shows the public IPv4 you were given.

## 2. DNS

Create A records: `relay` and `push` → relay box IPv4; `blind` → Oracle VM IPv4. No AAAA unless the host really serves IPv6.

**Done:** `dig +short relay.<domain> push.<domain> blind.<domain>` prints the right addresses.

## 3. WireGuard keys

On the relay box: `umask 077; wg genkey | tee /etc/wireguard/relay.key | wg pubkey`. On the Pi: the same into `pi.key`. Exchange the two **public** keys only.

- Relay box: `relay-box/wg0.relay.conf.example` → `/etc/wireguard/wg0.conf` (0600); check the interface name (`ip route get 1.1.1.1`); `echo net.ipv4.ip_forward=1 > /etc/sysctl.d/99-zapp-wg.conf; sysctl --system`; `systemctl enable --now wg-quick@wg0`.
- Pi: `../push/deploy/wg0.pi.conf.example` → `/etc/wireguard/wg0.conf` (0600), with `Endpoint = <relay box IPv4>:51820`; `apt install openresolv iptables` (wg-quick sets `DNS` with openresolv; the conf's firewall lines use iptables); `systemctl enable --now wg-quick@wg0`.

**Done:** `wg show` on both shows a handshake under 2 minutes old; on the Pi, `ping -c1 10.66.0.1` answers, `ip route get 9.9.9.9` says `dev wg0`, and `/etc/resolv.conf` names only `9.9.9.9` (DNS through the tunnel, P1 review); `iptables -S INPUT` on the Pi lists the three `wg0` rules before any other rule, and `iptables -S FORWARD` on the relay box lists the two `wg0` DROP rules last.

## 4. Blind peer and mailbox on the VM (first, before any client)

The SDK server at **7349a8c or later** (it refuses v1 hold stamps, so zapp-web must ship #121's re-vendor), with `blind-api/compaction.js` (see "Compaction" below). Nothing about the phones changes: FCM forwarding, its rate limit and the doorbell stay in the wrapper.

1. **Snapshot.** Run the O1 snapshot again (`server/deploy/snapshot/collect.js`, then `verify.js` on your machine) and confirm `/opt/zapp-blind-push/blind-peer-server.js` is the G1 state: `sha256sum` prints `a40787700f3492cda82eae5fda4749a55b29e964d18cdb6c768f97a8caf07001` (zapp-android's wrapper plus `live-wrapper-wakeup-off.patch`). If it differs, the live wrapper holds something the repository doesn't (the doorbell, say): stop and diff it before patching.
2. **Stop and back up** (window starts). First check that the old `blind-peer.service`, if the host has one, is inactive and disabled (`systemctl is-active blind-peer; systemctl is-enabled blind-peer`), because it would clash on ports 49739 and 49737. Then `systemctl stop zapp-blind-peer; tar -C /var/lib -czf /root/zapp-blind-peer-pre-o2.tgz zapp-blind-peer`. After the backup, the free space `df -h /var/lib/zapp-blind-peer` shows plus what `du -sh /var/lib/zapp-blind-peer` shows must be at least twice `maxBytes` in blind-peer.json plus the mailbox's budgets (2 × 10 GB + 1 GB = 21 GB with the live values): the mirror grows up to `maxBytes`, and each compaction needs free room up to the mirror's size while it rewrites it (see "Compaction" below). If not, `systemctl start zapp-blind-peer` (the window ends with nothing changed) and report it.
3. **Vendor the server code.** From a checkout of this repository at the deploy commit, copy `server/invite-mailbox.js media-retention.js blind-relay.js inert-wakeup.js` and the directories `server/mailbox/` and `server/blind-api/` (with `wire/`) into `/opt/zapp-blind-push/vendor/` (root:root, 0644 files, 0755 dirs). Then:
   ```sh
   cd /opt/zapp-blind-push
   npm ls hypercore hypercore-storage hypercore-crypto rocksdb-native
   node -e "require('./vendor/blind-api'); require('./vendor/invite-mailbox')"
   ```
   `npm ls` must show, resolved under blind-peer 3.12.2, hypercore 11.34.1 (the live lockfile's; `server/package.json` pins 11.35.1, and the server's blind-API, mailbox and wakeup tests pass on both), hypercore-storage 3.2.0, hypercore-crypto 3.7.0 and rocksdb-native 3.17.2. If one is missing or differs, stop and report it; don't `npm install` on the live host unreviewed (the FCM gateway runs from the same `node_modules`).
4. **Patch the wrapper:** `patch -p1 --fuzz=0 --dry-run -d /opt/zapp-blind-push < vm/live-wrapper-o2.patch`, then without `--dry-run`; `node --check /opt/zapp-blind-push/blind-peer-server.js`; `sha256sum` of it prints `6a0c973004593286143da94b8e7a892281a95d77368dbf174c08f3d9bf49b7e8`.
5. **Environment:** `vm/blind-api.env.example` and `vm/mailbox.env.example` → `/etc/zapp-blind-push/blind-api.env` and `mailbox.env` (root:zapp-push, 0640). Fill `BLIND_API_HOST_CAPS` with the relay box's IPv4. Leave `BLIND_API_V2_SWEEP_FROM` unset. Check both parse:
   ```sh
   systemd-run --pipe --wait -p User=zapp-push \
     -p EnvironmentFile=/etc/zapp-blind-push/mailbox.env -p EnvironmentFile=/etc/zapp-blind-push/blind-api.env \
     /usr/bin/node -e "for (const m of ['mailbox','blind-api']) { const c = require('/opt/zapp-blind-push/vendor/' + m + '/config'); c.resolve(c.fromEnv(process.env)) } console.log('config ok')"
   ```
6. **Unit drop-in and restart timer:** `vm/zapp-blind-peer.o2.conf` → `/etc/systemd/system/zapp-blind-peer.service.d/o2.conf`; `install -m 0644 vm/zapp-blind-peer-restart.service vm/zapp-blind-peer-restart.timer /etc/systemd/system/`; `systemctl daemon-reload; systemd-analyze verify zapp-blind-peer.service zapp-blind-peer-restart.timer; systemctl enable --now zapp-blind-peer-restart.timer` (it uses `try-restart`, which does nothing while the service is stopped).
7. **Start:** `systemctl start zapp-blind-peer` (window ends).
8. **Caddy:** add `vm/Caddyfile.vm.example`'s site block (with the `blind` host name) to `/etc/caddy/Caddyfile`, and its `log default { exclude http.log.error }` to the global options block; `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile; systemctl reload caddy`.

**Done:**
- `journalctl -u zapp-blind-peer -n 50` shows `blind-peer ready: <the same key as before the window>` and `blind api: existing blocks dated to deploy for N core(s)`, and no error.
- `ss -ltnp | grep -E ':4973[79]|:49741'` shows 49739 and 49741 on `127.0.0.1` only.
- `systemctl list-timers zapp-blind-peer-restart.timer` shows the next run on the 1st or the 15th at 04:00 UTC (up to 10 minutes later). After that run, `journalctl -u zapp-blind-peer-restart -n 5` shows it finished and `journalctl -u zapp-blind-peer` shows `blind-peer ready: <the same key>` again.
- From any machine (each answers `400`; `404` means a prefix problem):
  ```sh
  for p in v3/blind/hold zapp-invite/v3/put zapp-invite/put; do
    curl -sS -o /dev/null -w "$p %{http_code}\n" -X POST -H 'content-type: application/json' -d '{}' https://blind.<domain>/$p
  done
  ```
  and the phones' existing route `https://<existing ntfy host>/zapp-invite/put` still answers `400`.
- `curl -si -X OPTIONS -H 'Origin: https://app.justzappit.xyz' -H 'Access-Control-Request-Method: POST' https://blind.<domain>/v3/blind/hold` shows `access-control-allow-origin: https://app.justzappit.xyz`.
- The phones still get pushes: `notification forwarded` lines keep appearing in the journal.
- G1's checks still hold (plan (b), "Verify afterwards"): the stranger probe gets nothing, two phones exchange a DM with one offline, FCM arrives (store build), the ntfy doorbell rings (foss build), and `register-push-endpoint` answers.

**Compaction (M8, deletion is logical only):** the blind API compacts the blind peer's RocksDB and its own after a sweep that follows a deletion, at most once per `BLIND_API_COMPACT_INTERVAL_MS` (a day), and after the first sweep at start if the last run is over a day old, which on this first start it always is (server/README.md, "Deleted bytes leave the disk"). Each run rewrites the live mirror (hence the free-space check in step 2). Within a few minutes of step 7 the journal shows `compaction: done in Ns`: that first run is the measurement on this VM, so note N. If it says `compaction: failed`, or N is near an hour (the sweep period), report it.
The MANIFEST keeps SST boundary keys (a core key or referrer, never a block) until RocksDB reopens the database: `zapp-blind-peer-restart.timer` (step 6) restarts the service on the 1st and the 15th at 04:00 UTC, so they go within 17 days. Confirm the VM's boot volume is encrypted at rest (Oracle encrypts block volumes by default; check the console).

## 5. Alerts on the VM

```sh
install -d -m 0755 /opt/zapp-o2 /etc/zapp-o2
install -m 0644 alert/o2-alert.js /opt/zapp-o2/
install -m 0600 alert/alert.env.example /etc/zapp-o2/alert.env      # fill ALERT_WEBHOOK_URL
install -m 0644 alert/zapp-o2-alert.service alert/zapp-o2-alert.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now zapp-o2-alert.timer
```

Test the webhook once with a fake line:

```sh
echo 'blind api alert: test from O2 setup, ignore' > /tmp/o2-test.txt
set -a; . /etc/zapp-o2/alert.env; set +a
ALERT_STATE_DIR=/tmp/o2-test node /opt/zapp-o2/o2-alert.js --journal-file /tmp/o2-test.txt
rm -r /tmp/o2-test /tmp/o2-test.txt
```

**Done:** the test message arrives where the owner watches; `systemctl list-timers zapp-o2-alert.timer` shows the next run; `journalctl -u zapp-o2-alert -n 5` shows `o2-alert: N line(s), 0 alert(s)`. It forwards the `blind api alert:` line (50% of either quota) and any rise of `holdRefused.full`, `holdRefused.media-full`, `purged.lapsed`, `dedupeDropped` and `compactionErrors`.

## 6. The relay on the relay box

```sh
git clone https://github.com/JustZappIt/zapp-dht-relay /opt/zapp-dht-relay
git -C /opt/zapp-dht-relay checkout dd71f05        # main with R1 (#1); or a later reviewed commit
cd /opt/zapp-dht-relay && npm ci --omit=dev
install -d -m 0755 /etc/zapp-dht-relay
echo '# Nym IPR exits: empty until R1 passes (step 10)' > /etc/zapp-dht-relay/ip-cap-overrides.txt
install -m 0644 relay-box/zapp-dht-relay.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now zapp-dht-relay
```

Caddy with layer4: `caddy add-package github.com/mholt/caddy-l4; apt-mark hold caddy`; `relay-box/Caddyfile.relay.example` → `/etc/caddy/Caddyfile` with the `relay` and `push` names; `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile; systemctl restart caddy`.

**Done:**
- `journalctl -u zapp-dht-relay` shows `Relay is listening at host 127.0.0.1 ... 49443`, a `clients=` line each minute, and **no** `firewalled` warning after a minute.
- `curl -si --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' https://relay.<domain>/ | head -1` prints `HTTP/1.1 101`.
- With two clients of the relay on two different networks (the web app, or step 10's harness), the relay's line shows `addresses=2`. `addresses=1` means the PROXY header isn't reaching Caddy and every client counts as one address: fix before launch.

## 7. The push sender on the Pi

Follow `server/push/README.md`, "Install", steps 1 to 6 and 8, with `../push/deploy/Caddyfile.pi.example` (it now binds to `10.66.0.2` only) and the drop-in `pi/caddy-after-wg.conf` → `/etc/systemd/system/caddy.service.d/after-wg.conf`. Step 7 of that README is this runbook's steps 3 and 6. The Pi's Caddy has `admin off`: use `systemctl restart caddy`, not reload.

**Done:**
- `ss -ltnp | grep caddy` on the Pi shows only `10.66.0.2:80` and `10.66.0.2:443`.
- From outside: `curl -s https://push.<domain>/v1/push/vapid` returns `{"key":"..."}` with a valid certificate. That key is `vapidKey` (step 9).
- `journalctl -u zapp-push -n 5` shows `push sender listening, vapid key ...`.

## 8. The no-log check, on each host

After the services have run at least an hour (so a metrics line exists), copy `o2-nolog-check.sh` and run `sudo ./o2-nolog-check.sh vm` on the VM, `relay` on the relay box, `pi` on the Pi.

**Done:** each ends `no-log check (<role>): PASSED`. A `WARN` about addresses in Caddy's journal is expected only for ACME validation lines; read them.

## 9. zapp-web's launch values

In `config/chats-launch.json` (PR #121):

| Key | Value |
|---|---|
| `relay` | `wss://relay.<domain>` |
| `blindPeer` | `https://blind.<domain>` |
| `mailbox` | `https://blind.<domain>/zapp-invite` |
| `push` | `https://push.<domain>` |
| `blindPeerKey` | the blind peer's public key in hex: on the VM, `cd /opt/zapp-blind-push && node -e "console.log(require('hypercore-id-encoding').decode(process.argv[1]).toString('hex'))" <key from 'blind-peer ready:'>` (the public key, never the seed) |
| `vapidKey` | the key from step 7 |
| `nym` | the preferred gateway and IPR, or `null` |
| `privateRelayRoute` | `false` until step 10 passes |

**Done:** `node scripts/chats-launch.mjs` passes; `ZAPP_RELEASE=1 npm run build` passes; `node scripts/chats-launch.mjs --live` exits 0 (every server answers, the VAPID key matches).

## 10. R1 re-run against the deployed relay

Re-run W0's relay half (the W0 spike harness) with its relay set to `wss://relay.<domain>`, against plan (d)'s "Target for the re-run gate" column.

**Done, if it passes:** write the Nym IPR exits into `/etc/zapp-dht-relay/ip-cap-overrides.txt` (README "Nym exits"; replace the file atomically), `systemctl reload zapp-dht-relay` (the journal says `ip-cap-overrides: reloaded, N entries`), and set `privateRelayRoute` to `true` in #121. If it fails, launch with it `false`; step 11's date then counts from the later release that turns it on.

## 11. Real iPhone push check

An installed build of #121 with the launch values, served from an origin in the servers' allowed origins.

**Done:** Apple accepts the empty-body push; the notice reads "Zapp" / "New message"; tapping it opens Chats; and the Pi's DNS still goes through the tunnel (step 3's check).

## 12. Date the v2 sweep

Set `BLIND_API_V2_SWEEP_FROM` in `/etc/zapp-blind-push/blind-api.env` to the release that turns R1 on, plus 30 days (D12), and no earlier than step 4's deploy plus 30 days. `systemctl restart zapp-blind-peer` in a quiet moment.

**Done:** `grep V2_SWEEP_FROM /etc/zapp-blind-push/blind-api.env` shows the date; the service is active with the same `blind-peer ready:` key.

## 13. W17's go

The owner's go-ahead, then #121 is merged and released (its launch checklist, step 7), and `node scripts/check-deploy.mjs https://app.justzappit.xyz` passes.
