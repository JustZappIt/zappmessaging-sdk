# Zapp blind peer: mirror, connection relay, invite mailbox, media retention, v3 API

This is the only authored copy of Zapp's blind-peer server code. The Android
repository vendors a generated bundle of it for its own deployment; regenerate
that bundle rather than editing it, or the two will drift.

Stock `blind-peer-cli` mirrors encrypted Hypercores but does not serve the
`blind-relay` Protomux protocol, so pointing Hyperswarm's `relayThrough` option
at a stock blind peer can never relay a peer connection. It also has nowhere to
put a first invite, which is what the mailbox is for. Image bytes ride the
mirror in per-conversation media cores; `media-retention.js` clears those a
week after their last new block, so the mirror holds images only long enough
to deliver them while message history stays until storage pressure evicts it.
The relay records a priority only for cores it has never seen, so the module
protects history two ways: message cores are promoted to priority 1 as their
owners register them (the announce request every build sends), and on the
first start after an upgrade every record already on the relay is promoted
once, recorded in `media-retention.json` inside the storage directory. Upgrade
the relay before shipping clients that send images; media cores registered
before the marker exists become permanent.

```bash
cd server
npm install --omit=dev
BLIND_PEER_STORAGE=/opt/blind-peer/data \
BLIND_PEER_PORT=49737 \
BLIND_PEER_MAX_STORAGE=10gb \
npm start
```

Keep the existing storage directory to preserve the configured blind-peer public
key. Allow UDP and TCP 49737. All three services run under that one key.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `BLIND_PEER_STORAGE` | `./blind-peer-data` | Corestore path; also the mailbox's parent |
| `BLIND_PEER_PORT` | `49737` | HyperDHT UDP/TCP port |
| `BLIND_PEER_MAX_STORAGE` | `10gb` | Mirror storage ceiling |
| `BLIND_PEER_TRUSTED_KEYS` | none | Comma-separated z32 keys allowed to announce |
| `INVITE_MAILBOX_DIR` | `$BLIND_PEER_STORAGE/invite-mailbox` | One JSON file per mailbox: phones' v1 at the top, the web's v3 under `v3/` |
| `INVITE_MAILBOX_HTTP_PORT` | `49739` | Mailbox HTTP listener |
| `INVITE_MAILBOX_HTTP_HOST` | `127.0.0.1` | Keep on loopback; terminate TLS in front |
| `INVITE_MAILBOX_MAX_RPM` | `600` | Aggregate HTTP request ceiling for the phones' v1 routes |
| `INVITE_MAILBOX_PROTOMUX_DAILY_BYTES` | `16mb` | Envelope bytes one address (IPv6: one /64) may send to the phones' Protomux `put` per day, refused attempts included; checked before the ceiling below. Generous because phones behind carrier NAT share an address |
| `INVITE_MAILBOX_PROTOMUX_PUT_RPM` | `600` | Aggregate ceiling over the phones' Protomux `put` |
| `INVITE_MAILBOX_V3_MAX_RPM` | `12000` | Overload guard over the web's v3 routes, before any check. Not a fairness limit: every web user shares the Nym exits, so a ceiling near honest load lets one client 429 them all. The nonce table grows with it |
| `INVITE_MAILBOX_V3_DEPOSITS_RPM` | `600` | v3 deposits of new boxes, charged after the proof of work (a box sent again is answered as a retry and not charged); signed reads keep their per-identity limit only |
| `INVITE_MAILBOX_MAX_BYTES_PER_RECIPIENT` | `262144` | Byte budget per v1 (phone) mailbox |
| `INVITE_MAILBOX_V3_MAX_BYTES_PER_RECIPIENT` | `1048576` | Byte budget per v3 mailbox: ten full 96 KiB group invites |
| `INVITE_MAILBOX_DAILY_DEPOSITS` | `50` | Deposits one source may make to one mailbox per day |
| `INVITE_MAILBOX_V1_DISK_BUDGET` | `250mb` | The phones' v1 share of the store, in 4 KiB blocks per file; v1 mail is evicted only within it (with the next, replaces the old 10,000-entry ceiling and the single `INVITE_MAILBOX_DISK_BUDGET`; a deploy that still sets only that one gets it split a quarter and three quarters, and setting it beside either of these fails at startup) |
| `INVITE_MAILBOX_V3_DISK_BUDGET` | `750mb` | The web's v3 share, the same way: a v1 flood can't evict web invites, nor a v3 flood phones' |
| `INVITE_MAILBOX_POW_BITS` | `19` | Proof-of-work zero bits per 32 KiB of a v3 deposit. The web client stamps at 19 and follows a raise up to 23 from the refusal (see "Raising the proof-of-work bits") |
| `INVITE_MAILBOX_CORS_ORIGINS` | `https://app.justzappit.xyz` | Browser origins allowed on the v3 routes |
| `INVITE_MAILBOX_SOURCE_HEADER` | `x-forwarded-for` | Header carrying the client address from the TLS terminator (last value used); empty = the socket address. Hashed in memory only, to rank depositors for eviction |
| `INVITE_MAILBOX_SWEEP_INTERVAL_MS` | 1 day | Retention sweep period (also runs at start) |
| `MEDIA_RETENTION_MAX_AGE_MS` | 7 days | Clear a media core this long after its last new block |
| `MEDIA_RETENTION_MIN_INTERVAL_MS` | 1 hour | Least time between two retention passes |
| `BLIND_API_HTTP_PORT` | `49741` | v3 blind-peer API listener |
| `BLIND_API_HTTP_HOST` | `127.0.0.1` | Keep on loopback; terminate TLS in front |
| `BLIND_API_CORS_ORIGINS` | `https://app.justzappit.xyz` | Comma-separated browser origins allowed to call the API |
| `BLIND_API_DIR` | `$BLIND_PEER_STORAGE/blind-api` | The API's own RocksDB (holds, stubs, arrival times, tombstones) |
| `BLIND_API_POW_BITS` | `18` | Proof-of-work zero bits per MiB of declared budget. A stamp is good for one 30-day period (see "Hold stamps are bound to a period"). The web client stamps at 18 and follows a raise up to 22 (see "Raising the proof-of-work bits") |
| `BLIND_API_V2_SWEEP_FROM` | off | ISO date or epoch ms when v2 per-block aging starts; set to the later of W17 + 30 days and deploy + 30 days |
| `BLIND_API_HOST_DAILY_BYTES` | `200mb` | Bytes one remote address may upload in 24 hours |
| `BLIND_API_HOST_CAPS` | none | Per-address overrides, `ip=size,…`, for addresses that front many users: the web app's dht-relay. Never Nym exits: web replication arrives through the dht-relay, so an exit here only lifts the cap for UDP tunnelled through a Nym IP-router exit. Such an address carries web traffic only: it may register held cores (bounded by their holds' budgets and proof of work, and not charged to its cap) and no v2 core at all, since the web never registers one. Don't list an address phones connect through |
| `BLIND_API_MAX_HELD_CORES` | `250000` | v3 text holds at once (503 past it). Photos never count here |
| `BLIND_API_MAX_HELD_MEDIA_CORES` | `4000` | v3 photo holds at once (503 past it), a quota of their own so photos can never refuse a text hold. A photo hold declares at most 1 MiB, so the default bounds held photos at about 4.2 GB, under half the default `BLIND_PEER_MAX_STORAGE`; raise the two together (quota × 1.05 MB ≤ half the storage). `0` holds no photos |
| `BLIND_API_HELD_ALERT_PERCENT` | `50` | Share of either quota at which the API logs one `blind api alert:` line and counts `alert.textHeld` or `alert.mediaHeld`; again only after the count falls below nine tenths of that share (45% at the default), so a count hovering at the share logs once |
| `BLIND_API_MAX_RPM` | `12000` | Overload guard over every request, before any check. Not a fairness limit: every web user shares the Nym exits and the relay, so a ceiling near honest load lets one client 429 them all. Keep it at or below a tenth of the history nonce table (125,000) |
| `BLIND_API_NEW_CORES_RPM` | `1200` | Holds for cores the API has no record or stub of, charged after the signature and proof of work; releases of such cores, which carry no proof of work, have a bucket of their own at the same rate. Text and photos each have their own pair of buckets at this rate, so a burst of photos never delays text. Renewals and acks of held cores never wait on either |
| `BLIND_API_HISTORY_RPM` | `10` | Signed history-listing requests per identity per minute |
| `BLIND_API_SWEEP_INTERVAL_MS` | 1 hour | Retention sweep period |
| `BLIND_API_COMPACT_INTERVAL_MS` | 1 day | Least time between two RocksDB compactions, each run after a sweep when anything was deleted since the last (see "Deleted bytes leave the disk"). `0` turns it off, and the 30-day promise then rests on RocksDB's own compactions |

## Publishing the mailbox over HTTPS

Clients that can reach the DHT use the Protomux mailbox on the existing Noise
connection and need nothing here. The HTTPS listener exists for networks that
drop UDP outright, and it must stay on loopback with a TLS terminator in front.

**The reverse proxy has to strip the path prefix.** The client posts to
`<INVITE_MAILBOX_URL>/put`, `/list` and `/ack`, and the server matches the
request path against exactly those three names. Forwarding `/zapp-invite/put`
unstripped makes every request 404, the client silently falls back to the DHT
path, and firewalled peers fail exactly as they did before this server existed.

```caddyfile
handle_path /zapp-invite/* {
    reverse_proxy 127.0.0.1:49739
}
```

`handle_path` strips the matched prefix; plain `handle` does not. Verify with:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  -X POST -H 'content-type: application/json' -d '{}' \
  https://<host>/zapp-invite/put
```

400 means the route works and the empty body was rejected on its merits. 404
means the prefix is still being forwarded.

The web app's sealed mailbox (v3) uses the same listener and the same
prefix: its mailbox base URL is `https://<host>/zapp-invite`, and it posts to
`/v3/put`, `/v3/list` and `/v3/ack` under it (`mailbox/v3.js`). Those routes
answer CORS preflights for `INVITE_MAILBOX_CORS_ORIGINS` only; the phones'
routes ignore `Origin`, as before. Caddy must pass the client address in
`X-Forwarded-For` (its default) and must not log this site block. A POST of
`{}` to `https://<host>/zapp-invite/v3/put` answers 400.

## The v3 blind-peer API

`blind-api/` serves the web app's blind-peer requests (`POST /v3/blind/hold`,
`POST /v3/blind/ack`) and gates the blind peer itself: a v3 core is stored
only while a signed, proof-of-work-stamped hold covers it, only up to the
bytes that hold declared, and is cleared as recipients ack or 30 days after
each block arrived. Phones' v2 cores keep mirroring as before; from
`BLIND_API_V2_SWEEP_FROM` on, their blocks also age out 30 days after
arrival (blocks already stored at deploy are dated to the deploy), and a core
with nothing left keeps a tombstone record without its referrer so a phone
reconnecting doesn't upload its whole history again.

`blind-api/wire/` is a copy of the client's wire code in `core/lib/v3`, so
this directory deploys on its own. Edit the originals and run
`node scripts/sync-server-wire.js`; `npm test` fails if the copies drift.
A live install that vendors this server must vendor `blind-api/` (wire
included) and `mailbox/` next to `blind-peer-relay.js`.

`POST /v3/blind/history` (`blind-api/history.js`) is the signed history
listing: the identity's own signature under `zapp-history:v1`, at most 5
minutes old and never replayed, returns the v2 cores that still name that
identity as referrer and still hold a block, at most 200, a page at a time.
Nobody can list another identity's cores, and nothing about the request is
logged.

Unlike the mailbox, these routes are forwarded **without** stripping the
prefix, and the site block must not log requests:

```caddyfile
handle /v3/blind/* {
    reverse_proxy 127.0.0.1:49741
}
```

A POST of `{}` to `https://<host>/v3/blind/hold` answers 400; 404 means the
prefix was stripped. The API logs one aggregate metrics line an hour and
nothing per request: no address, key or body.

### Deleted bytes leave the disk

A purge, an aged-out block, a tombstone or a media-retention clear only
writes RocksDB tombstones: the bytes stay in SST files, blob files and the
write-ahead log until a compaction drops them. After a sweep, if anything was
deleted since the last run and `BLIND_API_COMPACT_INTERVAL_MS` (a day) has
passed since it, the API compacts every RocksDB that holds user data: the
blind peer's (records, and the `corestore` column family with blocks, trees
and bitfields) and its own (`BLIND_API_DIR`). A deleted byte is off the disk
at most a day, a sweep period and one run after its deletion. The first
sweep after a start compacts if the last run (kept in the API's database) is
over a day old, since a deletion before the restart may still be pending. The
mailbox keeps plain files and unlinks them, so it has nothing to compact.

Each run rewrites the live data (blob garbage collection is forced, since a
deleted block shares its blob file with live ones), so it needs free disk
space up to the mirror's size while it runs, and the mirror grows up to the
blind peer's `maxBytes`. It runs off the event loop and requests keep being
served. A stop waits for the database being compacted; if systemd kills the
service first, RocksDB recovers at the next start and the run is repeated.
It logs one line, `compaction: done in 12.3s` (or `compaction: failed`,
retried after the next sweep), and counts `compactions` and
`compactionErrors` in the hourly metrics line.

One thing survives a compaction: the MANIFEST keeps the boundary keys of
SST files it has seen (a core key, or an index key such as a referrer),
never a block or a value, and RocksDB writes a fresh one only when it opens
the database. A restart of the service clears them:
`deploy/vm/zapp-blind-peer-restart.timer` restarts it on the 1st and the 15th
of each month.

### Text and photo quotas

A hold says whether it holds text or a photo (`wire/hold.js`: v1 holds are
text; v2 holds sign a kind), and a core keeps the kind of its first hold.
Text holds count against `BLIND_API_MAX_HELD_CORES` and photo holds against
`BLIND_API_MAX_HELD_MEDIA_CORES`, each with its own new-core buckets, so a
full photo quota refuses only new photos (`holdRefused.media-full`) and text
keeps its whole quota (`holdRefused.full`). Under storage pressure, after
the largest recent writers, held photos are evicted before held text.

Deploy this server before any client that sends v2 holds. A server from
before kinds answers a v2 hold 403 `hold: unsupported version`, and the
client then shows the photo as failed (`refused`); text, still v1, is
unaffected. Holds stored before the upgrade count as text.

On the O2 dashboard, watch the gauges `heldText` and `heldMedia` (counts)
and `heldTextPercent` and `heldMediaPercent` (share of each quota), and
alert on the `blind api alert:` log line or the `alert.textHeld` and
`alert.mediaHeld` counters, which fire at `BLIND_API_HELD_ALERT_PERCENT`
(50% by default, the H5 threshold). `heldCores` is still every hold.

### Hold stamps are bound to a period

A hold's proof of work (`wire/pow.js`, stamp `v: 2`) is bound to the core,
the budget and the 30-day period of the hold's signed `ts`
(`wire/hold.js` `holdPeriod`: whole 30-day periods since the epoch). The
server accepts a stamp only for the period of the hold's own `ts`, which is
already kept within 10 minutes past and 2 minutes ahead of the server's
clock, so clock skew at a period edge needs nothing more. A stamp from
another period is refused 403 `pow: wrong period`
(`holdRefused.wrong-period`).

A held record lapses at the first sweep once its last stamp is two periods
old, however recent its blocks (`purged.lapsed`): a stamp pays for its own
period and the next, so at least 30 days and at most 60 (a renewal just
before a lapse may date its `ts` in the next period). Keeping a core held,
and so keeping either quota full, costs a fresh stamp per core at least
every 60 days, where one stamp used to hold a core for good (SR H5). That
is recurring, not large: at the default bits about 7 CPU-hours per 60 days
for the whole text quota and minutes for the photo quota, so the 50% alert
still matters. Web clients renew a hold, freshly stamped, in each new
period while it has blocks left to upload; blocks uploaded under a stamp of
their own period keep their whole 30 days. Records stored before this
change count from their last hold.

Deploy this server before the clients that send period-bound stamps, and
both before launch: a server from before answers their holds 403
`pow: missing`, and a client from before (stamps `v: 1`) gets the same from
this server. Nothing new to configure.

### Raising the proof-of-work bits

Both APIs accept any stamp at or above their bits, and refuse one below
them 403 with the bits they need, `{ "error": "pow: too weak", "powBits": N }`
(also on every other proof-of-work refusal: `pow: missing`, `pow: invalid`,
`pow: wrong period`, `pow: wrong unit count`). A web client that has this
(SDK `core/lib/v3/pow-bits.js`) stamps that hold or deposit once more at
`N` and sends it again, and stamps everything after for that server at `N`
until the page reloads. It follows at most 4 bits above its own (holds 22,
deposits 23: 16 times the work), so a server asking more than that gets
no re-stamp, and a second refusal is final as before. It never stamps
below its own bits.

So `BLIND_API_POW_BITS` and `INVITE_MAILBOX_POW_BITS` can be raised by
up to 4 with a restart and no client release, once the web build that
carries this SDK change is the one users run. Each raise costs a client
one refused request and one extra stamp per server per session. Before
that build, a raise refuses every web hold or deposit. Lowering needs
nothing: clients keep stamping at their own bits, which a lower server
accepts; a page that followed a raise keeps it until it reloads. Watch
`holdRefused.too-weak` and `v3.pow` after a raise.

Size a hold raise by the largest budget, not 1 MiB. The re-stamp keeps
the hold's signed `ts`, which must arrive within 10 minutes, so the first
stamp and the re-stamp together must fit in them. At 1.1-2.5 s per MiB in
browsers at 18 bits (W8), +4 (16 times the work) leaves holds above about
14 MiB refused `hold: stale` on slow devices, after up to 10 minutes of
work each try; +2 fits the 50 MiB cap on most. Watch `holdRefused.stale`
too.

## What the server can and cannot see

Envelope bodies are encrypted to the recipient and signed by the sender; the
server verifies the signature and the recipient binding, then stores opaque
ciphertext. It does learn which identity is writing to which identity, which is
the routing metadata the mailbox cannot avoid.

`put` is open by necessity: a sender has no way to authenticate to a mailbox
belonging to someone who has never been online. Phones' v1 envelopes are capped
at 16 KB and bounded per sender; the web's v3 boxes are sealed (the server
doesn't learn the sender), up to 96 KiB, the size of a full group's invite, and
each costs proof of work bound to the recipient and the bytes. Per mailbox,
entries, bytes and deposits per source per day are capped; a mailbox at its cap
refuses new deposits and never drops what it holds (a handful of addresses
could otherwise rank a person's real invites out of their mailbox). The phones'
v1 mail and the web's v3 mail each have a disk budget: under pressure each
drops, within its own share only, the newest entries of the largest depositors
(the bytes each source still has stored, all deposited in the last 30 days),
down to the size of the one depositing and never from a smaller one, and a
depositor larger than everyone left is refused. A flood
therefore stays evictable for its whole 30 days. A source is the client
address (an IPv6 address counts per /64), salted and hashed, and kept in memory
only, beside each of its entries, until the entry is acked, evicted or 30 days
old. IPv6 sources are ranked by their /48, so a flood spread thin over many
/64s still ranks as the one large source it is; daily caps stay per /64. At
most 50,000 v1 and 50,000 v3 entries are tracked (40 to 65 MB); when that is
full, a deposit makes room the same way or is refused. Nothing about a
depositor is written to disk. The salt is random per process, so a restart forgets every
source. Entries stored before it are then ranked by the day their file was
last written (the file's own modification time): each day counts as one
source, by its files' disk charge, newest file first, and only when the disk
is short. A flood on disk at a restart is one or a few large days, so it goes
first; an earlier day's mail is reached only once every larger day is down to
its size. The cost: those entries no longer have their own sources, so a flood
sent after a restart from many addresses, each smaller than a day, can reach
them once the larger days are gone. Through Nym many people share an exit
address, so there proof of work is what a flood pays.
Listings are paged so a flooded mailbox stays drainable.

An entry's id is a hash of what was deposited, and an ack leaves a small
dedupe record, so a retried deposit (the web sends a request up to three
times) stores nothing new, even after it was read. The records (id and deposit
time, nothing about a depositor) are kept in `acked-v1` and `acked-v3` in the
mailbox directory, outside the disk budgets, at most 100,000 of each kind (about
15 MB of memory and up to 10 MB of disk each); past that the earliest acked
go first, which the metrics line counts as `dedupeDropped`. Entries and dedupe
records are deleted 30 days after deposit by a sweep that runs at start and
daily.
The mailbox logs one aggregate line an hour and one per sweep: no address,
recipient, key or body.

`list` and `ack` are restricted to the mailbox owner: over Protomux by the Noise
connection key, over HTTPS by an Ed25519 signature with a nonce and a
five-minute freshness window (v3 lets the identical signed request through
three times, for the web's retries; each is idempotent). An acknowledgement is
a delete, so the client applies an invite (or stores it as pending) before
sending one.

The relay forwards opaque encrypted UDX traffic for anyone who asks. Apply host
bandwidth limits and monitor usage before treating this as production
infrastructure.
