'use strict'

/**
 * Following a server's proof-of-work difficulty (SR H5 point 2), so the
 * operator can raise the bits a hold or a mailbox deposit needs with server
 * config alone. A stamp refused for too few bits comes back 403 with the
 * bits the server needs (`powBits`, server/blind-api/holds.js and
 * server/mailbox/v3.js). The client then stamps once more at those bits and
 * sends again; a second refusal is an ordinary one. The raise is kept for the
 * session, so later stamps for that server start there.
 *
 * Only up to MAX_RAISE above the client's own bits: each bit doubles the
 * work, and a broken or hostile server must not make a browser grind for
 * minutes. +4 is 16 times the work: a 1 MiB hold (1.1-2.5 s in browsers at
 * 18 bits, W8) takes 18-40 s, and a full group invite (three deposit units
 * at 19 bits) under a minute. Never below the client's own bits: a server
 * asking for fewer gets stamps at the client's, which it accepts.
 *
 * One PowBits per server: BlindPeerClient keeps one for its blind peer, the
 * messenger one for its mailbox.
 */

const { MAX_BITS } = require('./pow')

const MAX_RAISE = 4

class PowBits {
  /** @param {number} base the bits the stamp seam uses by itself (pow.js DEFAULT_BITS, DEPOSIT_BITS) */
  constructor (base) {
    if (!Number.isInteger(base) || base < 0 || base > MAX_BITS) throw new Error('pow: bad bits')
    this.base = base
    this.max = Math.min(MAX_BITS, base + MAX_RAISE)
    this.bits = base
  }

  /**
   * The bits to stamp again at after `err`, or 0 for none: a 403 naming
   * more bits than were asked for, at most `max`. Kept for later stamps.
   * @param {any} err the refusal (err.status, err.body.powBits)
   * @param {number} asked the bits the refused stamp was asked for
   */
  raise (err, asked) {
    const want = err && err.status === 403 && err.body ? err.body.powBits : undefined
    if (!Number.isInteger(want) || want <= asked || want > this.max) return 0
    if (want > this.bits) this.bits = want
    return want
  }

  /**
   * Stamp and send: `attempt(opts)` stamps with `opts` (the stamp seam's
   * `{ bits }`, or undefined for its own) and sends. Once more at the
   * server's bits after a refusal for too few, never more than that.
   * @param {(opts?: { bits: number }) => Promise<any>} attempt
   */
  async send (attempt) {
    const asked = this.bits
    try {
      return await attempt(asked > this.base ? { bits: asked } : undefined)
    } catch (err) {
      const bits = this.raise(err, asked)
      if (!bits) throw err
      return attempt({ bits })
    }
  }
}

module.exports = { PowBits, MAX_RAISE }
