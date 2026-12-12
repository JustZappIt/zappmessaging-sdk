'use strict'

/**
 * The HTTP seam: the core's JSON calls (`post(route, body)` for the mailbox
 * and the blind peer) over an injected `request`, which in zapp-web is W7's
 * route-classed transport.request (src/chat/transport/requests.ts):
 *
 *   request({ cls, path, method, headers, body }, { signal }) → Promise<{ status, headers, body }>
 *
 * Every call names its route class, and W7 alone decides how each class may
 * travel (over Nym; direct after the session Yes where allowed; or it waits).
 * The class of each core route is fixed here, so the core can't send a call
 * under a laxer class:
 *
 *   v3/blind/hold → hold             v3/put  → mailbox-deposit
 *   v3/blind/ack  → ack              v3/list → mailbox-read
 *                                    v3/ack  → mailbox-read (signed by the identity, like a read)
 *
 * A group link's reads (v3/links.js) go to the same v3/list and v3/ack, but
 * signed by the link's rendezvous key, under their own class:
 * mailbox-link-read (LINK_ROUTE_CLASSES, `corePost(request, { classes })`).
 * W7 can then send them apart from the owner's own reads, so the mailbox
 * operator can't tie a link to its owner: never queued to go out with them
 * when Nym comes back, and not over the connection the owner's reads use.
 *
 * Push (P1) and the history listing (M9) use `jsonCall(request)` with their
 * own classes: push-register, push-ping, history-listing. M10b's v2 import
 * session sends its v2 mailbox calls (/list, /ack, /put on the mailbox host)
 * as v2-import, which W7 sends over Nym only, never directly.
 *
 * A non-2xx answer rejects with err.status set, which is how the core tells
 * a refusal (4xx: don't retry) from a failure (BlindPeerClient.refused), and
 * err.body its JSON (a PoW refusal's `powBits`).
 * W7 retries transport failures itself; every call here is safe to repeat.
 * `signal` (an AbortSignal) ends calls still queued: W7 holds a call that
 * waits for the private route indefinitely, and the messenger's close must
 * not wait on it.
 */

const b4a = require('b4a')

const ROUTE_CLASSES = Object.freeze({
  'v3/blind/hold': 'hold',
  'v3/blind/ack': 'ack',
  'v3/put': 'mailbox-deposit',
  'v3/list': 'mailbox-read',
  'v3/ack': 'mailbox-read'
})

const LINK_ROUTE_CLASSES = Object.freeze({
  'v3/list': 'mailbox-link-read',
  'v3/ack': 'mailbox-link-read'
})

const CLASSES = Object.freeze(['hold', 'ack', 'mailbox-deposit', 'mailbox-read', 'mailbox-link-read', 'push-register', 'push-ping', 'history-listing', 'v2-import'])

class HttpError extends Error {
  constructor (status, message, body = null) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.body = body // the answer's JSON, if any: a PoW refusal's `powBits` (v3/pow-bits.js)
  }
}

function parseBody (body) {
  if (body === null || body === undefined) return {}
  const text = typeof body === 'string' ? body : b4a.toString(b4a.from(body.buffer, body.byteOffset, body.byteLength))
  if (text.trim() === '') return {}
  return JSON.parse(text)
}

/**
 * `(cls, path, body) → Promise<Object>`: one JSON POST of `body` to `path`
 * on the host that serves `cls`.
 * @param {Function} request
 * @param {{ signal?: AbortSignal }} [opts]
 */
function jsonCall (request, { signal } = {}) {
  if (typeof request !== 'function') throw new TypeError('http seam: request() is required')
  return async function call (cls, path, body) {
    if (!CLASSES.includes(cls)) throw new Error('http seam: unknown route class ' + cls)
    const res = await request({
      cls,
      path,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }, signal ? { signal } : undefined)
    if (!res || !Number.isInteger(res.status)) throw new Error('http seam: no response')
    if (res.status < 200 || res.status >= 300) {
      let message = 'HTTP ' + res.status
      let parsed = null
      try {
        parsed = parseBody(res.body)
        if (parsed && typeof parsed.error === 'string') message += ': ' + parsed.error.slice(0, 200)
      } catch (_) {}
      throw new HttpError(res.status, message, parsed && typeof parsed === 'object' ? parsed : null)
    }
    try {
      return parseBody(res.body)
    } catch (_) {
      throw new Error('http seam: the answer is not JSON')
    }
  }
}

/**
 * `post(route, body)` for the core's mailbox and blind-peer clients. Each
 * route goes to `/<route>` under its fixed class: ROUTE_CLASSES, or
 * LINK_ROUTE_CLASSES for a group link's reads.
 */
function corePost (request, { signal, classes = ROUTE_CLASSES } = {}) {
  const call = jsonCall(request, { signal })
  return function post (route, body) {
    const cls = classes[route]
    if (!cls) return Promise.reject(new Error('http seam: no route class for ' + route))
    return call(cls, '/' + route, body)
  }
}

module.exports = { corePost, jsonCall, HttpError, ROUTE_CLASSES, LINK_ROUTE_CLASSES, CLASSES }
