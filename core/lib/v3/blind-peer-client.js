'use strict'

/**
 * The client side of the v3 blind peer (plan b2 points 2-10). The server is
 * M8; everything that talks to it is injected, so the browser (M5) can send
 * the HTTPS calls over mixFetch and the link over the relay:
 *
 *   transport = {
 *     publicKey,                    // the blind peer's Noise key (Buffer)
 *     post (path, body) → Promise<Object>
 *                                   // HTTPS on the blind-peer host: v3/blind/hold, v3/blind/ack.
 *                                   // Rejects on failure; err.status 4xx means refused.
 *     connect ({ keyPair }) → Promise<link>
 *                                   // a replication link to the blind peer under keyPair:
 *                                   // { stream, addCore (coreKey) → Promise, close () → Promise }
 *     stamp? ({ core, budget }) → Promise<any>
 *                                   // proof of work for a hold, scaled with the budget (plan g, M8)
 *   }
 *
 * - `stream` is a NoiseSecretStream whose remote key is `publicKey`; cores
 *   replicate over it with `core.replicate(stream)`.
 * - `addCore` is blind-peering's `add-core` request: the blind peer pulls the
 *   blocks over the link. It accepts one for a v3 core only after a valid
 *   hold (plan b2 point 9).
 *
 * Every link is opened with a key pair the caller passes, which is always a
 * fresh one for one conversation (delivery.js, catch-up.js): the blind peer
 * can't group conversations by the key that pulls or pushes them (re-audit N7).
 */

const b4a = require('b4a')
const { PATHS } = require('./hold')

class BlindPeerClient {
  constructor ({ publicKey, post, connect, stamp = null }) {
    if (!b4a.isBuffer(publicKey) || publicKey.byteLength !== 32) throw new Error('blind peer: public key required')
    if (typeof post !== 'function' || typeof connect !== 'function') throw new Error('blind peer: post and connect required')
    this.publicKey = publicKey
    this._post = post
    this._connect = connect
    this._stamp = stamp
  }

  async hold (body) {
    const request = { ...body }
    if (this._stamp) request.pow = await this._stamp({ core: body.core, budget: body.budget })
    return this._post(PATHS.HOLD, request)
  }

  async ack (body) {
    return this._post(PATHS.ACK, body)
  }

  connect (keyPair) {
    return this._connect({ keyPair })
  }

  /** The replication peer of `core` that is the blind peer, if connected. */
  peerOf (core) {
    for (const peer of core.peers || []) {
      if (peer.remotePublicKey && b4a.equals(peer.remotePublicKey, this.publicKey)) return peer
    }
    return null
  }

  /**
   * How many blocks of `core` the blind peer holds contiguously from 0, as its
   * replication peer reports it (hypercore's remoteContiguousLength). This is
   * what turns "Sending…" into "Sent" (plan b2 point 3).
   */
  heldLength (core) {
    const peer = this.peerOf(core)
    return peer ? peer.remoteContiguousLength : 0
  }

  /** True when an error from `post` means the server refused (don't retry). */
  static refused (err) {
    return !!err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500
  }
}

module.exports = { BlindPeerClient }
