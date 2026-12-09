'use strict'

/**
 * Bounded fan-out for groups (plan b2 point 1, audit M-j).
 *
 * In a group with more than 8 other members, each member keeps direct
 * connections to at most 8 members it picked: the admin plus 7 random
 * members, re-drawn hourly. Any holder serves any core, so messages spread
 * member to member through these neighbours.
 *
 * Connections are symmetric, picks are not: a connection is kept when either
 * side picked the other (each side tells the other with a `picks` frame).
 * The admin is everyone's pick, so it keeps every connection; that load on
 * the admin is the plan's design. Everyone else also refuses connections
 * beyond a hard cap, so being picked by many can't overload a member.
 *
 * Small groups (and DMs) connect to everyone.
 */

const sodium = require('sodium-universal')

const NEIGHBOUR_CAP = 8
const REDRAW_MS = 60 * 60 * 1000
// Non-admins keep at most this many connections in total: their own 8 picks
// plus members who picked them. Random picks put about 7 such members on
// each, so this leaves a wide margin before anything is refused.
const MAX_CONNECTIONS = 24

function randomIndex (n) {
  // Uniform in [0, n) without modulo bias.
  return sodium.randombytes_uniform(n)
}

class NeighbourPolicy {
  /**
   * @param {Object} o
   * @param {string} o.self our identity (hex)
   * @param {() => string|null} o.admin returns the admin identity (hex) or null
   * @param {() => string[]} o.members returns all members in roster order
   * @param {(n: number) => number} [o.random] uniform integer in [0, n)
   */
  constructor ({ self, admin, members, random = randomIndex, cap = NEIGHBOUR_CAP, maxConnections = MAX_CONNECTIONS }) {
    this.self = self
    this._admin = admin
    this._members = members
    this.random = random
    this.cap = cap
    this.maxConnections = maxConnections
    this._picks = new Set()
    this.redraw()
  }

  others () {
    return this._members().filter(id => id !== this.self)
  }

  /** Small groups and DMs: no cap, everyone connects to everyone. */
  get capped () {
    return this.others().length > this.cap
  }

  isAdminSelf () {
    return this._admin() === this.self
  }

  /** Draw a fresh set of picks: the admin, then random members up to the cap. */
  redraw () {
    const others = this.others()
    if (others.length <= this.cap) {
      this._picks = new Set(others)
      return this._picks
    }
    const picks = new Set()
    const admin = this._admin()
    if (admin && admin !== this.self && others.includes(admin)) picks.add(admin)
    const pool = others.filter(id => !picks.has(id))
    while (picks.size < this.cap && pool.length > 0) {
      const i = this.random(pool.length)
      picks.add(pool[i])
      pool.splice(i, 1)
    }
    this._picks = picks
    return picks
  }

  /** Keep picks consistent after a roster change, without a full re-draw. */
  refresh () {
    const others = new Set(this.others())
    if (others.size <= this.cap) {
      this._picks = others
      return
    }
    for (const id of [...this._picks]) if (!others.has(id)) this._picks.delete(id)
    const admin = this._admin()
    if (admin && admin !== this.self && others.has(admin)) this._picks.add(admin)
    const pool = [...others].filter(id => !this._picks.has(id))
    while (this._picks.size < this.cap && pool.length > 0) {
      const i = this.random(pool.length)
      this._picks.add(pool[i])
      pool.splice(i, 1)
    }
  }

  picked (identity) {
    return !this.capped || this._picks.has(identity)
  }

  picks () {
    return new Set(this._picks)
  }

  /**
   * Should a connection to `identity` stay open?
   * @param {string} identity
   * @param {boolean|null} theyPickedMe null while their `picks` frame hasn't arrived
   * @param {number} connected how many connections we hold now, this one included
   */
  shouldKeep (identity, theyPickedMe, connected) {
    if (!this.capped || this.isAdminSelf()) return true
    if (this._picks.has(identity)) return true
    if (theyPickedMe === null) return true // undecided until their picks frame arrives
    if (!theyPickedMe) return false
    return connected <= this.maxConnections
  }
}

module.exports = { NeighbourPolicy, NEIGHBOUR_CAP, REDRAW_MS, MAX_CONNECTIONS }
