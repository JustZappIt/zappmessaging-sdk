'use strict'

/**
 * The merged presence/"have" view of one conversation (plan b2 points 1-2,
 * audit F1/F2). Pure state plus a clock; the session feeds it frames.
 *
 * - Each member keeps the newest valid claim per member, and forwards the
 *   merged set to its neighbours, sending each neighbour only what changed
 *   since it last sent to it, with a hop count. With 8 neighbours this
 *   reaches every member within a few hops.
 * - A claim older than 60 s counts as gone. A member whose claim is older
 *   than 30 s is treated as offline (the sender's 30 s rule).
 * - Up to 60 members the merged view is used. Above 60 (group links allow
 *   100) every other member is treated as offline, and claims are no longer
 *   forwarded: only each member's own claim goes to its direct neighbours.
 *
 * M4b reads `absent()`, `isOnline()` and `reached()` to decide fallback
 * registration and push. Nothing here talks to the blind peer.
 */

const b4a = require('b4a')
const { signClaim, verifyClaim } = require('./claims')

const FRESH_MS = 30 * 1000
const STALE_MS = 60 * 1000
const MAX_VIEW_MEMBERS = 60
const MAX_HOPS = 16
const MAX_FUTURE_SKEW_MS = 30 * 1000

class PresenceView {
  /**
   * @param {Object} o
   * @param {import('./conversation-state').ConversationState} o.state
   * @param {{publicKey: Buffer, secretKey: Buffer}} o.identity
   * @param {() => number} [o.now]
   */
  constructor ({ state, identity, now = Date.now }) {
    this.state = state
    this.identity = identity
    this.self = b4a.toString(identity.publicKey, 'hex')
    this.now = now
    this.rosterHash = state.rosterHash()
    this._claims = new Map() // identity hex -> { claim, receivedAt, via }
    this._sent = new Map() // peer id -> Map(identity hex -> ts sent)
  }

  /** Above 60 members the view is not trusted for delivery decisions. */
  get fallback () {
    return this.state.order.length > MAX_VIEW_MEMBERS
  }

  /** Call after any roster or current-core change. */
  refreshRoster () {
    this.rosterHash = this.state.rosterHash()
    for (const id of [...this._claims.keys()]) {
      if (!this.state.members.has(id)) this._claims.delete(id)
    }
    for (const sent of this._sent.values()) sent.clear()
  }

  /** Sign and store our own claim over the lengths we hold, in roster order. */
  own (lengths) {
    const claim = signClaim(this.identity, {
      ctx: this.state.ctx,
      ts: this.now(),
      rosterHash: this.rosterHash,
      lengths
    })
    this._claims.set(this.self, { claim, receivedAt: this.now(), via: null })
    return claim
  }

  /**
   * Take claims a neighbour sent. Keeps only valid, fresh, newer claims of
   * current members. Returns how many were accepted.
   */
  ingest (claims, fromPeer) {
    const now = this.now()
    let accepted = 0
    for (const c of Array.isArray(claims) ? claims : []) {
      if (!c || !b4a.isBuffer(c.identity) || c.identity.byteLength !== 32) continue
      const id = b4a.toString(c.identity, 'hex')
      if (id === this.self || !this.state.members.has(id)) continue
      if (!Number.isSafeInteger(c.ts) || c.ts > now + MAX_FUTURE_SKEW_MS || now - c.ts > STALE_MS) continue
      const hops = Number.isSafeInteger(c.hops) && c.hops >= 0 ? c.hops + 1 : MAX_HOPS + 1
      if (hops > MAX_HOPS) continue
      const existing = this._claims.get(id)
      // The same claim over a shorter path replaces a copy whose unsigned hop
      // count a neighbour inflated to stop us forwarding it.
      if (existing && (existing.claim.ts > c.ts || (existing.claim.ts === c.ts && existing.claim.hops <= hops))) continue
      if (!verifyClaim(c, this.state.ctx)) continue
      this._claims.set(id, {
        claim: { identity: c.identity, ts: c.ts, rosterHash: c.rosterHash, lengths: c.lengths.slice(), sig: c.sig, hops },
        receivedAt: now,
        via: fromPeer
      })
      accepted++
    }
    return accepted
  }

  /**
   * The claims to send `peer` now: those newer than what we last sent it,
   * minus the peer's own claim and claims it gave us. Marks them sent.
   */
  changesFor (peer) {
    const now = this.now()
    let sent = this._sent.get(peer)
    if (!sent) {
      sent = new Map()
      this._sent.set(peer, sent)
    }
    const out = []
    for (const [id, entry] of this._claims) {
      if (id === peer || entry.via === peer) continue
      if (this.fallback && id !== this.self) continue
      if (now - entry.claim.ts > STALE_MS || entry.claim.hops >= MAX_HOPS) continue
      if ((sent.get(id) || -1) >= entry.claim.ts) continue
      sent.set(id, entry.claim.ts)
      out.push(entry.claim)
    }
    return out
  }

  forgetPeer (peer) {
    this._sent.delete(peer)
  }

  /** Drop claims that have gone stale. */
  prune () {
    const now = this.now()
    for (const [id, entry] of this._claims) {
      if (now - entry.claim.ts > STALE_MS) this._claims.delete(id)
    }
  }

  claimOf (identity) {
    const entry = this._claims.get(String(identity).toLowerCase())
    if (!entry || this.now() - entry.claim.ts > STALE_MS) return null
    return entry.claim
  }

  /** Online = a claim of theirs no older than 30 s. Above 60 members: never. */
  isOnline (identity) {
    const id = String(identity).toLowerCase()
    if (id === this.self) return true
    if (this.fallback) return false
    const claim = this.claimOf(id)
    return !!claim && this.now() - claim.ts <= FRESH_MS
  }

  /**
   * `identity`'s own fresh claim shows it holds `length` blocks of `writer`'s
   * current core (plan b2 point 2, first condition). The claim must be over
   * the same roster, or its lengths mean nothing to us.
   */
  reached (identity, writer, length) {
    if (!this.isOnline(identity)) return false
    const claim = this.claimOf(identity)
    if (!claim || !b4a.equals(claim.rosterHash, this.rosterHash)) return false
    const index = this.state.order.indexOf(String(writer).toLowerCase())
    return index >= 0 && index < claim.lengths.length && claim.lengths[index] >= length
  }

  /** Members (not us) the sender must treat as offline right now. */
  absent () {
    return this.state.order.filter(id => id !== this.self && !this.isOnline(id))
  }

  snapshot () {
    return this.state.order.map(id => {
      const claim = this.claimOf(id)
      return {
        identity: id,
        online: this.isOnline(id),
        ts: claim ? claim.ts : null,
        hops: claim ? claim.hops : null,
        sameRoster: claim ? b4a.equals(claim.rosterHash, this.rosterHash) : false
      }
    })
  }
}

module.exports = { PresenceView, FRESH_MS, STALE_MS, MAX_VIEW_MEMBERS, MAX_HOPS }
