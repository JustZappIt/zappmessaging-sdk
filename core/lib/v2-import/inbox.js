'use strict'

/**
 * The import session's link-join and mailbox half (PR M10b, plan c H5),
 * mixed into ImportSession: link requests go out (and again, as the phones
 * resend them), the identity's v2 mailbox is drained, and a group invite is
 * taken only as an admission through one of the session's own links.
 * Nothing here runs inside the session's serial chain while it waits on the
 * network: a call can wait for Nym as long as Nym is down.
 */

const { deriveGroupChatTopic } = require('../rooms')
const links = require('./links')

const HEX32 = /^[0-9a-f]{64}$/

const methods = {
  async _sendLinks () {
    const net = this._net
    if (!net || this._sending) return
    this._sending = true
    try {
      for (const record of this.data.links) {
        if (!links.sendDue(record, this.now())) continue
        try {
          await links.depositJoin(net.call, record)
        } catch (err) {
          if (this._net !== net) return
          // A link whose mailbox refuses must hold up neither the other
          // links nor the next minute's tick: it waits, then tries again.
          record.failedAt = this.now()
          this._warn(err)
          continue
        }
        if (this._net !== net) return
        record.failedAt = 0
        record.sendCount++
        record.lastSentAt = this.now()
        this._fastUntil = this.now() + this.options.fastWindowMs
        await this.window.save()
        this._emitStatus()
      }
    } finally {
      this._sending = false
    }
  },

  async _drain () {
    const net = this._net
    if (!net || this._draining) return
    this._draining = true
    try {
      await links.drainMailbox(net.call, this.identity, (entry) => this._serial(() => this._onMailbox(entry)))
      this._lastDrain = this.now()
      this.counts.drains++
      this._emitStatus()
    } finally {
      this._draining = false
    }
  },

  /** One mailbox entry; true when it is finished with (and may be acked). */
  async _onMailbox ({ invite, senderKeyHex }) {
    if (this.window.ended) return false // a drain that was under way at the end
    if (!invite || typeof invite !== 'object') return true
    if (invite.type === 'group_join_result') {
      const answer = links.joinResult(invite, senderKeyHex, this.data.links, this.self)
      if (answer) {
        answer.record.status = answer.status
        if (answer.status !== 'pending_approval') answer.record.request = null
        await this.window.save()
        this._emitStatus()
      }
      return true
    }
    if (invite.type === 'group_invite') return this._onInvite(invite, senderKeyHex)
    if (invite.type === 'direct_invite') {
      // Anyone can deposit here: a field of the wrong type must not throw,
      // or the entry is never acked and every later drain stops at it.
      const from = typeof senderKeyHex === 'string' ? senderKeyHex.toLowerCase() : ''
      if (typeof invite.senderKey !== 'string' || invite.senderKey.toLowerCase().replace(/^0x/, '') !== from) return true
      this._note({ kind: 'direct', from, name: typeof invite.senderDisplayName === 'string' ? invite.senderDisplayName.slice(0, 64) : null })
      const core = typeof invite.localCoreKey === 'string' ? invite.localCoreKey.toLowerCase() : ''
      if (HEX32.test(core)) this._queueCore({ contact: from, key: core })
      await this.window.save()
      return true
    }
    return true
  },

  /** A group invite, from the mailbox or live: taken only as an admission through one of our links. */
  async _onInvite (invite, sender) {
    if (this.window.ended) return false
    const admitted = links.admission(invite, sender, this.data.links, this.self)
    if (!admitted) {
      const from = (sender || '').toLowerCase()
      if (invite && invite.type === 'group_invite' && !invite.rekeyOf) this._note({ kind: 'group', from, name: typeof invite.groupName === 'string' ? invite.groupName.slice(0, 64) : null })
      await this.window.save()
      return true
    }
    const { record, group } = admitted
    record.status = 'joined'
    record.request = null
    record.topic = group.topic
    const known = this._groupByTopic(group.topic)
    if (known) known.members = [...new Set([...known.members, ...group.members])]
    else this.data.groups.push({ groupId: group.groupId, topic: group.topic, name: group.name, creatorKey: group.creatorKey, members: group.members })
    await this.window.save()
    this._join(deriveGroupChatTopic(group.groupId))
    if (group.creatorCore) this._queueCore({ contact: group.creatorKey, key: group.creatorCore, group: group.groupId })
    for (const { peer, key } of this._groupCores.get(group.topic) || []) {
      if (group.members.includes(peer)) this._queueCore({ contact: peer, key, group: group.groupId })
    }
    this._groupCores.delete(group.topic)
    await this.window.save()
    this._emitStatus()
    return true
  },

  _note (invite) {
    const list = this.data.invites
    if (list.length >= this.options.maxInvites || list.some(i => i.kind === invite.kind && i.from === invite.from && i.name === invite.name)) return
    list.push(invite)
  }
}

module.exports = methods
