'use strict'

/**
 * Push capabilities (plan e).
 *
 * Push is sender-triggered with opaque per-conversation tokens. Each member
 * is the issuer of the tokens it hands out: it registers its own push
 * subscription with the push server and gets back one opaque token per
 * (conversation, member it hands the token to). A sender who finds a member
 * absent pings that member's token; the push server maps it to a
 * subscription without learning who is who.
 *
 * This module only keeps the books: which token we gave whom (so a removed
 * member's token can be revoked) and which tokens others gave us. Minting and
 * revoking tokens at the push server is P1, through the injected `issue` and
 * `revoke`. Without them no capabilities are sent at all.
 */

const b4a = require('b4a')
const { MAX_TOKEN_BYTES } = require('./wire')

const KEY_PREFIX = 'v3/push/'

class PushCaps {
  /**
   * @param {Object} o
   * @param {Object} o.kv async key-value store
   * @param {(o: {conversationId: string, member: string}) => Promise<{token: Buffer, expiresAt: number}|null>} [o.issue]
   * @param {(token: Buffer) => Promise<void>} [o.revoke]
   * @param {(token: Buffer) => boolean} [o.valid] false: issue a fresh one (P1: re-subscribed, or half its life gone)
   * @param {() => number} [o.now]
   * @param {(conversationId: string) => boolean} [o.gone] true for a deleted conversation: nothing of it is kept
   */
  constructor ({ kv, issue = null, revoke = null, valid = null, now = Date.now, gone = () => false }) {
    this.kv = kv
    this.issue = issue
    this.revoke = revoke
    this.valid = typeof valid === 'function' ? valid : null
    this.now = now
    this.gone = gone
    this._books = new Map() // conversation id -> Promise<{ issued: {member: cap}, received: {issuer: cap} }>
  }

  get enabled () {
    return typeof this.issue === 'function'
  }

  /**
   * One book object per conversation, however many callers load it at once:
   * two loads racing (our capFor and a member's pushCap frame) each made
   * their own, and the later one dropped the other's write.
   */
  _book (conversationId) {
    let book = this._books.get(conversationId)
    if (!book) {
      book = this.kv.get(KEY_PREFIX + conversationId).then(saved => saved || { issued: {}, received: {} })
      this._books.set(conversationId, book)
      book.catch(() => { if (this._books.get(conversationId) === book) this._books.delete(conversationId) })
    }
    return book
  }

  async _save (conversationId) {
    const book = this._books.get(conversationId)
    if (!book || this.gone(conversationId)) return // forgotten meanwhile
    await this.kv.put(KEY_PREFIX + conversationId, await book)
  }

  /** The capability to hand `member`, issuing one if we have none that is still valid. */
  async capFor (conversationId, member) {
    if (!this.enabled || this.gone(conversationId)) return null
    const book = await this._book(conversationId)
    const have = book.issued[member]
    if (have && have.expiresAt > this.now()) {
      const token = b4a.from(have.token, 'hex')
      if (!this.valid || this.valid(token)) return { token, expiresAt: have.expiresAt }
    }
    const cap = await this.issue({ conversationId, member })
    if (!cap || !b4a.isBuffer(cap.token) || cap.token.byteLength === 0 || cap.token.byteLength > MAX_TOKEN_BYTES) return null
    // The member still holds the token this replaces until it expires, so a
    // removal must revoke that one too: keep it as `prev`.
    const live = (c) => c && c.expiresAt > this.now()
    if (live(have) && live(have.prev) && typeof this.revoke === 'function') await this.revoke(b4a.from(have.prev.token, 'hex'))
    const entry = { token: b4a.toString(cap.token, 'hex'), expiresAt: cap.expiresAt }
    if (live(have)) entry.prev = { token: have.token, expiresAt: have.expiresAt }
    book.issued[member] = entry
    await this._save(conversationId)
    return cap
  }

  /** A member handed us a capability over the channel. */
  async receive (conversationId, issuer, { token, expiresAt }) {
    if (!b4a.isBuffer(token) || token.byteLength === 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= this.now()) return false
    const book = await this._book(conversationId)
    book.received[issuer] = { token: b4a.toString(token, 'hex'), expiresAt }
    await this._save(conversationId)
    return true
  }

  /** A member withdrew the capability it gave us. */
  async receiveRevoke (conversationId, issuer, { token }) {
    const book = await this._book(conversationId)
    const have = book.received[issuer]
    if (!have || have.token !== b4a.toString(token, 'hex')) return false
    delete book.received[issuer]
    await this._save(conversationId)
    return true
  }

  /**
   * `member` left or was removed: revoke the token we gave it, at the push
   * server, and forget what it gave us.
   */
  async memberRemoved (conversationId, member) {
    const book = await this._book(conversationId)
    const issued = book.issued[member]
    delete book.issued[member]
    delete book.received[member]
    await this._save(conversationId)
    if (issued && typeof this.revoke === 'function') {
      await this.revoke(b4a.from(issued.token, 'hex'))
      if (issued.prev && issued.prev.expiresAt > this.now()) await this.revoke(b4a.from(issued.prev.token, 'hex'))
    }
    return !!issued
  }

  /**
   * The conversation was deleted, or we were removed from it: revoke every
   * token we gave its members (the current one and the one it replaced), and
   * forget the book. A revocation that fails is left to the token's expiry.
   */
  async forget (conversationId) {
    const book = await (this._books.get(conversationId) || this.kv.get(KEY_PREFIX + conversationId))
    if (!book) return false
    if (typeof this.revoke === 'function') {
      for (const cap of Object.values(book.issued)) {
        for (const c of [cap, cap.prev]) {
          if (!c || c.expiresAt <= this.now()) continue
          const token = b4a.from(c.token, 'hex')
          await Promise.resolve().then(() => this.revoke(token)).catch(() => {})
        }
      }
    }
    this._books.delete(conversationId)
    await this.kv.del(KEY_PREFIX + conversationId)
    return true
  }

  /** Unexpired tokens others gave us in this conversation: { issuer: token }. */
  async tokens (conversationId) {
    const book = await this._book(conversationId)
    const out = {}
    for (const [issuer, cap] of Object.entries(book.received)) {
      if (cap.expiresAt > this.now()) out[issuer] = b4a.from(cap.token, 'hex')
    }
    return out
  }
}

module.exports = { PushCaps }
