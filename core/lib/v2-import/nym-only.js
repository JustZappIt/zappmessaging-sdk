'use strict'

/**
 * The import session goes over Nym only (plan c2 option b, d): it puts the
 * long-term identity on the network key, so a direct route would show
 * Zapp's relay that identity next to the person's IP address. If Nym is
 * unavailable the session waits; it never falls back to direct.
 *
 * Two guards, one per transport:
 *
 * - nymOnlyLinks(source): wraps a relay link source (relay-links.js
 *   contract; in zapp-web, W7's RelayConnection built with a route that is
 *   'nym' while the tunnel is up and 'wait' otherwise). Only a link whose
 *   socket says `route === 'nym'` (W7's RelaySocket) reaches the session; any
 *   other link, including one that says nothing, is never handed on, so no
 *   relay client is ever built on it and nothing (not even the handshake that
 *   names the key) is sent over it. The source is told to drop it and try
 *   again later.
 *
 * - nymOnlyCall(request): the session's HTTP calls (the v2 mailbox: list,
 *   ack, and the link-join deposit) travel as route class ROUTE_CLASS, which
 *   W7 must route over Nym only (direct: false, like `history-listing`). The
 *   answer must also say it came over Nym (`route: 'nym'`, W7's
 *   TransportResponse); an answer that says otherwise, or nothing, is
 *   refused with a MisrouteError, and the session stops its network: a
 *   misrouted call is a bug in the host, and no further call may follow it.
 */

const { jsonCall } = require('../browser/http')

const ROUTE_CLASS = 'v2-import'
const REFUSED_RETRY_MS = 30000

class MisrouteError extends Error {
  constructor (route) {
    super('import session: a call came back over ' + (route || 'an unnamed route') + ', not Nym')
    this.name = 'MisrouteError'
    this.code = 'MISROUTED'
  }
}

/**
 * @param {object} source a link source (use, start, stop, reconnect)
 * @param {object} [o]
 * @param {(open: boolean) => void} [o.onLink] a Nym link came (true) or went (false)
 * @param {() => void} [o.onRefused] a link that isn't over Nym was refused
 * @param {{ setTimeout: Function, clearTimeout: Function }} [o.timers]
 * @param {number} [o.retryMs] how long the source waits after a refusal
 */
function nymOnlyLinks (source, { onLink = () => {}, onRefused = () => {}, timers, retryMs = REFUSED_RETRY_MS } = {}) {
  if (!source || typeof source.use !== 'function') throw new TypeError('import session: a link source is required')
  const t = timers || { setTimeout, clearTimeout }
  const pending = new Set()
  let stopped = false
  return {
    nymOnly: true,
    use (hook) {
      return source.use((socket) => {
        if (!socket || socket.route !== 'nym') {
          onRefused()
          // After the source's own hook loop: dropping the link from inside
          // it would hand later hooks a dead link.
          const timer = t.setTimeout(() => {
            pending.delete(timer)
            if (!stopped) source.reconnect(retryMs)
          }, 0)
          pending.add(timer)
          return undefined
        }
        onLink(true)
        const cleanup = hook(socket)
        return () => {
          onLink(false)
          if (typeof cleanup === 'function') cleanup()
        }
      })
    },
    start () {
      stopped = false
      source.start()
    },
    stop () {
      stopped = true
      for (const timer of pending) t.clearTimeout(timer)
      pending.clear()
      source.stop()
    },
    reconnect (delayMs) {
      source.reconnect(delayMs)
    }
  }
}

/**
 * `(path, body) → Promise<Object>` for the session's mailbox calls.
 * @param {Function} request W7's transport.request
 * @param {object} [o]
 * @param {AbortSignal} [o.signal] ends calls still waiting for Nym
 * @param {(err: MisrouteError) => void} [o.onMisroute]
 */
function nymOnlyCall (request, { signal, onMisroute = () => {} } = {}) {
  if (typeof request !== 'function') throw new TypeError('import session: request() is required')
  let misrouted = null
  const checked = async (req, opts) => {
    if (misrouted) throw misrouted
    const res = await request(req, opts)
    if (!res || res.route !== 'nym') {
      misrouted = new MisrouteError(res && res.route)
      onMisroute(misrouted)
      throw misrouted
    }
    return res
  }
  const call = jsonCall(checked, { signal })
  return (path, body) => call(ROUTE_CLASS, path, body)
}

module.exports = { nymOnlyLinks, nymOnlyCall, MisrouteError, ROUTE_CLASS, REFUSED_RETRY_MS }
