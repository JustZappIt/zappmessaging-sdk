'use strict'

/**
 * A wakeup-free trigger for the ntfy doorbell. READY BUT DISABLED.
 *
 * The live host rings the foss doorbell (one contentless Web Push per
 * endpoint registered for an identity) when a core sent to that identity
 * advances. That code is in no repository. If the O1 live snapshot shows it
 * finds the identity through wakeup sessions, switching wakeup off
 * (inert-wakeup.js) would silence it; this module is the replacement trigger.
 * It listens to the blind peer's own 'core-activity' event, the same event
 * media-retention.js uses, which fires whenever a mirrored core uploads or
 * downloads a block (blind-peer 3.12.2 index.js:73-80), and reads the
 * referrer from the core's record. Wakeup is never consulted.
 *
 * Rules:
 * - Only cores with a referrer ring. Group cores carry none, as before.
 * - A core rings only when its length passes the length it last rang at, so a
 *   recipient downloading from the relay (an 'upload' on this side) does not
 *   ring its own doorbell. The first activity a process sees for a core rings,
 *   because after a restart a missed wake costs more than a spurious one.
 * - Per identity, the first ring goes out at once and later activity inside
 *   debounceMs collapses into one trailing ring.
 *
 * It sends nothing itself. `ring(referrerHex)` is the live doorbell's existing
 * send function (look up the identity's endpoints, encrypt, push to ntfy),
 * wired in by hand once the snapshot shows its shape. Nothing attaches this
 * module today; attaching it without `enabled: true` returns a no-op.
 */

const b4a = require('b4a')

const DEFAULTS = {
  debounceMs: 5000,
  maxTrackedCores: 100000
}

/**
 * @param {import('blind-peer')} blindPeer
 * @param {object} opts
 * @param {boolean} [opts.enabled=false] must be exactly true to attach
 * @param {(referrerHex: string) => (void|Promise<void>)} [opts.ring]
 * @param {number} [opts.debounceMs]
 * @param {(message: string) => void} [opts.log]
 * @returns {{ enabled: boolean, close: () => Promise<void> }}
 */
function attachDoorbellTrigger (blindPeer, opts = {}) {
  if (opts.enabled !== true) return { enabled: false, close: async () => {} }
  if (!blindPeer || typeof blindPeer.on !== 'function') throw new Error('doorbell trigger needs a blind peer')
  if (typeof opts.ring !== 'function') throw new Error('doorbell trigger needs a ring(referrerHex) function')

  const ring = opts.ring
  const debounceMs = Number.isSafeInteger(opts.debounceMs) && opts.debounceMs >= 0 ? opts.debounceMs : DEFAULTS.debounceMs
  const log = opts.log || (() => {})
  const rungAt = new Map() // core key hex -> length when it last rang
  const windows = new Map() // referrer hex -> { timer, pending }
  let closed = false

  function send (referrer) {
    Promise.resolve()
      .then(() => ring(referrer))
      .catch(() => log('doorbell ring failed'))
  }

  function onWindowEnd (referrer) {
    const window = windows.get(referrer)
    if (!window) return
    if (closed || !window.pending) {
      windows.delete(referrer)
      return
    }
    window.pending = false
    send(referrer)
    window.timer = setTimeout(onWindowEnd, debounceMs, referrer)
  }

  function trigger (referrer) {
    const window = windows.get(referrer)
    if (window) {
      window.pending = true
      return
    }
    send(referrer)
    windows.set(referrer, { pending: false, timer: setTimeout(onWindowEnd, debounceMs, referrer) })
  }

  function onActivity (core, record) {
    if (closed || !core || !record || !record.referrer) return
    const id = b4a.toString(core.key, 'hex')
    const length = core.length
    const last = rungAt.get(id)
    if (last !== undefined && length <= last) return
    rungAt.delete(id) // re-insert at the end, so the oldest entry is first
    rungAt.set(id, length)
    if (rungAt.size > DEFAULTS.maxTrackedCores) rungAt.delete(rungAt.keys().next().value)
    trigger(b4a.toString(record.referrer, 'hex'))
  }

  blindPeer.on('core-activity', onActivity)

  return {
    enabled: true,
    async close () {
      if (closed) return
      closed = true
      blindPeer.off('core-activity', onActivity)
      for (const window of windows.values()) clearTimeout(window.timer)
      windows.clear()
    }
  }
}

module.exports = { attachDoorbellTrigger, DEFAULTS }
