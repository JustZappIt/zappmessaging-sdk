'use strict'

const b4a = require('b4a')
const mb = require('../../lib/v3/mailbox')
const kdf = require('../../lib/v3/kdf')

/** A v3 mailbox server stand-in: hashed recipients, signed reads, sealed boxes. */
class FakeMailboxServer {
  constructor () {
    this.entries = new Map() // recipient tag hex -> [{ id, box }]
    this.deposits = [] // everything the server saw on put, for assertions
    this.nextId = 1
  }

  async post (route, body) {
    if (route === mb.PATHS.PUT) {
      if (body.v !== 3 || !/^[0-9a-f]{64}$/.test(body.to) || typeof body.box !== 'string') throw new Error('bad put')
      this.deposits.push(JSON.parse(JSON.stringify(body)))
      const list = this.entries.get(body.to) || []
      list.push({ id: String(this.nextId++), box: body.box })
      this.entries.set(body.to, list)
      return {}
    }
    if (!mb.verifyAuthRequest(body)) throw new Error('bad auth')
    const tag = b4a.toString(kdf.mailboxRecipientTag(body.identity), 'hex')
    const list = this.entries.get(tag) || []
    if (route === mb.PATHS.LIST) return { entries: list.slice(0, 50), more: list.length > 50 }
    if (route === mb.PATHS.ACK) {
      this.entries.set(tag, list.filter(e => !body.ids.includes(e.id)))
      return {}
    }
    throw new Error('unknown route ' + route)
  }

  transport () {
    return { post: (route, body) => this.post(route, body) }
  }
}

module.exports = { FakeMailboxServer }
