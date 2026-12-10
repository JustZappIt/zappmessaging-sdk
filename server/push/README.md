# Zapp push sender (P1)

The Web Push sender for the web app (v4 plan, section e). It runs on the owner's Orange Pi, reachable only through a WireGuard tunnel from the relay box. It has no dependencies beyond Node 22 or newer.

What it does:
- A device registers its browser `PushSubscription`. It gets back an id, a management secret and a token key.
- The device mints opaque tokens itself, one per (conversation, member). The server never sees how many exist or for whom.
- A member holding a token pings it. The server sends that device one push with an empty body, signed with VAPID (RFC 8292), with `TTL: 3600`, `Topic: msg` and `Urgency: high`. The service worker always shows "Zapp" / "New message" (W15).

What it keeps:
- Per subscription: the endpoint, a hash of the secret, the token key, the VAPID key id, and revoked token ids until those tokens expire.
- That is kept until the user turns notifications off, or until 30 days pass with no successful delivery.
- Times are stored to the hour only.
- It does not keep IPs, origins, the browser's `p256dh`/`auth` keys, or per-ping times.
- Logs are aggregate counters only.

## API

Every call is a JSON `POST` under `/v1/push/` (the key can also be fetched with `GET`). Binary values are base64url. The web reaches it with W7's route classes: `push-register` for everything except pings, `push-ping` for pings.

| Route | Body | Answer |
|---|---|---|
| `vapid` | `{}` | `200 { key }`: the current VAPID public key |
| `register` | `{ endpoint, keys: { p256dh, auth }, vapidKey }` | `201 { id, secret, tokenKey, maxTokenTtlMs }`; `410 stale-key` if `vapidKey` is not current; `403 endpoint-host`; `503 full` |
| `status` | `{ id, secret }` | `200`; `410 gone` (register again); `410 stale-key` (re-subscribe with the new key) |
| `unregister` | `{ id, secret }` | `200` (also when already gone) |
| `revoke` | `{ id, secret, tokens: [≤ 64] }` | `200 { revoked, invalid }`; `503 revocations-full` (retry later) |
| `ping` | `{ token }` | `202`; `410 gone` (forget this token); `429` rate limited; `503 busy` |

Other answers: `400` malformed, `403` wrong secret or origin, `404`, `405`, `413` too large, `429` with `Retry-After`.

- **CORS:** a request with an `Origin` header is served only for `PUSH_ALLOWED_ORIGINS`. Requests without one (mixFetch) are served.
- **Endpoints:** only on known push-service hosts (FCM, Mozilla, Apple, WNS; `PUSH_ENDPOINT_HOSTS`), over HTTPS on port 443. The server never connects anywhere else.

## Limits (plan g)

| What | Default |
|---|---|
| Pings per token | burst of 3, then 1 per 20 s |
| Pushes per subscription | 1000 per UTC day (`PUSH_SUBSCRIPTION_DAILY_PINGS`), counted when a push is sent to the push service. Pings that join a push already waiting (coalescing) count nothing |
| Pushes per token | 250 per UTC day (`PUSH_TOKEN_DAILY_PUSHES`): one sender's share of a recipient's day. A token is charged for the pushes its own pings scheduled |
| Management calls per subscription | 60 per hour |
| Registrations | 120 per minute in all |
| Requests | 12 000 per minute in all (a CPU guard) |
| Subscriptions | 20 000. When full, the oldest one that has never had a delivery is evicted; a working one never is |
| Revocations | 256 per subscription, 100 000 in all |
| Token lifetime | 31 days at most (the client uses 30) |
| Outbound | 8 in flight, 5000 queued, 10 s timeout |
| Coalescing | one push per subscription per 60 s, plus at most one trailing push |
| Request body | 8 KB |

Answers from the push service:
- `404`/`410`: the subscription is dropped.
- `401`/`403`: it is marked stale, so the device re-subscribes.
- `429`: that push-service host is backed off (Retry-After, at most 10 minutes).
- Anything else: counted and dropped. Pushes are never retried; a lost push only means the app catches up when it is opened.

## Running it on the Orange Pi

Everything marked **OWNER** needs the owner's input.

### Layout

```
browser ──mixFetch/HTTPS──▶ relay box :443 ──(SNI passthrough, still TLS)──▶ WireGuard ──▶ Pi: Caddy :443 ──▶ node 127.0.0.1:8790
                                                                                                     └──▶ push services (out through the tunnel)
```

- **TLS ends on the Pi**, so the relay box forwards encrypted bytes and can't read tokens or endpoints.
- **The Pi only sees the relay's tunnel address** as the source, never a user's IP.
- **The home IP is published nowhere.** The Pi dials out to the relay. With the full tunnel (`deploy/wg0.pi.conf.example`), the Pi's outbound pushes also leave through the relay box, so the push services see the relay's address too.

### ARM64 notes

- **Node:** install Node 24 (or 22) LTS for arm64, either the official `linux-arm64` tarball or NodeSource. Debian bookworm's own `nodejs` is 18, and Node 20 reached end of life in April 2026: both are too old for an internet-facing service. There is nothing native to compile: the server uses only Node's built-in modules (P-256 ECDSA comes from Node's OpenSSL).
- **Clock:** keep it in sync (`systemd-timesyncd` or chrony). VAPID JWT expiry and token expiry depend on it.
- **Storage:** the data file is small, and writes are debounced to one every 2 s at most. If the board has eMMC or an SSD, put `/var/lib` on it rather than the SD card.
- **Disk encryption:** use full-disk encryption (LUKS), as plan (i) says. A seized Pi then reveals nothing at rest. Running, it holds the VAPID key, the token keys and pseudonymous endpoints, but no messages, identities or IPs.

### Install

1. **Make a user and install the files:**
   ```sh
   sudo useradd --system --home /nonexistent --shell /usr/sbin/nologin zapp-push
   sudo mkdir -p /opt/zapp-push /etc/zapp-push
   sudo cp -r server/push/* /opt/zapp-push/
   sudo chown -R root:root /opt/zapp-push
   sudo chown root:zapp-push /etc/zapp-push
   sudo chmod 0750 /etc/zapp-push
   ```
2. **Make the VAPID key on the Pi** (OWNER). The private key never leaves the Pi:
   ```sh
   sudo node /opt/zapp-push/scripts/generate-vapid-key.js /etc/zapp-push/vapid-$(date +%Y%m%d).pem
   sudo ln -s vapid-$(date +%Y%m%d).pem /etc/zapp-push/vapid-current.pem
   sudo chown root:zapp-push /etc/zapp-push/vapid-*.pem
   sudo chmod 0640 /etc/zapp-push/vapid-*.pem
   ```
3. **Set the environment:** copy `deploy/push.env.example` to `/etc/zapp-push/push.env` and fill in the OWNER lines (`PUSH_VAPID_SUBJECT`, `PUSH_ALLOWED_ORIGINS`).
4. **Install the service:**
   ```sh
   sudo cp deploy/zapp-push.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now zapp-push
   curl -s http://127.0.0.1:8790/v1/push/vapid
   ```
5. **Caddy on the Pi:** copy `deploy/Caddyfile.pi.example` to `/etc/caddy/Caddyfile` and set the push host name (OWNER). Keep it free of any `log` directive. Caddy gets its certificate through the relay (step 7).
6. **WireGuard on the Pi:** copy `deploy/wg0.pi.conf.example` to `/etc/wireguard/wg0.conf` (mode 0600) and fill in the keys and the relay address (OWNER). Then:
   ```sh
   sudo systemctl enable --now wg-quick@wg0
   ```
   - If the relay box does not forward IPv6, use `AllowedIPs = 0.0.0.0/0` and turn off IPv6 on the Pi, so pushes never go out over the home connection.
7. **On the relay box** (O2, OWNER):
   - **WireGuard:** listen on UDP 51820 with the Pi as a peer (`AllowedIPs = 10.66.0.2/32`, the relay at `10.66.0.1/24`). For the full tunnel, enable IPv4 forwarding and masquerade `10.66.0.2` out of the public interface.
   - **Port 443:** pass the push host name through by SNI, without terminating TLS. With Caddy on the relay that needs the `caddy-l4` plugin: match `tls sni <push host>` on `:443` and `proxy 10.66.0.2:443`. Everything else goes to the relay's own sites. Check the syntax against the caddy-l4 version you build.
   - **Port 80:** reverse-proxy the push host name to `10.66.0.2:80`, so the Pi's Caddy can answer the ACME HTTP-01 challenge.
   - **No logs:** no `log` directive on either box.
   - **Firewall on the Pi:** accept 80 and 443 only on `wg0` from `10.66.0.1`.
8. **Point DNS** for the push host (OWNER) at the relay box's address.

### Rotating the VAPID key

1. Generate a new key file (step 2).
2. Point `PUSH_VAPID_KEY_FILE` at the new key and `PUSH_VAPID_PREVIOUS_KEY_FILE` at the old one, then restart the service.
3. While both are loaded:
   - **New registrations** must use the new key. The old key gets `410 stale-key`.
   - **Subscriptions made under the old key still get pushes**, signed with the old key. Their `status` answers `410 stale-key`, so each device re-subscribes with the new key the next time it opens (W15) and unregisters the old one.
4. After 30 days at the latest, remove `PUSH_VAPID_PREVIOUS_KEY_FILE`, restart, and delete the old key file. Any subscription still on the old key then gets `410` and re-subscribes.

If the old key is compromised, skip step 2's previous key. Every subscription is stale at once, and devices re-subscribe as they open.

### Operations

- **Metrics:** one aggregate line per hour in the journal: `journalctl -u zapp-push`. It has counters only.
- **Backups:** none are needed. Losing the data file only means devices register again, and members swap fresh tokens as they reconnect.
- **Stopping:** `systemctl stop zapp-push` flushes pending writes.
