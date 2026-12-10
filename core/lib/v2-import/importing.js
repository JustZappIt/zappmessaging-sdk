'use strict'

/**
 * The import session's import half (PR M10b), mixed into ImportSession:
 * records go to W16's importer in order, once per conversation, tagged
 * origin 'session'; the cores phones name are read through M9's
 * HistoryRecovery over a Nym-only blind-peer link, a batch at a time.
 */

const { relayBlindPeer } = require('../browser/blind-peer-link')
const { BlindPeerClient } = require('../v3/blind-peer-client')
const { HistoryRecovery } = require('../v3/history-recovery')
const { nymOnlyLinks } = require('./nym-only')

const methods = {
  _target (contact, topic) {
    if (!topic) return { type: 'direct', contact }
    const g = this._groupByTopic(topic)
    return g ? { type: 'group', topic: g.topic, name: g.name, creatorKey: g.creatorKey, members: [...g.members] } : null
  },

  /** Hand records to the importer, in order, each record id once per conversation. */
  _import (target, records, { via, peer, core }) {
    const key = target.type === 'group' ? 'g:' + target.topic : 'd:' + target.contact
    const fresh = records.filter(r => {
      const id = key + ':' + r.id
      if (this._seenIds.has(id)) return false
      if (this._seenIds.size >= this.options.maxSeenIds) this._seenIds.delete(this._seenIds.values().next().value)
      this._seenIds.add(id)
      return true
    })
    if (!fresh.length) return this._importing
    this.counts[via === 'live' ? 'live' : 'fromCores'] += fresh.length
    const meta = { origin: 'session', via, peer }
    if (core) meta.core = core
    const full = target.type === 'group' ? this._target(null, target.topic) : target
    this._importing = this._importing.then(() => this.importer(full, fresh, meta)).catch((err) => this._warn(err))
    return this._importing
  },

  _scheduleRecover (delay) {
    if (!this._net || this._recoverTimer || this._recovering) return
    this._recoverTimer = this.timers.setTimeout(() => {
      this._recoverTimer = null
      this._recover().catch((err) => this._warn(err))
    }, delay)
  },

  _recoveryOf () {
    if (this._recovery) return this._recovery
    const links = () => nymOnlyLinks(this._links(), { timers: this.timers })
    const blind = relayBlindPeer({ publicKey: this._blindPeer.publicKey, links, post: () => Promise.reject(new Error('import session: no blind-peer calls')), timers: this.timers })
    this._recovery = new HistoryRecovery({
      identity: this.identity,
      call: () => Promise.reject(new Error('import session: no listing')),
      client: new BlindPeerClient(blind),
      store: this._store,
      now: this.now
    })
    return this._recovery
  },

  /** One M9 run over the queued cores. Failed runs keep them queued. */
  async _recover () {
    const net = this._net
    if (!net || this._recovering || !this.data.cores.length) return
    this._recovering = true
    const batch = this.data.cores.slice(0, 50)
    try {
      const named = batch.map(c => ({ contact: c.contact, keys: [c.key], mine: false, group: c.group || null }))
      await this._recoveryOf().recover({
        named,
        onRecords: (contact, records, meta) => {
          const target = this._target(contact, meta.topic || null)
          return target ? this._import(target, records, { via: 'core', peer: contact, core: meta.core }) : null
        },
        onProgress: ({ done, total }) => this.emit('progress', { phase: 'cores', done, total })
      })
      if (this._net !== net || this.window.ended) return
      const done = new Set(batch.map(c => c.key))
      for (const [key, at] of Object.entries(this.data.seen)) if (this.now() - at >= this.options.rescanMs) delete this.data.seen[key]
      for (const key of done) this.data.seen[key] = this.now()
      this.data.cores = this.data.cores.filter(c => !done.has(c.key))
      this.counts.coresRead += done.size
      await this.window.save()
      this._emitStatus()
    } catch (err) {
      this._warn(err)
      this._recovering = false
      this._scheduleRecover(this.options.recoverRetryMs)
      return
    } finally {
      this._recovering = false
    }
    if (this.data.cores.length) this._scheduleRecover(0)
  }
}

module.exports = methods
