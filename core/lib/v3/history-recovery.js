'use strict'

/**
 * Recovering phone-era (v2) DM history from the blind peer, with zero phone
 * changes (plan c H4 and the swap; PR M9). W16's "Bring back chats" drives
 * it; M10b's import session can reuse the per-core matcher for cores the
 * phones name themselves (H3).
 *
 *   const recovery = new HistoryRecovery({ identity, call, client, store })
 *   const listing = await recovery.listing()          // signed, over Nym
 *   const result = await recovery.recover({ contacts, listing, onRecords })
 *   // H4 swap: hand each contact the cores of theirs we found
 *   for (const [contact, keys] of result.matched) messenger.sendHistoryKeys(dmId, keys)
 *   // and on messenger 'history-keys' ({ from, keys }): our own side
 *   await recovery.recover({ named: [{ contact: from, keys, mine: true }], onRecords })
 *
 * `named` cores are ones someone told us the key of: `mine: true` for the
 * swap (cores we wrote from the old phone), `mine: false` for M10b's import
 * session (H3: a phone's `__core_keys` name its own DM core to us). A named
 * core with `group` (the v2 group id, M10b's H5) is that member's core in
 * the group: it is read under the group's key, and only records for that
 * group, written by that member, are imported (`meta.topic` names it).
 *
 * - `call` is M5's jsonCall(request): the listing goes as route class
 *   `history-listing`, which W7 sends over Nym only, never directly.
 * - `client` is the v3 BlindPeerClient (or anything with connect(keyPair)
 *   and peerOf(core)): blocks replicate from the blind peer over one link
 *   opened with a fresh key pair for this run. The listing has already told
 *   the blind peer's operator which cores these are, so one link per core
 *   would hide nothing more from it, and would cost relay connections.
 * - `store` is a Corestore. Cores open without encryption, so the stored
 *   (encrypted) blocks can be tried under several keys; each block a run
 *   read is cleared from local storage once matched.
 *
 * Per core: the last block is fetched first, as a probe, unless the tree
 * says it is bigger than any v2 record (so a planted core costs at most one
 * record's worth). If no re-added contact's v2 key opens it, the core is
 * skipped without downloading the rest (v1-only, media, planted, or a
 * contact not re-added yet). Otherwise
 * the held range downloads, and every block is matched on its own
 * (history-match.js). Reads use `wait: false` once the download settles, so
 * a block the blind peer no longer has can't hang the run (re-audit N5).
 *
 * What one contact's cores can make a run fetch is capped at the same byte
 * budget as a v3 member's (core-sync.js, SR L4): only the newest blocks that
 * fit are downloaded, found from the tree before any block is requested.
 *
 * Records stream out through `onRecords(contact, records, { origin, core })`
 * a core at a time; nothing accumulates here. W16 imports them into the DM
 * conversation (kdf.directConversationId(self, contact)), deduplicating by
 * id, and marks `origin: 'swap'` ones as recovered through that contact:
 * the contact holds the same DM key and could have written them.
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const history = require('./history')
const { contactKeys, findOwner, openBlock, toMessage, MAX_RECORD, PADDING } = require('./history-match')
const { toKey, requireIdentity } = require('./kdf')
const { deriveGroupKey } = require('../conversation-keys')
const { deriveGroupChatTopic } = require('../rooms')
const { MEMBER_BYTE_BUDGET } = require('./core-sync')

const DEFAULTS = Object.freeze({
  probeTimeoutMs: 15000,
  updateTimeoutMs: 15000,
  stallMs: 15000,
  maxCoreMs: 5 * 60 * 1000,
  pollMs: 100,
  maxBlocksPerCore: 50000,
  maxBytesPerContact: MEMBER_BYTE_BUDGET,
  maxNamedCores: history.MAX_CORES,
  batch: 200
})

const hexOf = b => b4a.toString(b, 'hex')

/**
 * Every page of `identity`'s signed listing through the HTTP seam. Throws on
 * a refusal (err.status) or a malformed answer.
 * @returns {Promise<{ cores: { key, length, blocksCleared }[], truncated: boolean }>}
 */
async function fetchListing ({ call, identity, now = Date.now }) {
  requireIdentity(identity)
  if (typeof call !== 'function') throw new Error('history: call() is required')
  const cores = []
  let cursor = null
  let truncated = false
  // Each page advances the cursor and holds at least one core, so this ends.
  while (true) {
    const body = history.signListingRequest(identity, { cursor, ts: now() })
    const page = history.parseListingPage(await call(history.ROUTE_CLASS, '/' + history.PATH, body), { after: cursor })
    cores.push(...page.cores)
    truncated = truncated || page.truncated
    if (cores.length > history.MAX_CORES) throw new Error('history: listing over the cap')
    if (page.cursor === null) return { cores, truncated }
    cursor = page.cursor
  }
}

class HistoryRecovery {
  /**
   * @param {object} o
   * @param {{publicKey: Buffer, secretKey: Buffer}} o.identity the v2 identity
   * @param {Function} o.call jsonCall(request): (cls, path, body) → Promise<Object>
   * @param {{ connect: Function, peerOf: Function }} o.client
   * @param {object} o.store a Corestore
   * @param {object} [o.options] timeouts and caps (DEFAULTS)
   * @param {() => number} [o.now]
   */
  constructor ({ identity, call, client, store, options = {}, now = Date.now }) {
    requireIdentity(identity)
    this.identity = identity
    this.self = hexOf(identity.publicKey)
    this.call = call
    this.client = client
    this.store = store
    this.options = { ...DEFAULTS, ...options }
    this.now = now
    this.closed = false
    this._link = null
    this._running = Promise.resolve()
  }

  listing () {
    return fetchListing({ call: this.call, identity: this.identity, now: this.now })
  }

  /**
   * One run. `contacts` (hex keys re-added from the old app) are matched
   * against `listing` (fetched if not given); `named` cores against their
   * contact alone, authored by us (`mine`) or by the contact. Runs queue.
   * @returns {Promise<{ matched: Map<string, string[]>, counts: object, truncated: boolean }>}
   */
  recover (opts = {}) {
    const run = this._running.then(() => this._recover(opts))
    this._running = run.catch(() => {})
    return run
  }

  async _recover ({ contacts = [], listing = null, named = [], onRecords = () => {}, onProgress = () => {} }) {
    if (this.closed) throw new Error('history: recovery closed')
    const candidates = contactKeys(this.identity, contacts)
    let jobs = []
    let truncated = false
    if (candidates.length) {
      if (!listing) listing = await this.listing()
      truncated = listing.truncated
      for (const c of listing.cores) jobs.push({ key: c.key, from: c.blocksCleared, candidates, expect: null, origin: 'listing' })
    }
    let namedCount = 0
    for (const { contact, keys, mine = true, group = null } of named) {
      const topic = group ? hexOf(deriveGroupChatTopic(hexOf(toKey(group, 'group id')))) : null
      const own = topic
        ? (mine ? [] : [{ contact: hexOf(toKey(contact, 'contact')), keys: [deriveGroupKey(hexOf(toKey(group, 'group id')), 0)] }])
        : contactKeys(this.identity, [contact])
      for (const k of keys || []) {
        if (!own.length || ++namedCount > this.options.maxNamedCores) break
        jobs.push({ key: hexOf(toKey(k, 'core key')), from: 0, candidates: own, expect: mine ? this.self : null, origin: mine ? 'swap' : 'named', topic })
      }
    }
    // One read per core: the first job naming it wins (the listing's).
    const keys = new Set()
    jobs = jobs.filter(j => !keys.has(j.key) && keys.add(j.key))
    const counts = { cores: jobs.length, skipped: 0, unavailable: 0, unmatched: 0, matched: 0, imported: 0, missing: 0, undecodable: 0, control: 0, rejected: 0, overBudget: 0 }
    const matched = new Map()
    const spent = new Map() // contact -> bytes fetched this run
    if (!jobs.length) return { matched, counts, truncated }

    const link = this._link = await this.client.connect(hcrypto.keyPair())
    try {
      for (let i = 0; i < jobs.length && !this.closed; i++) {
        const job = jobs[i]
        const owner = await this._core(job, link, counts, onRecords, spent)
        if (owner && job.origin === 'listing') {
          if (!matched.has(owner)) matched.set(owner, [])
          matched.get(owner).push(job.key)
        }
        onProgress({ done: i + 1, total: jobs.length })
      }
    } finally {
      this._link = null
      await link.close().catch(() => {})
    }
    return { matched, counts, truncated }
  }

  /** Probe, download and match one core. Returns its owner contact or null. */
  async _core (job, link, counts, onRecords, spent = new Map()) {
    const core = this.store.get({ key: b4a.from(job.key, 'hex') })
    await core.ready()
    // A core this store already holds blocks of (one of ours, or a v3
    // member's) is not history to recover, and must not be cleared below: a
    // swapped key comes from the contact and could name anything. A core an
    // earlier run read was cleared, so a retry reads it again.
    if (core.writable || core.contiguousLength > 0 || (core.length > 0 && await core.has(core.length - 1))) {
      await core.close().catch(() => {})
      counts.skipped++
      return null
    }
    try {
      core.replicate(link.stream)
      const to = await this._length(core)
      if (!to) {
        counts.unavailable++
        return null
      }
      const from = Math.max(job.from, to - this.options.maxBlocksPerCore, 0)
      const opts = { compat: !!(core.core && core.core.compat) }
      // The probe's size comes from the tree first: anyone can plant a core
      // under our referrer, and a last block bigger than any v2 record is
      // never fetched.
      const size = await this._lastBlockSize(core, to)
      if (size === null) {
        counts.unavailable++
        return null
      }
      if (size > MAX_RECORD + PADDING) {
        counts.unmatched++
        return null
      }
      const probe = await this._get(core, to - 1, { timeout: this.options.probeTimeoutMs })
      if (!probe) {
        counts.unavailable++
        return null
      }
      const owner = findOwner(probe, to - 1, core.key, job.candidates, opts)
      if (!owner) {
        counts.unmatched++
        return null
      }
      counts.matched++
      const left = this.options.maxBytesPerContact - (spent.get(owner.contact) || 0)
      const start = await this._budgetStart(core, from, to, left)
      if (start > from) counts.overBudget++
      if (start < to) await this._download(core, start, to)
      const sender = job.expect || owner.contact
      let records = []
      let bytes = 0
      for (let i = start; i < to && !this.closed; i++) {
        const raw = await this._get(core, i, { wait: false })
        if (!raw) {
          counts.missing++
          continue
        }
        bytes += raw.byteLength
        const value = openBlock(raw, i, owner.blockKey)
        if (!value) {
          counts.undecodable++
          continue
        }
        const { record, reject } = toMessage(value, sender, { groupTopicHex: job.topic })
        if (!record) {
          counts[reject === 'control' ? 'control' : 'rejected']++
          continue
        }
        record.isFromMe = sender === this.self
        records.push(record)
        if (records.length >= this.options.batch) {
          counts.imported += records.length
          await onRecords(owner.contact, records, meta(job))
          records = []
        }
      }
      if (records.length) {
        counts.imported += records.length
        await onRecords(owner.contact, records, meta(job))
      }
      spent.set(owner.contact, (spent.get(owner.contact) || 0) + bytes)
      return owner.contact
    } finally {
      // Matched or not, the ciphertext needn't stay in the browser.
      await core.clear(0, core.length).catch(() => {})
      await core.close().catch(() => {})
    }
  }

  /** The blind peer's length of the core (0 if it doesn't serve it). */
  async _length (core) {
    await within(core.update({ wait: true }), this.options.updateTimeoutMs).catch(() => {})
    return core.length
  }

  /** Stored bytes of block `to - 1`, from tree nodes only; null if unknown. */
  async _lastBlockSize (core, to) {
    try {
      const [index, offset] = await core.seek(core.byteLength - 1, { timeout: this.options.probeTimeoutMs })
      return index === to - 1 ? offset + 1 : null
    } catch (_) {
      return null
    }
  }

  /**
   * The first block of [from, to) such that the rest fits in `left` bytes,
   * from tree nodes only (no block is fetched); `to` if nothing fits.
   */
  async _budgetStart (core, from, to, left) {
    if (left <= 0) return to
    if (core.byteLength <= left) return from
    try {
      const [index, offset] = await core.seek(core.byteLength - left, { timeout: this.options.probeTimeoutMs })
      return Math.min(to, Math.max(from, offset === 0 ? index : index + 1))
    } catch (_) {
      return to
    }
  }

  async _get (core, index, opts) {
    try {
      return await core.get(index, opts)
    } catch (_) {
      return null // timed out, cleared on the blind peer, or the session closed
    }
  }

  /** Fetch [from, to) and wait until it is all here or stops arriving. */
  async _download (core, from, to) {
    const range = core.download({ start: from, end: to })
    let last = this.now()
    const onDownload = () => { last = this.now() }
    core.on('download', onDownload)
    const started = this.now()
    try {
      while (!this.closed && !core.closing) {
        if (await core.has(from, to)) return
        const t = this.now()
        if (t - last >= this.options.stallMs || t - started >= this.options.maxCoreMs) return
        await sleep(this.options.pollMs)
      }
    } finally {
      core.off('download', onDownload)
      range.destroy()
    }
  }

  async close () {
    this.closed = true
    if (this._link) await this._link.close().catch(() => {})
  }
}

function meta (job) {
  return job.topic ? { origin: job.origin, core: job.key, topic: job.topic } : { origin: job.origin, core: job.key }
}

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function within (promise, ms) {
  let timer = null
  const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

module.exports = { HistoryRecovery, fetchListing, DEFAULTS }
