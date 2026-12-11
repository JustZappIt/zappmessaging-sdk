'use strict'

/**
 * When the owner reads its group links' mailboxes (links.js).
 *
 * A link's read is signed with that link's rendezvous key. Made in the same
 * burst as the owner's own signed read (as when drainMailbox() read the links
 * too), it would let the mailbox operator tie the link to its owner by
 * timing. So the links are read on their own schedule, and drainMailbox()
 * never reads one:
 *
 *  - Each link has its own timer and is read alone, at a random moment
 *    READ_MIN_MS to READ_MAX_MS after it was created, after the schedule
 *    started, or after its last read. The delay is drawn afresh every time.
 *  - The timers are independent of the owner's own drains. A link read
 *    doesn't follow them, wait for them or keep clear of them: reads that
 *    always kept clear of one identity's reads would point at it as surely as
 *    reads that always followed them. A chance overlap is as likely with
 *    anyone's read, so it says nothing.
 *  - The reads go through their own seam (links.js `linkPost`; in the
 *    browser the route class 'mailbox-link-read', http.js), so the transport
 *    can send them apart from the owner's own reads.
 *
 *  - A read that comes due more than LATE_MS late is not made then: the
 *    runtime was suspended (a frozen tab, an app in the background), and on
 *    resume every overdue timer fires at once, as the app drains its own
 *    mailbox. Its delay is drawn afresh from that moment instead.
 *
 * The messenger starts it in ready() and stops it in close(); lock, sign-out
 * and purge all close the messenger. A link that is revoked, deleted with its
 * group, pruned or closed after expiry is not read again. A read that fails
 * is tried again at the link's next random moment.
 *
 * `timers`, `now` and `random` (n => an integer in [0, n)) are injected, so
 * the timing is testable.
 */

const sodium = require('sodium-universal')

const READ_MIN_MS = 60 * 1000
const READ_MAX_MS = 3 * 60 * 1000
const LATE_MS = 30 * 1000

const uniform = (n) => sodium.randombytes_uniform(n)

class LinkSchedule {
  /**
   * @param {Object} o
   * @param {(id: string) => Promise<boolean>} o.read read one link; true to read it again later
   * @param {() => Promise<string[]>} o.ids the links to read at start
   * @param {{ setTimeout: Function, clearTimeout: Function }} o.timers
   * @param {(n: number) => number} [o.random]
   * @param {() => number} [o.now]
   * @param {number} [o.minMs]
   * @param {number} [o.maxMs]
   * @param {(err: Error) => void} [o.onError]
   */
  constructor ({ read, ids, timers, random, now = Date.now, minMs = READ_MIN_MS, maxMs = READ_MAX_MS, onError = () => {} }) {
    if (!Number.isSafeInteger(minMs) || !Number.isSafeInteger(maxMs) || minMs < 0 || maxMs < minMs) {
      throw new Error('v3: link read delays must be 0 <= min <= max')
    }
    this.read = read
    this.ids = ids
    this.timers = timers
    this.random = random || uniform
    this.now = now
    this.minMs = minMs
    this.maxMs = maxMs
    this.onError = onError
    this.running = false
    this.stopped = false
    this._timers = new Map() // link id -> { handle, at } (when it is due)
    this._reads = new Set() // reads in flight
  }

  /** A fresh delay in [minMs, maxMs]. */
  delay () {
    return this.minMs + this.random(this.maxMs - this.minMs + 1)
  }

  /** Plan a first read of every link. Once stopped, it never starts again. */
  async start () {
    if (this.running || this.stopped) return
    this.running = true
    const ids = await this.ids()
    for (const id of ids) this.add(id)
  }

  /** Plan the next read of one link, unless one is planned. */
  add (id) {
    if (!this.running || this._timers.has(id)) return
    const ms = this.delay()
    const plan = { handle: null, at: this.now() + ms }
    plan.handle = this.timers.setTimeout(() => this._fire(id, plan), ms)
    this._timers.set(id, plan)
  }

  /** Read the link no more (revoked, deleted, pruned). */
  remove (id) {
    const plan = this._timers.get(id)
    if (plan === undefined) return
    this._timers.delete(id)
    this.timers.clearTimeout(plan.handle)
  }

  /** Links with a read planned. */
  planned () {
    return [...this._timers.keys()]
  }

  _fire (id, plan) {
    if (this._timers.get(id) !== plan) return // cleared meanwhile
    this._timers.delete(id)
    if (!this.running) return
    if (this.now() - plan.at > LATE_MS) return this.add(id) // resumed from a suspension: drawn afresh
    const read = (async () => {
      let again = true
      try {
        again = await this.read(id)
      } catch (err) {
        try { this.onError(err) } catch (_) {} // a throwing 'warning' listener must not end the link's reads
      }
      if (again) this.add(id)
    })()
    this._reads.add(read)
    read.finally(() => this._reads.delete(read))
  }

  /** Resolves once the reads in flight now have ended. */
  idle () {
    return Promise.allSettled([...this._reads]).then(() => {})
  }

  /** Stop for good: nothing planned is read, and reads in flight end first. */
  async stop () {
    this.running = false
    this.stopped = true
    for (const plan of this._timers.values()) this.timers.clearTimeout(plan.handle)
    this._timers.clear()
    await this.idle()
  }
}

module.exports = { LinkSchedule, READ_MIN_MS, READ_MAX_MS, LATE_MS }
