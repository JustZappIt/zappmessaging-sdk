'use strict'

/**
 * The blind-peer transport for browsers (the `blindPeer` option of the v3
 * Messenger, blind-peer-client.js):
 *
 * - `post` goes over the HTTP seam (http.js): hold and ack, each under its
 *   route class.
 * - `connect({ keyPair })` opens a replication link to the blind peer through
 *   the relay. Each link has its own relay connection (a fresh link source)
 *   as well as the fresh key pair the core passes, so neither the relay nor
 *   the blind peer can group conversations by connection (re-audit N7).
 *   A link doesn't come back by itself: delivery and catch-up open a new one
 *   when they need it, so a lost link just ends.
 * - `addCore(coreKey)` is the blind peer's `add-core` RPC (protomux-rpc,
 *   blind-peer-wire.js). It resolves with the blind peer's CoreRecord, or
 *   rejects when the blind peer refuses: no hold yet, the core was purged,
 *   or the host is over its cap (`err.refused`: 'no-hold', 'host-cap'). The
 *   batch `@blind-peer/cores` message would be dropped silently instead, so
 *   it isn't used (M8). The blind peer then pulls the core over the same
 *   stream, which the core already replicates on. Hold before add-core: the
 *   delivery code does, and re-holds when an add-core is refused.
 */

const b4a = require('b4a')
const c = require('compact-encoding')
const ProtomuxRPC = require('protomux-rpc')
const { AddCoreEncoding } = require('./blind-peer-wire')
const RelayDHT = require('@zapp/dht-relay')
const RelayStream = require('@zapp/dht-relay/ws')

const OPEN_TIMEOUT_MS = 25000

function noop () {}

/**
 * @param {Object} o
 * @param {Buffer} o.publicKey the blind peer's Noise key
 * @param {() => Object} o.links a new link source per link (relay-links.js contract)
 * @param {(route: string, body: Object) => Promise<Object>} o.post from http.js corePost
 * @param {Function} [o.stamp] proof of work for a hold (M8)
 * @param {number} [o.powBits] the bits `stamp` uses by itself (BlindPeerClient)
 * @param {Object} [o.timers]
 * @param {number} [o.openTimeoutMs]
 */
function relayBlindPeer ({ publicKey, links, post, stamp = null, powBits, timers, openTimeoutMs = OPEN_TIMEOUT_MS }) {
  if (!b4a.isBuffer(publicKey) || publicKey.byteLength !== 32) throw new Error('blind peer: public key required')
  if (typeof links !== 'function' || typeof post !== 'function') throw new TypeError('blind peer: links() and post() are required')
  const t = timers || { setTimeout, clearTimeout }

  function connect ({ keyPair }) {
    const source = links()
    return new Promise((resolve, reject) => {
      let settled = false
      let current = null // { dht, stream, rpc }
      let closing = null
      let remove = noop

      const close = () => {
        if (closing) return closing
        closing = (async () => {
          remove()
          source.stop()
          if (current) {
            current.stream.destroy()
            await current.dht.destroy({ force: true }).catch(noop)
          }
        })()
        return closing
      }

      const fail = (err) => {
        if (settled) return
        settled = true
        t.clearTimeout(timer)
        close()
        reject(err)
      }

      const timer = t.setTimeout(() => fail(new Error('blind peer: no link within ' + openTimeoutMs + ' ms')), openTimeoutMs)

      remove = source.use((socket) => {
        if (settled || current) return undefined // one link only; a lost one is not resumed
        const dht = new RelayDHT(new RelayStream(true, socket), { keyPair, custodial: false })
        const stream = dht.connect(publicKey, { keyPair })
        stream.on('error', noop)
        const rpc = new ProtomuxRPC(stream, { id: publicKey, valueEncoding: c.none })
        current = { dht, stream, rpc }
        stream.opened.then((ok) => {
          if (!ok || stream.destroying || stream.destroyed) return fail(new Error('blind peer: connection failed'))
          if (settled) return
          settled = true
          t.clearTimeout(timer)
          resolve({
            stream,
            addCore: (coreKey) => addCore(rpc, stream, coreKey),
            close
          })
        }, fail)
        stream.once('close', () => {
          if (!settled) fail(new Error('blind peer: connection closed'))
          else close()
        })
        return () => {
          // The relay link went: so does this blind-peer link.
          if (!settled) fail(new Error('blind peer: relay link lost'))
          else close()
        }
      })
      source.start()
    })
  }

  return { publicKey, post, connect, stamp, powBits }
}

/** One add-core request; a refusal rejects with `err.refused` set. */
async function addCore (rpc, stream, coreKey) {
  if (stream.destroying || stream.destroyed) throw new Error('blind peer: link closed')
  try {
    return await rpc.request('add-core', { key: coreKey, referrer: null, priority: 0, announce: false }, AddCoreEncoding)
  } catch (err) {
    const reason = refusal(err)
    if (!reason) throw err
    const refused = new Error('blind peer: add-core refused: ' + reason)
    refused.refused = reason
    refused.cause = err
    throw refused
  }
}

/** The blind peer's reason, from an RPC REQUEST_ERROR ('add-core refused: <reason>'). */
function refusal (err) {
  const text = [err && err.cause && err.cause.message, err && err.message].filter(Boolean).join(' ')
  const m = /add-core refused: ([a-z-]+)/.exec(text)
  return m ? m[1] : null
}

module.exports = { relayBlindPeer, addCore, refusal }
