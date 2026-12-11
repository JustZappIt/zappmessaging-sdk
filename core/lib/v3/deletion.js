'use strict'

/**
 * Deleting a conversation, and keeping it deleted (plan n, "SDK gap"; W11's
 * delete action and W8's retention pass call it).
 *
 * messenger.deleteConversation(id):
 *  1. The id is listed in `v3/deleting` first, then a tombstone
 *     `v3/deleted/<id>` is written; the id stays listed until every step
 *     below is done. A restart in the middle runs the rest again at ready()
 *     (writing the tombstone if it wasn't yet); every step is idempotent.
 *  2. The conversation leaves memory at once: it goes offline, its session
 *     closes, and anything still running with its state (a send, a hold on
 *     its way, a catch-up, a re-key, a core being read) finds
 *     `state.deleted` and writes nothing back.
 *  3. Its delivery stops: records dropped, its blind-peer link closed, and a
 *     release (a hold with no tokens: the blind peer purges the core) sent
 *     for each hold the blind peer may have. Pings still waiting are
 *     cancelled, queued acks dropped, the push tokens we gave its members
 *     revoked, and those they gave us forgotten.
 *  4. Its cores are closed and purged through the storage seam (M6's
 *     purgeCore in the browser, core-purge.js on Node and Bare): every core
 *     the state knows or has dropped (state.dropped), the cores delivery
 *     still tracked, our earlier writer cores found by name, and its photos'
 *     media cores (media-manager.js), whose holds are released too.
 *  5. Its state, its index entry and its read cursors are deleted.
 *
 * Local only, groups included. v3 has no "leave": membership records count
 * only from the owner's own cores (the rule that stops squatting), so a
 * member can't take itself off the roster, and adding a leave request is a
 * protocol change for W13. Until then the others keep us on their roster:
 * their writers keep our token in their holds, which the blind peer drops at
 * the 30-day cap, and the tokens we gave them are revoked, so they can't wake
 * us. An owner that deletes its group leaves the others with a group nobody
 * can add to or remove from.
 *
 * The tombstone stays, with a group's owner. A later invite to the same
 * conversation (the contact starting the DM again, the owner inviting us
 * back; a group invite from anyone else is refused, see mayOwn) is not opened: it is
 * kept as pending (`v3/pending/<id>`, before the mailbox entry is acked) and
 * announced with 'invite-pending'. It opens only when the user accepts it
 * (acceptPending) or starts the DM again (startDirect); either clears the
 * tombstone. Joins for a deleted group are acknowledged away; a re-key only
 * moves a held invite to the new epoch (refresh). Peer traffic can't reach
 * it: it has no session and no open core.
 *
 * A held group invite its owner then cancelled (a `group-cancel`) stays
 * listed with `cancelled: true` until declined; accepting it throws
 * 'v3: invite cancelled' (code 'invite-cancelled').
 *
 * Requests (SR M3) use the same store. When the app's `acceptInvite` answers
 * 'hold' for an invite that would open a new conversation, it is kept here
 * with reason 'request' instead of opening: no core, no writer, no session,
 * no reply deposit until acceptPending. A stranger can mint identities, so
 * requests are bounded (MAX_REQUESTS, MAX_REQUEST_BYTES of payload); once
 * full, a request for a conversation not already held is dropped (and
 * acknowledged) and 'request-dropped' is emitted. Invites to deleted
 * conversations are not counted: there is at most one per tombstone.
 */

const b4a = require('b4a')
const hcrypto = require('hypercore-crypto')
const { ConversationState } = require('./conversation-state')
const { storedDiscoveryKey } = require('./core-purge')
const kdf = require('./kdf')
const { TYPES: INVITE } = require('./invites')

const DELETED_PREFIX = 'v3/deleted/'
const DELETING_KEY = 'v3/deleting'
const PENDING_PREFIX = 'v3/pending/'
const PENDING_KEY = 'v3/pending'
const ID = /^(dm|g3)_[0-9a-f]{32}$/ // kdf.directConversationId, kdf.groupConversationId
const MAX_REQUESTS = 100
const MAX_REQUEST_BYTES = 1024 * 1024 // a full group's invite is ~30 KB

class Deletion {
  /**
   * @param {Object} m the Messenger
   * @param {Object} o
   * @param {(discoveryKey: Buffer) => Promise<boolean>} o.purgeCore deletes one closed core's storage
   * @param {() => Promise<void>} [o.compact] makes deleted records leave storage now (IndexedDB)
   * @param {{index: string, state: string}} o.keys the messenger's conversation index key and state prefix
   */
  constructor (m, { purgeCore, compact = null, keys }) {
    this.m = m
    this.kv = m.kv
    this.keys = keys
    this.purgeCore = purgeCore
    this.compact = compact
    this.gone = new Set() // deleted while running: in-flight work checks this
    this._serials = new Map()
  }

  /** Ids whose delete was interrupted: ready() skips them and finishes them. */
  async interrupted () {
    return (await this.kv.get(DELETING_KEY)) || []
  }

  async resume () {
    for (const id of await this.interrupted()) {
      this.gone.add(id)
      await this._serial(id, async () => {
        await this._tombstone(id) // a crash may have come before it was written
        await this._finish(id)
      }).catch(err => this.m.emit('warning', err))
    }
  }

  async isDeleted (id) {
    return this.gone.has(id) || !!(await this.kv.get(DELETED_PREFIX + id))
  }

  delete (conversationId) {
    const id = String(conversationId || '')
    if (!ID.test(id)) return Promise.reject(new Error('v3: bad conversation id'))
    return this._serial(id, async () => {
      this.gone.add(id)
      // Listed first: ready() skips a listed id and finishes its delete, so a
      // crash after this write can't bring the conversation back.
      const deleting = await this.interrupted()
      if (!deleting.includes(id)) await this.kv.put(DELETING_KEY, [...deleting, id])
      await this._tombstone(id)
      await this._dropPending(id)
      await this._finish(id)
    })
  }

  async _tombstone (id) {
    if (await this.kv.get(DELETED_PREFIX + id)) return
    const tomb = { at: this.m.now() }
    // A group's owner is kept, so only it can invite us back (mayOwn).
    const owner = await this._knownOwner(id)
    if (owner) tomb.owner = owner
    await this.kv.put(DELETED_PREFIX + id, tomb)
  }

  async _knownOwner (id) {
    let state = this.m.states.get(id)
    if (!state) {
      const json = await this.kv.get(this.keys.state + id)
      if (json) state = { kind: json.kind, owner: json.owner }
    }
    if (state) return state.kind === 'group' ? state.owner : null
    const p = await this.kv.get(PENDING_PREFIX + id)
    return p && p.kind === 'group' ? p.from : null
  }

  /**
   * May `sender` invite us to group `id` (stops group squatting)? A group
   * invite names its conversation itself: after a re-key it is taken as
   * written, and at epoch 0 anyone who knows the group id can write it. So
   * for a group we know (open, deleted, or with an invite held) only its
   * owner may: the open group's, the one the tombstone recorded, or the
   * sender of the invite held. A tombstone with no owner (written before
   * owners were recorded) takes no group invite at all. An unknown id is
   * anyone's: there is nothing yet to squat.
   */
  async mayOwn (id, sender) {
    const state = this.m.states.get(id)
    if (state) return state.kind === 'group' && state.owner === sender
    const tomb = await this.kv.get(DELETED_PREFIX + id)
    if (tomb) return tomb.owner === sender
    const p = await this.kv.get(PENDING_PREFIX + id)
    return !p || (p.kind === 'group' && p.from === sender)
  }

  async _finish (id) {
    const m = this.m
    let state = m.states.get(id)
    if (!state) {
      const json = await this.kv.get(this.keys.state + id)
      if (json) state = ConversationState.fromJSON(json)
    }
    if (state) await this._erase(state)
    const ids = (await this.kv.get(this.keys.index)) || []
    if (ids.includes(id)) await this.kv.put(this.keys.index, ids.filter(x => x !== id))
    await this.kv.del(this.keys.state + id)
    await this.kv.put(DELETING_KEY, (await this.interrupted()).filter(x => x !== id))
    await m.keyWait.forget(id)
    await m.links.forgetGroup(id)
    if (this.compact) await this.compact()
    m.emit('deleted', { conversationId: id })
  }

  async _erase (state) {
    const m = this.m
    const id = state.id
    state.deleted = true
    if (m.states.get(id) === state) m.states.delete(id)
    m.views.delete(id)
    await m.online.close(id)
    await m._closeSession(id)

    const keys = new Set([...state.allCores().map(c => c.key), ...state.dropped])
    for (const rec of m.delivery.records.values()) if (rec.conv === id) keys.add(rec.core)
    const mediaKeys = m.media.keysOf(id)
    // Releases are signed here, while our cores are still open, and sent after the purge.
    const release = await this.retire(state)
    if (m.acks) await m.acks.drop([...keys, ...mediaKeys])

    const purge = new Map()
    for (const dk of await m.sync.forget(state, [...keys])) purge.set(b4a.toString(dk, 'hex'), dk)
    for (const key of keys) {
      const dk = hcrypto.discoveryKey(b4a.from(key, 'hex'))
      purge.set(b4a.toString(dk, 'hex'), dk)
    }
    for (let i = 0; i <= state.rotation.index; i++) {
      const dk = await storedDiscoveryKey(m.sync.store, m.sync.writerName(state, i))
      if (dk) purge.set(b4a.toString(dk, 'hex'), dk)
    }
    for (const key of mediaKeys) {
      const dk = hcrypto.discoveryKey(b4a.from(key, 'hex'))
      purge.set(b4a.toString(dk, 'hex'), dk)
    }
    for (const dk of purge.values()) await this.purgeCore(dk)
    await m.media.erase(id)
    release()
  }

  /**
   * Stop a conversation's sending (removed from it, or deleting it): its
   * delivery records, waiting pings and push book go. Resolves with a
   * function that sends the blind peer a release for each hold it may have;
   * best effort, as one that fails is dropped at the 30-day cap.
   */
  async retire (state) {
    if (this.m.pushCancel) this.m.pushCancel(state.id)
    const releases = [...await this.m.delivery.forget(state.id), ...await this.m.media.stop(state.id)]
    await this.m.push.forget(state.id)
    this.m._flushPush() // the revocations
    return () => {
      for (const body of this.m.blind ? releases : []) {
        this.m.blind.hold(body).then(
          () => this.m.emit('hold', { conversationId: state.id, coreKey: body.core, recipients: [], start: body.start }),
          (err) => this.m.emit('warning', err)
        )
      }
    }
  }

  // ── Invites held for the user: deleted conversations and requests ────────

  /** The conversation a DM or group invite would open, or null. */
  inviteTarget (sender, invite) {
    if (invite.t === INVITE.DM) return kdf.directConversationId(this.m.self, sender)
    if (invite.t !== INVITE.GROUP || sender !== invite.owner) return null
    const own = kdf.groupConversationId(b4a.from(invite.groupId, 'hex'))
    return invite.epoch === 0 && invite.conv && invite.conv !== own ? null : invite.conv || own
  }


  /**
   * Keep an invite until the user decides: one to a deleted conversation
   * (reason 'deleted'), or a request the app held (reason 'request').
   * Resolves false when a request was dropped because requests are full.
   */
  hold (id, { sender, payload, kind, name = '', reason = 'deleted' }) {
    return this._serial(id, async () => {
      const ids = (await this.kv.get(PENDING_KEY)) || []
      if (reason === 'request') {
        const size = JSON.stringify(payload).length
        let count = 0
        let bytes = size
        for (const other of ids) {
          if (other === id) continue // replaced below
          const p = await this.kv.get(PENDING_PREFIX + other)
          if (!p || p.reason !== 'request') continue
          count++
          bytes += p.size || 0
        }
        if (count >= MAX_REQUESTS || bytes > MAX_REQUEST_BYTES) {
          this.m.emit('request-dropped', { conversationId: id, kind, from: sender })
          return false
        }
        await this.kv.put(PENDING_PREFIX + id, { conversationId: id, kind, reason, from: sender, name, at: this.m.now(), size, payload })
      } else {
        await this.kv.put(PENDING_PREFIX + id, { conversationId: id, kind, reason, from: sender, name, at: this.m.now(), payload })
      }
      if (!ids.includes(id)) await this.kv.put(PENDING_KEY, [...ids, id])
      this.m.emit('invite-pending', { conversationId: id, kind, from: sender, name, reason })
      return true
    })
  }

  /**
   * A re-key from the owner of a group whose invite is held: the held invite
   * moves to the new epoch, so accepting it later joins the current secret.
   * Otherwise the invitee would join an epoch the owner has left, whose join
   * the owner ignores, until the owner re-deposits the re-key (25 days).
   */
  refresh (sender, rekey) {
    return this._serial(rekey.conv, async () => {
      const p = await this.kv.get(PENDING_PREFIX + rekey.conv)
      if (!p || p.kind !== 'group' || p.from !== sender || rekey.owner !== sender) return true
      if (rekey.epoch <= (p.payload.epoch || 0) || !rekey.members.some(mem => mem.identity === this.m.self)) return true
      const { past, ...invite } = rekey // an invitee was there for no earlier epoch
      p.payload = { ...invite, t: INVITE.GROUP }
      if (p.reason === 'request') p.size = JSON.stringify(p.payload).length
      await this.kv.put(PENDING_PREFIX + rekey.conv, p)
      return true
    })
  }

  /**
   * The owner cancelled the group invite held for `cancel.conv` (a
   * `group-cancel`): the held invite, if it is that owner's and of that
   * epoch or older, stays listed but flagged, and acceptPending refuses it.
   */
  cancelHeld (sender, cancel) {
    return this._serial(cancel.conv, async () => {
      const p = await this.kv.get(PENDING_PREFIX + cancel.conv)
      if (!p || p.kind !== 'group' || p.from !== sender || p.cancelled) return true
      if ((p.payload.epoch || 0) > cancel.epoch) return true // invited again since
      p.cancelled = true
      await this.kv.put(PENDING_PREFIX + cancel.conv, p)
      this.m.emit('invite-cancelled', { conversationId: cancel.conv, kind: 'group', from: sender })
      return true
    })
  }

  /** What the Requests list needs: [{ conversationId, kind, reason, from, name, at, cancelled }]. */
  async pending () {
    const out = []
    for (const id of (await this.kv.get(PENDING_KEY)) || []) {
      const p = await this.kv.get(PENDING_PREFIX + id)
      if (p) out.push({ conversationId: p.conversationId, kind: p.kind, reason: p.reason || 'deleted', from: p.from, name: p.name, at: p.at, cancelled: !!p.cancelled })
    }
    return out
  }

  /**
   * The user accepts a pending invite: the conversation opens as new, without
   * asking the app's acceptInvite again, and only now replies to the sender.
   */
  accept (conversationId) {
    const id = String(conversationId || '')
    return this._serial(id, async () => {
      const p = await this.kv.get(PENDING_PREFIX + id)
      if (!p) throw new Error('v3: no pending invite for ' + id)
      if (p.cancelled) throw Object.assign(new Error('v3: invite cancelled'), { code: 'invite-cancelled' })
      await this.revive(id)
      await this._dropPending(id)
      await this.m._onInvite({ sender: p.from, payload: p.payload }, { ask: false })
      return id
    })
  }

  decline (conversationId) {
    const id = String(conversationId || '')
    return this._serial(id, () => this._dropPending(id))
  }

  /**
   * The user starts a deleted DM again (startDirect): it is no longer
   * deleted. Resolves with the invite held for it, if one was, so its core
   * binding isn't lost.
   */
  reopen (id) {
    return this._serial(id, async () => {
      const p = await this.kv.get(PENDING_PREFIX + id)
      await this.revive(id)
      await this._dropPending(id)
      return p ? { sender: p.from, payload: p.payload } : null
    })
  }

  /** The user starts or accepts the conversation again: it is no longer deleted. */
  async revive (id) {
    this.gone.delete(id)
    await this.kv.del(DELETED_PREFIX + id)
  }

  async _dropPending (id) {
    const ids = (await this.kv.get(PENDING_KEY)) || []
    if (!ids.includes(id)) return false
    await this.kv.del(PENDING_PREFIX + id)
    await this.kv.put(PENDING_KEY, ids.filter(x => x !== id))
    return true
  }

  _serial (id, fn) {
    const prev = this._serials.get(id) || Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this._serials.set(id, next)
    return next.finally(() => { if (this._serials.get(id) === next) this._serials.delete(id) })
  }
}

module.exports = { Deletion, DELETED_PREFIX, DELETING_KEY, PENDING_PREFIX, PENDING_KEY, MAX_REQUESTS, MAX_REQUEST_BYTES }
