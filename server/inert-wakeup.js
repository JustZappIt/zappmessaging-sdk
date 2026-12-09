'use strict'

/**
 * Switches blind-peer's wakeup protocol off, for everyone.
 *
 * blind-peer stores a `referrer` per core, and Zapp's phones set it to the
 * recipient's identity key. With the stock wakeup protocol, anyone who opens a
 * wakeup topic on discoveryKey(referrer) receives the latest 32 cores sent to
 * that identity and every later append (blind-peer 3.12.2 index.js:122-145,
 * 182-199, 427-443). The topic capability is built from the referrer's PUBLIC
 * key, so any stranger can compute it.
 *
 * Gating `_onwakeup` after construction does not close this: the constructor
 * hands protomux-wakeup a bound copy of the original method (index.js:254),
 * and once a topic exists protomux-wakeup opens it on every connection without
 * calling back at all. The only complete fix is to pass a wakeup object of our
 * own through the constructor option (index.js:218). blind-peer then sets
 * `ownsWakeup = false` and never attaches the wakeup protocol to a connection
 * (index.js:570), so there is no remote path left to open. The calls blind-peer
 * still makes internally (index.js:128, 418-422, 1018) land here and do nothing.
 *
 * The shipped phones never speak wakeup (blind-peering 2.4.1 is constructed
 * without one in core/lib/blind-mirror.js), so they lose nothing. The owner
 * loses the "latest 32" view too; that is intended.
 *
 * Pass it at construction, then check it took:
 *
 *   const blindPeer = new BlindPeer(storage, { ...opts, wakeup: inertWakeup() })
 *   assertWakeupOff(blindPeer)
 */

const INERT = Symbol.for('zapp.blind-peer.inert-wakeup')

function noop () {}

// One frozen session serves every caller. `hasStream` answers true so
// blind-peer's _onwakeup returns before it touches getPeer or the handlers
// (index.js:436-437); `peers` is empty so announceToReferrer and the handler's
// gc find nobody.
const SESSION = Object.freeze({
  peers: Object.freeze([]),
  handlers: Object.freeze({}),
  isActive: false,
  destroyed: false,
  hasStream: () => true,
  addStream: noop,
  getPeer: () => null,
  announce: noop,
  announceByStream: noop,
  lookup: noop,
  lookupByStream: noop,
  broadcastLookup: noop,
  active: noop,
  inactive: noop,
  destroy: noop
})

/**
 * @returns {object} a stand-in for protomux-wakeup that never opens a topic,
 *   never holds a stream and never sends anything
 */
function inertWakeup () {
  return Object.freeze({
    [INERT]: true,
    getSessions: () => [],
    session (capability, handlers) {
      // blind-peer's WakeupHandler arms a 15 s "sanity" timer that only a
      // remote peer would clear. No remote peer ever arrives, so clear it here
      // rather than leave one timer per registration running.
      if (handlers && typeof handlers.remoteAttached === 'function') handlers.remoteAttached()
      return SESSION
    },
    hasStream: () => false,
    addStream: noop,
    registerMetrics: noop,
    destroy: noop
  })
}

/**
 * @param {object} wakeup
 * @returns {boolean} whether this is the inert stand-in
 */
function isInertWakeup (wakeup) {
  return !!wakeup && wakeup[INERT] === true
}

/**
 * Throws unless the blind peer was constructed with the inert wakeup, so a
 * launcher that lost the option fails at start instead of leaking quietly.
 * @param {import('blind-peer')} blindPeer
 */
function assertWakeupOff (blindPeer) {
  if (!blindPeer || blindPeer.ownsWakeup !== false || !isInertWakeup(blindPeer.wakeup)) {
    throw new Error('blind-peer wakeup must be disabled: construct it with { wakeup: inertWakeup() }')
  }
}

module.exports = { inertWakeup, isInertWakeup, assertWakeupOff }
