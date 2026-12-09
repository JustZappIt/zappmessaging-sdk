'use strict'

/**
 * Message encodings of the `zapp-chat/v3` Protomux channel.
 *
 * The channel handshake is the sealed hello (hello.js). After it, messages
 * are sent by index, in this order:
 *
 *   0 claims        [claim]                 presence/have gossip (claims.js)
 *   1 cores         {current, previous[]}   the sender's own core bindings (records.js)
 *   2 picks         bool                    "you are one of my neighbours"
 *   3 historyKeys   [fixed32]               `__history_keys`: v2 core keys (H4 swap)
 *   4 pushCap       {token, expiresAt}      a push capability the sender issues
 *   5 pushRevoke    {token}                 withdraw one
 *   6 app           {type, payload}         ephemeral frames for later PRs
 *
 * All encodings are compact-encoding; every list and buffer has a bound that
 * the decoder enforces, so a peer can't make us allocate without limit.
 * Bytes after a message's known fields are ignored, which leaves room to
 * append fields later. A message that fails to decode ends the connection
 * (Protomux destroys the stream).
 */

const c = require('compact-encoding')
const b4a = require('b4a')

const PROTOCOL = 'zapp-chat/v3'
const MAX_CLAIMS = 128
const MAX_CLAIM_LENGTHS = 128
const MAX_PREVIOUS = 4
const MAX_HISTORY_KEYS = 200
const MAX_TOKEN_BYTES = 64
const MAX_APP_TYPE_BYTES = 32
const MAX_APP_PAYLOAD_BYTES = 64 * 1024

function boundedArray (enc, max) {
  return {
    preencode (state, arr) {
      if (arr.length > max) throw new Error('wire: list too long')
      c.uint.preencode(state, arr.length)
      for (const item of arr) enc.preencode(state, item)
    },
    encode (state, arr) {
      c.uint.encode(state, arr.length)
      for (const item of arr) enc.encode(state, item)
    },
    decode (state) {
      const n = c.uint.decode(state)
      if (n > max) throw new Error('wire: list too long')
      const out = new Array(n)
      for (let i = 0; i < n; i++) out[i] = enc.decode(state)
      return out
    }
  }
}

function boundedBuffer (max) {
  return {
    preencode (state, buf) {
      if (!b4a.isBuffer(buf) || buf.byteLength > max) throw new Error('wire: buffer too large')
      c.buffer.preencode(state, buf)
    },
    encode (state, buf) {
      c.buffer.encode(state, buf)
    },
    decode (state) {
      const buf = c.buffer.decode(state)
      if (!buf) return b4a.alloc(0)
      if (buf.byteLength > max) throw new Error('wire: buffer too large')
      return buf
    }
  }
}

function boundedString (max) {
  return {
    preencode (state, s) {
      if (typeof s !== 'string' || b4a.byteLength(s) > max) throw new Error('wire: string too long')
      c.string.preencode(state, s)
    },
    encode (state, s) {
      c.string.encode(state, s)
    },
    decode (state) {
      const s = c.string.decode(state)
      if (b4a.byteLength(s) > max) throw new Error('wire: string too long')
      return s
    }
  }
}

const lengths = boundedArray(c.uint32, MAX_CLAIM_LENGTHS)
const neighbours = boundedBuffer(Math.ceil(MAX_CLAIM_LENGTHS / 8))

const claim = {
  preencode (state, m) {
    c.fixed32.preencode(state, m.identity)
    c.uint.preencode(state, m.ts)
    c.fixed32.preencode(state, m.rosterHash)
    lengths.preencode(state, m.lengths)
    neighbours.preencode(state, m.neighbours)
    c.fixed64.preencode(state, m.sig)
    c.uint.preencode(state, m.hops)
  },
  encode (state, m) {
    c.fixed32.encode(state, m.identity)
    c.uint.encode(state, m.ts)
    c.fixed32.encode(state, m.rosterHash)
    lengths.encode(state, m.lengths)
    neighbours.encode(state, m.neighbours)
    c.fixed64.encode(state, m.sig)
    c.uint.encode(state, m.hops)
  },
  decode (state) {
    return {
      identity: c.fixed32.decode(state),
      ts: c.uint.decode(state),
      rosterHash: c.fixed32.decode(state),
      lengths: lengths.decode(state),
      neighbours: neighbours.decode(state),
      sig: c.fixed64.decode(state),
      hops: c.uint.decode(state)
    }
  }
}

// A core binding on the wire: raw bytes, hex in memory (records.js).
const binding = {
  preencode (state, b) {
    c.fixed32.preencode(state, b4a.from(b.key, 'hex'))
    c.fixed64.preencode(state, b4a.from(b.sig, 'hex'))
    c.fixed32.preencode(state, b4a.from(b.signer, 'hex'))
    c.fixed64.preencode(state, b4a.from(b.proof, 'hex'))
  },
  encode (state, b) {
    c.fixed32.encode(state, b4a.from(b.key, 'hex'))
    c.fixed64.encode(state, b4a.from(b.sig, 'hex'))
    c.fixed32.encode(state, b4a.from(b.signer, 'hex'))
    c.fixed64.encode(state, b4a.from(b.proof, 'hex'))
  },
  decode (state) {
    return {
      key: b4a.toString(c.fixed32.decode(state), 'hex'),
      sig: b4a.toString(c.fixed64.decode(state), 'hex'),
      signer: b4a.toString(c.fixed32.decode(state), 'hex'),
      proof: b4a.toString(c.fixed64.decode(state), 'hex')
    }
  }
}

const previousBindings = boundedArray(binding, MAX_PREVIOUS)

const cores = {
  preencode (state, m) {
    binding.preencode(state, m.current)
    previousBindings.preencode(state, m.previous || [])
  },
  encode (state, m) {
    binding.encode(state, m.current)
    previousBindings.encode(state, m.previous || [])
  },
  decode (state) {
    return { current: binding.decode(state), previous: previousBindings.decode(state) }
  }
}

const token = boundedBuffer(MAX_TOKEN_BYTES)

const pushCap = {
  preencode (state, m) {
    token.preencode(state, m.token)
    c.uint.preencode(state, m.expiresAt)
  },
  encode (state, m) {
    token.encode(state, m.token)
    c.uint.encode(state, m.expiresAt)
  },
  decode (state) {
    return { token: token.decode(state), expiresAt: c.uint.decode(state) }
  }
}

const pushRevoke = {
  preencode (state, m) { token.preencode(state, m.token) },
  encode (state, m) { token.encode(state, m.token) },
  decode (state) { return { token: token.decode(state) } }
}

const appType = boundedString(MAX_APP_TYPE_BYTES)
const appPayload = boundedBuffer(MAX_APP_PAYLOAD_BYTES)

const app = {
  preencode (state, m) {
    appType.preencode(state, m.type)
    appPayload.preencode(state, m.payload)
  },
  encode (state, m) {
    appType.encode(state, m.type)
    appPayload.encode(state, m.payload)
  },
  decode (state) {
    return { type: appType.decode(state), payload: appPayload.decode(state) }
  }
}

/** Message encodings in channel order. The index is the wire id. */
const MESSAGES = Object.freeze([
  { name: 'claims', encoding: boundedArray(claim, MAX_CLAIMS) },
  { name: 'cores', encoding: cores },
  { name: 'picks', encoding: c.bool },
  { name: 'historyKeys', encoding: boundedArray(c.fixed32, MAX_HISTORY_KEYS) },
  { name: 'pushCap', encoding: pushCap },
  { name: 'pushRevoke', encoding: pushRevoke },
  { name: 'app', encoding: app }
])

function encodingOf (name) {
  const entry = MESSAGES.find(m => m.name === name)
  if (!entry) throw new Error('wire: unknown message ' + name)
  return entry.encoding
}

module.exports = {
  PROTOCOL,
  MESSAGES,
  MAX_CLAIMS,
  MAX_HISTORY_KEYS,
  MAX_TOKEN_BYTES,
  MAX_APP_PAYLOAD_BYTES,
  encodingOf,
  encode: (name, value) => c.encode(encodingOf(name), value),
  decode: (name, buf) => c.decode(encodingOf(name), buf)
}
