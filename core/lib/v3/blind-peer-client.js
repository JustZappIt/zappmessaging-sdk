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
 *                                   // Rejects on failure; err.status 4xx (not 429) means refused.
 *     connect ({ keyPair }) → Promise<link>
 *                                   // a replication link to the blind peer under keyPair:
 *                                   // { stream, addCore (coreKey) → Promise, close () → Promise }
 *     stamp? ({ core, budget, ts }) → Promise<any>
 *                                   // proof of work for a hold, scaled with the budget and bound
 *                                   // to the period of the hold's ts (plan g, M8, SR H5: pow.js stampHold)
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
    this._uploads = new WeakMap() // core -> Set of block indexes uploaded to the blind peer
  }

  async hold (body) {
    const request = { ...body }
    if (this._stamp) request.pow = await this._stamp({ core: body.core, budget: body.budget, ts: body.ts })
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

  /** Count the blocks of `core` we upload to the blind peer (see heldLength). */
  watch (core) {
    if (this._uploads.has(core)) return
    const sent = new Set()
    this._uploads.set(core, sent)
    core.on('upload', (index, byteLength, peer) => {
      if (peer && peer.remotePublicKey && b4a.equals(peer.remotePublicKey, this.publicKey)) sent.add(index)
    })
  }

  /**
   * Up to which block the blind peer has `core` without a gap from `from`.
   * This is what turns "Sending…" into "Sent" (plan b2 point 3). Its
   * replication peer's remoteContiguousLength counts from block 0, but the
   * blind peer stores a core only from the hold's `start`, and hypercore
   * doesn't announce such sparse blocks back to the uploader. So past that,
   * the blocks we uploaded to it count (`watch`).
   */
  heldLength (core, from = 0) {
    const peer = this.peerOf(core)
    const sent = this._uploads.get(core)
    let end = Math.max(from, peer ? peer.remoteContiguousLength : 0)
    while (sent && sent.has(end)) end++
    return end
  }

  /**
   * True when an error from `post` means the server refused (don't retry).
   * 429 is a rate limit, not a refusal: retried like a network error.
   */
  static refused (err) {
    return !!err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500 && err.status !== 429
  }
}

module.exports = { BlindPeerClient }
