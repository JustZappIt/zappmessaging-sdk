'use strict'

/**
 * Delivery of our own cores (plan b2 points 2-4 and 6-8): when to fall back to
 * the blind peer, what the `hold` lists, pushing the blocks, and the sending
 * states.
 *
 * One record per own core, persisted, so a closed tab resumes:
 *   need[r]    the length recipient r must reach (our length at each append while r was a recipient)
 *   known[r]   the most r's own claim has shown it holds
 *   pending    recipients whose tokens the hold lists (registered for)
 *   checks     the 30 s checks still to run, each for the length appended then
 *              and the members already pinged for that message
 *   sent, delivered  the sending states, as lengths
 *   period     the stamp period of the last hold the blind peer accepted
 *
 * The rules:
 * - On every append, a recipient absent from the whole view (no fresh claim of
 *   its own; or every member, above 60 members) is registered at once.
 * - 30 s after each append, any recipient not reached for that append's length
 *   is registered (reached: presence-view.js, both conditions).
 * - With everyone online and caught up, nothing is ever sent to the blind peer.
 * - Registering sends a signed `hold` with the token hashes of the pending
 *   recipients (hold.js, ack-tokens.js), then pushes the core over a link
 *   opened with a fresh key for this conversation.
 * - A hold lists at most MAX_TOKENS (99) recipients, the blind peer's limit.
 *   Owner and members keep a group to MAX_GROUP_MEMBERS (100), so at most 99
 *   are pending, but a roster taken before members checked the cap may be
 *   larger (claims carry up to 128). The hold lists the first
 *   99 in the order they were registered; a listed recipient keeps its place
 *   until it is released, so its acks at the blind peer stay valid. The rest
 *   are `unheld`: they get the core live, from us or from any member holding
 *   it, and take the next free places as listed ones are released (the hold
 *   is sent again then).
 *   While any are unheld, blocks they lack stay Sending…, not Sent, and each
 *   'hold' event lists them (`unheld`), so the page can say so. A place frees
 *   only when we see the listed recipient's own claim: acks at the blind peer
 *   while we are offline don't free one, as only we can sign a hold.
 * - Each message pings the recipients not caught up who gave us a push
 *   capability, pending ones too: above 50, a random 50 drawn afresh for
 *   each message, across its append and its 30 s check (plan e, D7).
 * - A member is pinged at most once per conversation every 2 minutes (owner
 *   decision on the SR, so the push server's daily cap only bounds abuse).
 *   A ping inside the cooldown is dropped, not queued, and doesn't count
 *   toward a message's 50: the first message after the cooldown pings again.
 *   In memory only: a reopened tab may ping once more.
 * - A hold's proof of work is bound to its period (pow.js) and the blind
 *   peer lets a hold lapse once its stamp is two periods old, so a hold still
 *   registered with blocks left to upload is sent again, freshly stamped, in
 *   each new period. Blocks uploaded under a stamp of their own period are
 *   kept their whole 30 days without one; renewing a hold whose blocks all
 *   aged out would bring them back once the blind peer's stub has gone.
 * - A pending recipient leaves the hold once its own claim shows it holds what
 *   it needs, or when it is removed; a hold with no tokens left releases the
 *   core and the blind peer purges it. Acks (catch-up.js) clear it from the
 *   other side while we are offline.
 * - Sending… until the blind peer (its replication peer's
 *   remoteContiguousLength) or every recipient holds a block: Sent. Delivered
 *   once every recipient's own claim shows it.
 *
 * Without a blind peer transport only the states are tracked.
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const sodium = require('sodium-universal')
const { ackToken, tokenHash } = require('./ack-tokens')
const { signHold, budgetFor, holdPeriod, MAX_TOKENS } = require('./hold')
const { BlindPeerClient } = require('./blind-peer-client')

const RECORD_PREFIX = 'v3/delivery/'
const INDEX_KEY = 'v3/delivery-index'
const CHECK_MS = 30 * 1000
const RESUME_DELAY_MS = 20 * 1000
const TICK_MS = 5 * 1000
const LINK_LINGER_MS = 30 * 1000
const MAX_PINGS = 50
const PING_COOLDOWN_MS = 2 * 60 * 1000
const MAX_HOLD_FAILURES = 10
const MAX_HOLD_RETRY_MS = 5 * 60 * 1000

/** Pending recipients past the hold's MAX_TOKENS, which the blind peer doesn't serve. */
const unheldOf = (rec) => rec.pending.slice(MAX_TOKENS)
/** How far we uploaded the core to the blind peer; a record saved before `uploaded` existed falls back to Sent. */
const uploadedOf = (rec) => rec.uploaded ?? rec.sent

class Delivery {
  /**
   * @param {Object} o
   * @param {Object} o.messenger the Messenger (states, views, sync, identity, push)
   * @param {BlindPeerClient|null} o.client
   * @param {Object} [o.options] { checkMs, resumeDelayMs, tickMs, linkLingerMs, random: n => uniform integer in [0, n) }
   */
  constructor ({ messenger, client, kv, now, timers, options = {} }) {
    this.m = messenger
    this.client = client
    this.kv = kv
    this.now = now
    this.timers = timers
    this.self = messenger.self
    this.checkMs = options.checkMs ?? CHECK_MS
    this.resumeDelayMs = options.resumeDelayMs ?? RESUME_DELAY_MS
    this.tickMs = options.tickMs ?? TICK_MS
    this.linkLingerMs = options.linkLingerMs ?? LINK_LINGER_MS
    this.random = options.random ?? (n => sodium.randombytes_uniform(n))
    this.pingCooldownMs = options.pingCooldownMs ?? PING_COOLDOWN_MS
    this._lastPing = new Map() // conversation id + '/' + member -> when we last pinged it
    this.records = new Map() // core hex -> record
    this.links = new Map() // conversation id -> { link, cores: Set, idleSince }
    this._busy = new Map() // core hex -> promise chain
    this._queued = new Set() // cores with an evaluation queued and not started
    this._saved = new Map() // core hex -> JSON last written
    this._startedAt = 0
    this._tick = null
    this._resume = null
    this.closed = false
  }

  async ready () {
    this._startedAt = this.now()
    for (const core of (await this.kv.get(INDEX_KEY)) || []) {
      const rec = await this.kv.get(RECORD_PREFIX + core)
      if (rec) {
        this.records.set(core, rec)
        this._saved.set(core, JSON.stringify(rec))
      }
    }
    this._tick = this.timers.setInterval(() => this.tick(), this.tickMs)
    // Let direct peers connect first; then re-check what is still unsent.
    this._resume = this.timers.setTimeout(() => this.resume(), this.resumeDelayMs)
  }

  get starting () {
    return this.now() - this._startedAt < this.resumeDelayMs
  }

  /** A record that is still being worked on. */
  _active (rec) {
    return rec.pending.length > 0 || rec.registered || rec.checks.length > 0 || rec.sent < rec.length || rec.delivered < rec.length
  }

  /**
   * After a local append to one of our cores.
   * @param {Object} state
   * @param {Object} a { coreKey, length, index, epoch, extra: identities that must also get this append }
   */
  async onAppend (state, { coreKey, length, index, epoch, extra = [] }) {
    if (state.deleted) return
    let rec = this.records.get(coreKey)
    if (!rec) {
      rec = { conv: state.id, core: coreKey, index, epoch, length: 0, need: {}, known: {}, sticky: [], pending: [], registered: false, start: 0, lastSeq: 0, sent: 0, delivered: 0, checks: [], failures: 0, dirty: false }
      this.records.set(coreKey, rec)
      await this.kv.put(INDEX_KEY, [...this.records.keys()])
    }
    rec.length = Math.max(rec.length, length)
    const recipients = new Set(state.order.filter(r => r !== this.self))
    for (const r of extra) {
      recipients.add(r)
      if (!rec.sticky.includes(r)) rec.sticky.push(r)
    }
    for (const r of recipients) rec.need[r] = Math.max(rec.need[r] || 0, length)
    const check = { at: this.now() + this.checkMs, length, pinged: [] }
    rec.checks.push(check)

    // Absent from the whole view: register now. Right after start the view
    // is still empty, so then only the 30 s check decides.
    const view = this.m.views.get(state.id)
    if (!this.starting) {
      const absent = [...recipients].filter(r => !view || view.fallback || !view.isOnline(r))
      if (absent.length) this._register(state, rec, absent, check)
    }
    await this._save(rec)
    this._run(rec)
  }

  /** Claims changed in a conversation: states and releases may move. */
  onClaims (state) {
    for (const rec of this.records.values()) {
      if (rec.conv === state.id && this._active(rec)) this._run(rec)
    }
  }

  /** A member was removed: its token leaves every hold except where it must still get the removal. */
  memberRemoved (state, member) {
    for (const rec of this.records.values()) {
      if (rec.conv !== state.id || rec.sticky.includes(member)) continue
      delete rec.need[member]
      delete rec.known[member]
      if (rec.pending.includes(member)) {
        rec.pending = rec.pending.filter(r => r !== member)
        rec.dirty = true
      }
      this._run(rec)
    }
  }

  /**
   * The conversation was deleted, or we were removed from it: stop all its
   * delivery. Its records leave memory and storage, an evaluation still
   * running for one finds it dropped and writes nothing back, and its
   * blind-peer link closes. Returns signed releases (holds with no tokens,
   * which the blind peer answers by purging the core) for every hold it may
   * have accepted, for the caller to send; a core no longer open can't sign
   * one, and the blind peer drops it at the 30-day cap (plan b3).
   */
  async forget (conversationId) {
    const releases = []
    for (const [core, rec] of [...this.records]) {
      if (rec.conv !== conversationId) continue
      rec.dropped = true
      this.records.delete(core)
      this._saved.delete(core)
      const entry = this.m.sync.entry(core)
      if ((rec.registered || rec.holding) && entry && entry.core.keyPair) {
        // Above any hold still on its way, so the blind peer refuses that one after this.
        const seq = Math.max(this.now(), rec.lastSeq + 1, (rec.holding || 0) + 1)
        releases.push(signHold(entry.core.keyPair, { seq, ts: this.now(), start: rec.start, budget: 0, tokens: [] }))
      }
      await this.kv.del(RECORD_PREFIX + core)
      await this.kv.put(INDEX_KEY, [...this.records.keys()])
    }
    for (const key of [...this._lastPing.keys()]) if (key.startsWith(conversationId + '/')) this._lastPing.delete(key)
    const slot = this.links.get(conversationId)
    if (slot) {
      this.links.delete(conversationId)
      if (slot.link) slot.link.close().catch(() => {})
    }
    return releases
  }

  /** Re-check everything not yet sent, as if just appended (a reopened tab). */
  resume () {
    this._resume = null
    for (const rec of this.records.values()) {
      if (!this._active(rec)) continue
      if (rec.sent < rec.length && !rec.checks.length) rec.checks.push({ at: this.now(), length: rec.length })
      // A hold the blind peer accepted stays there; one that didn't go out
      // is still marked dirty. Re-sending it would re-list tokens that have
      // acked since, and bring back a core the blind peer already purged.
      rec.retryAt = 0
      this._run(rec)
    }
  }

  tick () {
    if (this.closed) return
    for (const rec of this.records.values()) if (this._active(rec)) this._run(rec)
    this._closeIdleLinks()
  }

  /** 'delivered' | 'sent' | 'sending', or null for a core we don't track. */
  stateOf (coreKey, seq) {
    const rec = this.records.get(coreKey)
    if (!rec || seq >= rec.length) return null
    return seq < rec.delivered ? 'delivered' : seq < rec.sent ? 'sent' : 'sending'
  }

  /** Cores with blocks still Sending… (W11's beforeunload reads this). */
  sending () {
    return [...this.records.values()]
      .filter(rec => rec.sent < rec.length)
      .map(rec => ({ conversationId: rec.conv, coreKey: rec.core, sent: rec.sent, length: rec.length }))
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  _run (rec) {
    const prev = this._busy.get(rec.core) || Promise.resolve()
    // Bursts of claims queue one evaluation, not one each.
    if (this._queued.has(rec.core)) return prev
    this._queued.add(rec.core)
    const next = prev.then(() => {
      this._queued.delete(rec.core)
      return this._evaluate(rec)
    }).catch(err => this.m.emit('warning', err))
    this._busy.set(rec.core, next)
    return next
  }

  async _entry (rec) {
    const entry = this.m.sync.entry(rec.core)
    if (entry) return entry
    const state = this.m.states.get(rec.conv)
    return state ? this.m.sync.openWriter(state, rec.index, rec.epoch) : null
  }

  async _evaluate (rec) {
    if (this.closed || rec.dropped) return
    const state = this.m.states.get(rec.conv)
    if (!state) return
    const view = this.m.views.get(rec.conv)
    const isCurrent = state.members.get(this.self)?.current?.key === rec.core
    const recipients = Object.keys(rec.need)

    // What each recipient's own claim shows (only meaningful for our current core).
    if (view && isCurrent) {
      for (const r of recipients) {
        const held = view.heldBy(r, this.self)
        if (held > (rec.known[r] || 0)) rec.known[r] = held
      }
    } else if (view) {
      // An earlier core of ours (a rotation or a re-key). Claims only speak of
      // current cores, so read a connected recipient's replication of this
      // core directly. One we aren't connected to counts as done with it once
      // its own fresh claim lists our successor (same roster): it learned
      // that from this core's next-core record, from our `cores` frame on a
      // connection this core replicated over too, or, after a re-key, from
      // the owner. Only that last can run ahead of this core's final blocks
      // (those within 30 s of the switch), until it is connected to us.
      // Without this every earlier core went to the blind peer with every
      // recipient's token, and its record never ended.
      const entry = this.m.sync.entry(rec.core)
      const peers = this.m.sessions.get(rec.conv)?.peers
      for (const r of recipients) {
        const conn = peers?.get(r)?.conn
        const link = conn && entry ? (entry.core.peers || []).find(p => p.stream === conn) : null
        const held = link ? link.remoteContiguousLength : (view.heldBy(r, this.self) >= 0 ? rec.need[r] : 0)
        if (held > (rec.known[r] || 0)) rec.known[r] = held
      }
    }
    const has = (r, length) => (rec.known[r] || 0) >= length

    // Release recipients whose own claim shows what they needed.
    const before = rec.pending.length
    rec.pending = rec.pending.filter(r => rec.need[r] !== undefined && !has(r, rec.need[r]))
    if (rec.pending.length !== before) rec.dirty = true

    // The 30 s checks that are due.
    const now = this.now()
    const due = rec.checks.filter(c => c.at <= now)
    if (due.length) {
      rec.checks = rec.checks.filter(c => c.at > now)
      let again = null
      for (const check of due) {
        const late = []
        for (const r of recipients) {
          if (rec.sticky.includes(r)) continue // a removed member: only when absent at the append
          const target = Math.min(check.length, rec.need[r])
          if (has(r, target)) continue
          if (view && isCurrent && view.reached(r, this.self, target)) {
            // Reached through a neighbour only: that holds while it lasts (a
            // claim outlives its connection by up to 30 s, and a neighbour may
            // lie about what it holds). Look again until r's own claim shows
            // the blocks, or r drops out of the view and is registered.
            // The look again stands for the latest such message, and
            // keeps its pings so it never pings more than 50 for it.
            if (!again || check.length > again.length) again = check
            continue
          }
          late.push(r)
        }
        if (late.length) this._register(state, rec, late, check)
      }
      if (again) rec.checks.push({ at: now + this.tickMs, length: again.length, pinged: again.pinged || [] })
    }

    // States. A removed member that must still get its removal record isn't
    // counted for Delivered: its claims are no longer read.
    let delivered = rec.length
    // Every recipient holds the blocks below this, but the unheld: the blind
    // peer stores only from the hold's start, so one behind it would keep
    // `uploaded` (and the link) short of the length for as long as it is unheld.
    let floor = rec.length
    const unheld = unheldOf(rec)
    for (const r of recipients.filter(r => !rec.sticky.includes(r))) {
      delivered = Math.min(delivered, has(r, rec.need[r]) ? rec.length : (rec.known[r] || 0))
      if (!unheld.includes(r)) floor = Math.min(floor, rec.known[r] || 0)
    }
    const entry = (rec.registered || rec.dirty) ? await this._entry(rec) : this.m.sync.entry(rec.core)
    const uploaded = this.client && entry ? Math.min(this.client.heldLength(entry.core, floor), rec.length) : 0
    // Like Sent, kept across a reopen (the upload counts are in memory only),
    // so a reopened tab doesn't upload again what the blind peer has.
    rec.uploaded = Math.max(uploadedOf(rec), uploaded)
    // The blind peer serves only the recipients its hold lists: blocks an
    // unheld one lacks aren't Sent.
    let held = uploaded
    for (const r of unheld) held = Math.min(held, rec.known[r] || 0)
    const sent = Math.max(delivered, held)
    const changed = delivered > rec.delivered || sent > rec.sent
    rec.delivered = Math.max(rec.delivered, delivered)
    rec.sent = Math.max(rec.sent, sent, rec.delivered)

    // The core grew past the budget the last hold declared: the blind peer
    // refuses blocks beyond it, so declare a larger one.
    if (rec.registered && entry && budgetFor(entry.core.byteLength) > (rec.budget || 0)) rec.dirty = true
    // A new period with blocks still to upload: renew the hold with a fresh
    // stamp, so they get their 30 days. Not once refusals made us give up on it.
    if (rec.registered && uploadedOf(rec) < rec.length && rec.period !== holdPeriod(this.now()) && (rec.failures || 0) < MAX_HOLD_FAILURES) rec.dirty = true
    if (rec.dirty && this.client) await this._syncHold(rec, state, entry)
    // Only while the blind peer lacks blocks: an idle link closes after
    // linkLingerMs, and reopening it on every tick churned fresh links.
    else if (rec.registered && entry && this.client && uploadedOf(rec) < rec.length) await this._upload(rec, entry)

    await this._save(rec)
    if (changed) {
      this.m.emit('delivery', { conversationId: rec.conv, coreKey: rec.core, length: rec.length, sent: rec.sent, delivered: rec.delivered })
    }
  }

  /** `check` is the message (its 30 s check) these recipients are behind on. */
  _register (state, rec, recipients, check) {
    const behind = recipients.filter(r => rec.need[r] !== undefined && (rec.known[r] || 0) < rec.need[r])
    if (!behind.length) return
    const added = behind.filter(r => !rec.pending.includes(r))
    if (added.length) {
      rec.pending.push(...added)
      rec.dirty = true
    }
    // Pending ones too: a member registered for an earlier message is pinged
    // for this one as well (the scheduler drops a ping already waiting).
    this._ping(state, behind, check).catch(err => this.m.emit('warning', err))
  }

  /**
   * Plan e, D7: at most 50 per message, a fresh random draw for each, among
   * the members not already pinged for it (`check.pinged` keeps them) and
   * not pinged in this conversation within the cooldown.
   */
  async _ping (state, members, check = { pinged: [] }) {
    if (typeof this.m.pushPing !== 'function') return
    // Before the await: a look again made from this check (_evaluate) must
    // share this list. A check from resume() or an older record has none.
    if (!check.pinged) check.pinged = []
    const tokens = await this.m.push.tokens(state.id)
    const now = this.now()
    const cooling = (r) => now - (this._lastPing.get(state.id + '/' + r) ?? -Infinity) < this.pingCooldownMs
    const targets = members.filter(r => tokens[r] && !check.pinged.includes(r) && !cooling(r))
    for (let i = targets.length - 1; i > 0; i--) {
      const j = this.random(i + 1)
      ;[targets[i], targets[j]] = [targets[j], targets[i]]
    }
    // Chosen and recorded without an await between, so two calls for one
    // message can't both spend the same budget.
    const chosen = targets.slice(0, Math.max(0, MAX_PINGS - check.pinged.length))
    check.pinged.push(...chosen)
    for (const member of chosen) this._lastPing.set(state.id + '/' + member, now)
    if (this._lastPing.size > 4096) {
      for (const [key, at] of this._lastPing) if (now - at >= this.pingCooldownMs) this._lastPing.delete(key)
    }
    for (const member of chosen) {
      await this.m.pushPing({ conversationId: state.id, member, token: tokens[member] })
    }
  }

  async _syncHold (rec, state, entry) {
    if (!entry || !entry.core.keyPair) return
    if (rec.retryAt && this.now() < rec.retryAt) return
    if (!rec.pending.length && !rec.registered) {
      rec.dirty = false
      return
    }
    // The first block some listed recipient lacks. It moves back when a
    // recipient that holds less than the others is listed later.
    const listed = rec.pending.slice(0, MAX_TOKENS)
    let start = rec.length
    for (const r of listed) start = Math.min(start, rec.known[r] || 0)
    const seq = Math.max(this.now(), rec.lastSeq + 1)
    const tokens = listed.map(r => tokenHash(ackToken(this.m.identity, r, b4a.from(rec.core, 'hex'))))
    const budget = budgetFor(entry.core.byteLength)
    const ts = this.now()
    const body = signHold(entry.core.keyPair, { seq, ts, start, budget, tokens })
    rec.holding = seq
    try {
      await this.client.hold(body)
    } catch (err) {
      rec.holding = 0
      if (rec.dropped) return
      rec.failures++
      // The tick retries, backing off: each try signs a hold and stamps its
      // proof of work, which shouldn't run every few seconds while the blind
      // peer is unreachable. A refusal won't change by itself, so give up on
      // it after a few tries rather than loop forever.
      rec.retryAt = this.now() + Math.min(this.tickMs * 2 ** Math.min(rec.failures, 16), MAX_HOLD_RETRY_MS)
      if (BlindPeerClient.refused(err) && rec.failures >= MAX_HOLD_FAILURES) rec.dirty = false
      this.m.emit('warning', err)
      return
    }
    rec.holding = 0
    if (rec.dropped) return
    rec.lastSeq = seq
    rec.start = start
    rec.budget = budget
    rec.period = holdPeriod(ts)
    rec.failures = 0
    rec.retryAt = 0
    rec.dirty = false
    rec.registered = rec.pending.length > 0
    this.m.emit('hold', { conversationId: rec.conv, coreKey: rec.core, recipients: listed, unheld: unheldOf(rec), start })
    if (rec.registered) await this._upload(rec, entry)
  }

  /** Push the core to the blind peer over this conversation's own link. */
  async _upload (rec, entry) {
    if (this.closed || rec.dropped) return
    let slot = this.links.get(rec.conv)
    if (!slot) {
      slot = { link: null, cores: new Set(), idleSince: 0, opening: null }
      this.links.set(rec.conv, slot)
    }
    // A link whose stream has gone (the browser's relay link dropped) never
    // comes back by itself: open a fresh one and add its cores again.
    if (slot.link && (slot.link.stream.destroying || slot.link.stream.destroyed)) {
      slot.link.close().catch(() => {})
      slot.link = null
      slot.cores.clear()
    }
    if (!slot.link) {
      if (!slot.opening) slot.opening = this.client.connect(hcrypto.keyPair()).finally(() => { slot.opening = null })
      try {
        slot.link = await slot.opening
      } catch (err) {
        this.links.delete(rec.conv)
        this.m.emit('warning', err)
        return
      }
      if (this.closed || rec.dropped) return slot.link.close()
    }
    if (slot.cores.has(rec.core)) return
    slot.cores.add(rec.core)
    this.client.watch(entry.core)
    entry.core.replicate(slot.link.stream)
    try {
      await slot.link.addCore(entry.core.key)
    } catch (err) {
      slot.cores.delete(rec.core)
      rec.dirty = true // re-hold, then add again
      this.m.emit('warning', err)
    }
  }

  /** Close a conversation's link once the blind peer holds all it was given. */
  _closeIdleLinks () {
    const now = this.now()
    for (const [conv, slot] of this.links) {
      if (!slot.link) continue
      const busy = [...slot.cores].some(core => {
        const rec = this.records.get(core)
        return rec && rec.registered && uploadedOf(rec) < rec.length
      })
      if (busy) {
        slot.idleSince = 0
        continue
      }
      if (!slot.idleSince) slot.idleSince = now
      if (now - slot.idleSince < this.linkLingerMs) continue
      this.links.delete(conv)
      slot.link.close().catch(() => {})
    }
  }

  async _save (rec) {
    if (rec.dropped) return
    const json = JSON.stringify(rec)
    if (this._saved.get(rec.core) === json) return
    this._saved.set(rec.core, json)
    await this.kv.put(RECORD_PREFIX + rec.core, rec)
  }

  async close () {
    this.closed = true
    this.timers.clearInterval(this._tick)
    this.timers.clearTimeout(this._resume)
    await Promise.all([...this._busy.values()].map(p => p.catch(() => {})))
    for (const slot of this.links.values()) if (slot.link) await slot.link.close().catch(() => {})
    this.links.clear()
  }
}

module.exports = { Delivery, CHECK_MS, RESUME_DELAY_MS, MAX_PINGS, PING_COOLDOWN_MS }
