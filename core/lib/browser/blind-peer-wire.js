'use strict'

/**
 * The blind peer's `add-core` RPC encodings, the two that browser links
 * send and read: request `@blind-peer/add-core-request`, response
 * `@blind-peer/core` (the CoreRecord).
 *
 * Copied from blind-peer-encodings 3.3.1 (spec/hyperschema, Apache-2.0,
 * Holepunch), the version server/ runs. The package itself depends on
 * hyperdb, and installing it at the root moves hyperschema, rocksdb-native
 * and compact-encoding under the phone worklet bundles. The copy is checked
 * byte for byte against the package in server/node_modules
 * (core/tests/browser-seams.test.js).
 */

const c = require('compact-encoding')

const AddCoreRequest = {
  preencode (state, m) {
    state.end++ // flags: one byte
    c.fixed32.preencode(state, m.key)
    if (m.referrer) c.fixed32.preencode(state, m.referrer)
    if (m.deprecatedAutobase) c.fixed32.preencode(state, m.deprecatedAutobase)
    if (m.deprecatedAutobaseBlockKey) c.fixed32.preencode(state, m.deprecatedAutobaseBlockKey)
    if (m.priority) c.uint.preencode(state, m.priority)
  },
  encode (state, m) {
    const flags =
      (m.referrer ? 1 : 0) |
      (m.deprecatedAutobase ? 2 : 0) |
      (m.deprecatedAutobaseBlockKey ? 4 : 0) |
      (m.priority ? 8 : 0) |
      (m.announce ? 16 : 0)
    c.uint.encode(state, flags)
    c.fixed32.encode(state, m.key)
    if (m.referrer) c.fixed32.encode(state, m.referrer)
    if (m.deprecatedAutobase) c.fixed32.encode(state, m.deprecatedAutobase)
    if (m.deprecatedAutobaseBlockKey) c.fixed32.encode(state, m.deprecatedAutobaseBlockKey)
    if (m.priority) c.uint.encode(state, m.priority)
  },
  decode (state) {
    const flags = c.uint.decode(state)
    return {
      key: c.fixed32.decode(state),
      referrer: (flags & 1) !== 0 ? c.fixed32.decode(state) : null,
      deprecatedAutobase: (flags & 2) !== 0 ? c.fixed32.decode(state) : null,
      deprecatedAutobaseBlockKey: (flags & 4) !== 0 ? c.fixed32.decode(state) : null,
      priority: (flags & 8) !== 0 ? c.uint.decode(state) : 0,
      announce: (flags & 16) !== 0
    }
  }
}

const CoreRecord = {
  preencode (state, m) {
    c.fixed32.preencode(state, m.key)
    c.uint.preencode(state, m.length)
    c.uint.preencode(state, m.bytesAllocated)
    c.uint.preencode(state, m.updated)
    c.uint.preencode(state, m.active)
    c.uint.preencode(state, m.priority)
    state.end++ // flags: one byte
    if (m.referrer) c.fixed32.preencode(state, m.referrer)
    if (m.blocksCleared) c.uint.preencode(state, m.blocksCleared)
    if (m.bytesCleared) c.uint.preencode(state, m.bytesCleared)
  },
  encode (state, m) {
    const flags =
      (m.announce ? 1 : 0) |
      (m.referrer ? 2 : 0) |
      (m.blocksCleared ? 4 : 0) |
      (m.bytesCleared ? 8 : 0)
    c.fixed32.encode(state, m.key)
    c.uint.encode(state, m.length)
    c.uint.encode(state, m.bytesAllocated)
    c.uint.encode(state, m.updated)
    c.uint.encode(state, m.active)
    c.uint.encode(state, m.priority)
    c.uint.encode(state, flags)
    if (m.referrer) c.fixed32.encode(state, m.referrer)
    if (m.blocksCleared) c.uint.encode(state, m.blocksCleared)
    if (m.bytesCleared) c.uint.encode(state, m.bytesCleared)
  },
  decode (state) {
    const key = c.fixed32.decode(state)
    const length = c.uint.decode(state)
    const bytesAllocated = c.uint.decode(state)
    const updated = c.uint.decode(state)
    const active = c.uint.decode(state)
    const priority = c.uint.decode(state)
    const flags = c.uint.decode(state)
    return {
      key,
      length,
      bytesAllocated,
      updated,
      active,
      priority,
      announce: (flags & 1) !== 0,
      referrer: (flags & 2) !== 0 ? c.fixed32.decode(state) : null,
      blocksCleared: (flags & 4) !== 0 ? c.uint.decode(state) : 0,
      bytesCleared: (flags & 8) !== 0 ? c.uint.decode(state) : 0
    }
  }
}

/** The `add-core` request's encodings, as blind-peer-encodings' AddCoreEncoding. */
const AddCoreEncoding = { requestEncoding: AddCoreRequest, responseEncoding: CoreRecord }

module.exports = { AddCoreRequest, CoreRecord, AddCoreEncoding }
