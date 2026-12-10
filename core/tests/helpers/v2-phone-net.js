'use strict'

/**
 * Local v2 phones for M10b's tests, in a child process (the test process
 * resolves modules the browser way, browser-env.js, so it can't run UDP):
 *
 * - a local HyperDHT testnet and a WebSocket relay built from the
 *   zapp-dht-relay fork, all on 127.0.0.1, as browser-net.js. The relay's
 *   DHT node is instrumented: every announce, listen and lookup a relay
 *   client asks for is recorded, so a test can show the session only looked
 *   topics up;
 * - the real invite mailbox (server/invite-mailbox.js) on a loopback port;
 * - phones made of the shipped phone code: P2PManager on a real Hyperswarm
 *   (this testnet) and IPCHandler (group links, invites), with stubs only
 *   where the host app or the disk would be: the chat store, the Hypercore
 *   manager's core keys, and the host's HTTPS stack (the phones' mailbox
 *   transport hands its JSON to the host, which here is fetch()).
 *
 * Every JSON frame a phone receives is recorded by sender, and every byte
 * of every connection too, so a test can show the session sent nothing but
 * pongs. The relay also records whom its clients connect to. Nothing touches the public DHT or a live
 * server.
 *
 * Driven over the child IPC channel: start() returns { url, mailbox, call(cmd, args), stop() }.
 */

const path = require('path')

const PLACEHOLDER = 'https://mailbox.zapp.test'

async function main () {
  // Before any core module loads: the phones' config reads the mailbox URL
  // from Bare.argv, and IPCHandler wants a Bare.IPC. Modules that see a Bare
  // global hook its exit event: hand that to Node's.
  globalThis.Bare = {
    argv: ['--invite-mailbox-url=' + PLACEHOLDER],
    IPC: { on () {} },
    on: (event, fn) => { process.on(event, fn); return globalThis.Bare },
    off: (event, fn) => { process.off(event, fn); return globalThis.Bare }
  }
  require('./node-compat')
  const fs = require('fs')
  const os = require('os')
  const EventEmitter = require('events')
  const b4a = require('b4a')
  const crypto = require('hypercore-crypto')
  const Hyperswarm = require('hyperswarm')
  const PhoneDHT = require(require.resolve('hyperdht', { paths: [path.dirname(require.resolve('hyperswarm'))] }))
  const { WebSocketServer } = require('ws')
  const FORK = path.dirname(require.resolve('@zapp/dht-relay'))
  const createTestnet = require(require.resolve('hyperdht/testnet', { paths: [FORK] }))
  const DHT = require(require.resolve('hyperdht', { paths: [FORK] }))
  const { relay } = require('@zapp/dht-relay')
  const RelayStream = require('@zapp/dht-relay/ws')
  const { P2PManager } = require('../../lib/p2p-manager')
  const { IPCHandler } = require('../../lib/ipc-handler')
  const { GroupLinkStore } = require('../../lib/group-link-store')
  const { ChatStore } = require('../../lib/chat-store')
  const { HypercoreManager } = require('../../lib/hypercore-manager')
  const { deriveGroupChatTopic, deriveDirectChatTopic } = require('../../lib/rooms')
  const { attachInviteMailbox } = require('../../../server/invite-mailbox')

  const hex = b => b4a.toString(b, 'hex')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-m10b-phones-'))

  const testnet = await createTestnet(3, { host: '127.0.0.1' })
  const dht = new DHT({ bootstrap: testnet.bootstrap, host: '127.0.0.1' })
  await dht.ready()
  const relayed = { announces: 0, listens: 0, unannounces: 0, lookups: [], connects: [] }
  const wrap = (name, fn) => {
    const original = dht[name].bind(dht)
    dht[name] = (...args) => { fn(...args); return original(...args) }
  }
  wrap('announce', () => { relayed.announces++ })
  wrap('lookup', (topic) => { relayed.lookups.push(hex(topic)) })
  wrap('createServer', () => { relayed.listens++ })
  wrap('lookupAndUnannounce', () => { relayed.unannounces++ })
  wrap('connect', (publicKey) => { relayed.connects.push(hex(publicKey)) })

  const sockets = new Set()
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  wss.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const stream = new RelayStream(false, socket)
    stream.on('error', () => {})
    relay(dht, stream)
  })
  await new Promise(resolve => wss.once('listening', resolve))

  const mailbox = attachInviteMailbox({ swarm: new EventEmitter() }, {
    directory: path.join(tmp, 'mailbox'), timers: false, corsOrigins: ['https://app.example'], log: () => {}
  })
  const mailboxAddress = await mailbox.listenHttp(0, '127.0.0.1')
  const mailboxBase = 'http://127.0.0.1:' + mailboxAddress.port

  const phones = new Map()

  /**
   * A phone: the shipped P2PManager, IPCHandler, ChatStore and
   * HypercoreManager, each on its own directory, wired as core/index.js
   * wires them. The host's HTTPS stack is fetch(); everything else the host
   * would do is not needed here.
   */
  async function phone ({ name, seed }) {
    const keyPair = crypto.keyPair(b4a.alloc(32, seed))
    const self = hex(keyPair.publicKey)
    const dir = path.join(tmp, name)
    const store = new ChatStore()
    store.storagePath = path.join(dir, 'chats')
    store.ensureStorageDir()
    store.conversations.clear()
    store.leftConversations.clear()
    const cores = new HypercoreManager({ dataDir: dir })
    cores.setKeyContext({ getIdentityKeyPair: () => keyPair, getConversation: id => store.conversations.get(id) || null })
    await cores.initialize()
    const received = [] // { from, type, id } for every JSON frame
    const wire = new Map() // from -> every byte that peer wrote on the connection, decrypted
    let handler = null
    const p2p = new P2PManager({
      // The phone's own Hyperswarm, on loopback (o.relayThrough, the
      // production blind peer, is left out: it isn't on this testnet).
      createSwarm: (o) => new Hyperswarm({ keyPair: o.keyPair, dht: new PhoneDHT({ bootstrap: testnet.bootstrap, host: '127.0.0.1', keyPair: o.keyPair }) }),
      hypercoreManager: cores,
      displayName: () => name,
      deliverInvite: async (invite, sender) => handler ? handler.deliverMailboxInvite(invite, sender) : false,
      // The host's HTTPS stack (Swift/Kotlin in the apps): answers through completePlatformHttpRequest.
      platformHttp: ({ requestId, url, body }) => {
        fetch(url.replace(PLACEHOLDER, mailboxBase), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
          .then(async res => {
            if (!res.ok) throw new Error('mailbox HTTP ' + res.status)
            p2p.completePlatformHttpRequest({ requestId, success: true, response: await res.json() })
          })
          .catch(err => p2p.completePlatformHttpRequest({ requestId, success: false, error: err.message }))
        return true
      },
      resolveGroupTopic: topic => store.conversationForGroupTopic(topic),
      getConversation: id => !store.hasLeftConversation(id) && store.conversations.get(id),
      isParticipant: (id, peer) => store.isPeerAuthorized(id, peer)
    })
    const handleConnection = p2p.handleConnection.bind(p2p)
    p2p.handleConnection = (socket, info) => {
      if (process.env.M10B_DEBUG) {
        console.error('[' + name + '] connection from ' + hex(info.publicKey).slice(0, 8))
        socket.on('close', () => console.error('[' + name + '] closed ' + hex(info.publicKey).slice(0, 8)))
        socket.on('error', (e) => console.error('[' + name + '] error ' + e.message))
      }
      const from = hex(info.publicKey)
      socket.on('data', (data) => { wire.set(from, b4a.concat([wire.get(from) || b4a.alloc(0), data])) })
      handleConnection(socket, info)
      const framed = p2p.framedSockets && p2p.framedSockets.get(socket)
      if (!framed || typeof framed.onMessage !== 'function') return
      const onMessage = framed.onMessage
      framed.onMessage = (message) => {
        received.push({ from, type: message && message.type ? String(message.type) : 'message', id: message && message.id })
        return onMessage(message)
      }
    }
    handler = new IPCHandler({
      identity: { keyPair, publicKeyHex: self, displayName: name },
      chatStore: store,
      contactStore: { async getContact () { return null }, async clearAll () {} },
      p2pManager: p2p,
      hypercoreManager: cores,
      groupLinkStore: new GroupLinkStore({ filePath: path.join(dir, 'links.json') })
    })
    handler.pushEvent = () => {}
    process.stdin.removeAllListeners('data')
    process.stdin.pause()
    await p2p.start(keyPair)
    phones.set(name, { name, keyPair, self, p2p, handler, store, cores, received, wire })
    return { publicKey: self }
  }

  const get = (name) => {
    const p = phones.get(name)
    if (!p) throw new Error('no phone ' + name)
    return p
  }

  const commands = {
    phone,
    /** conversation.create, as the app calls it: a DM or a group (announced, invites sent). */
    async create ({ name, type, participants, displayName }) {
      const p = get(name)
      const { conversation } = await p.handler.routeMessage('conversation.create', { type, participants, displayName })
      return {
        conversationId: conversation.id,
        topic: type === 'group' ? hex(deriveGroupChatTopic(conversation.groupId)) : hex(deriveDirectChatTopic(p.self, participants[0])),
        groupId: conversation.groupId || null
      }
    },
    /** message.send, as the app calls it. */
    async send ({ name, conversationId, content }) {
      const out = await get(name).handler.routeMessage('message.send', { conversationId, content, contentType: 'text/plain' })
      return { id: out.message.id, sent: out.sent }
    },
    async coreKey ({ name, conversationId }) {
      return { key: get(name).cores.getLocalCoreKey(conversationId) || null }
    },
    async link ({ name, conversationId, expiresAt }) {
      const options = { conversationId, approval: 'auto' }
      if (expiresAt !== undefined) options.expiresAt = expiresAt
      const out = await get(name).handler.routeMessage('group_link.enable', options)
      return { link: out.link }
    },
    async participants ({ name, conversationId }) {
      const conv = get(name).store.conversations.get(conversationId)
      return { participants: conv ? conv.participantIds : null }
    },
    /** The owner's link mailboxes, drained now (phones do it on every own drain). */
    async drainOwner ({ name }) {
      return { handled: await get(name).handler.groupLinks.drainOwnerMailboxes() }
    },
    async drainOwn ({ name }) {
      return { delivered: await get(name).p2p._drainInviteMailboxes() }
    },
    async received ({ name, from = null }) {
      return { frames: get(name).received.filter(r => !from || r.from === from) }
    },
    /** Every byte `from` wrote to this phone, as hex (any frame type, not only JSON). */
    async wire ({ name, from }) {
      return { bytes: hex(get(name).wire.get(from) || b4a.alloc(0)) }
    },
    /** The phone's 45 s heartbeat, now: a ping on every connection. */
    async heartbeat ({ name }) {
      get(name).p2p._runHeartbeat()
      return {}
    },
    async pending ({ name, conversationId }) {
      return { pending: (get(name).p2p.pendingMessages.get(conversationId) || []).length }
    },
    async connected ({ name, peer }) {
      return { connected: (get(name).p2p.allPeerConnections.get(peer) || []).length > 0 }
    },
    /** The app closed: the swarm goes, the disk stays. */
    async close ({ name }) {
      const p = get(name)
      p.handler.groupLinks.close()
      await p.p2p.stop().catch(() => {})
      await p.cores.close().catch(() => {})
      phones.delete(name)
      return {}
    },
    async relayed () {
      return { ...relayed, lookups: [...relayed.lookups], connects: [...relayed.connects], clients: sockets.size }
    }
  }

  let stopping = false
  async function stop () {
    if (stopping) return
    stopping = true
    for (const name of [...phones.keys()]) await commands.close({ name }).catch(() => {})
    for (const s of sockets) s.terminate()
    await new Promise(resolve => wss.close(resolve))
    await mailbox.close().catch(() => {})
    await dht.destroy().catch(() => {})
    await testnet.destroy().catch(() => {})
    fs.rmSync(tmp, { recursive: true, force: true })
    process.exit(0)
  }

  process.on('message', async ({ id, cmd, args }) => {
    if (cmd === 'stop') return stop()
    try {
      process.send({ id, result: await commands[cmd](args || {}) })
    } catch (err) {
      process.send({ id, error: (err && err.stack) || String(err) })
    }
  })
  process.on('disconnect', stop)
  process.on('SIGTERM', stop)
  process.send({ ready: { url: 'ws://127.0.0.1:' + wss.address().port, mailbox: mailboxBase } })
}

/** Fork the network; resolves once it is listening. Always call stop(). */
function start ({ timeoutMs = 30000 } = {}) {
  const { fork } = require('child_process')
  const child = fork(__filename, ['--child'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: [] })
  const waiting = new Map()
  let next = 0
  const exited = new Promise(resolve => child.once('exit', resolve))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('v2-phone-net: not ready')) }, timeoutMs)
    child.on('message', (msg) => {
      if (msg.ready) {
        clearTimeout(timer)
        resolve({
          url: msg.ready.url,
          mailbox: msg.ready.mailbox,
          call (cmd, args = {}, { timeout = 30000 } = {}) {
            const id = ++next
            return new Promise((resolve, reject) => {
              const t = setTimeout(() => { waiting.delete(id); reject(new Error('v2-phone-net: ' + cmd + ' timed out')) }, timeout)
              waiting.set(id, { resolve: (v) => { clearTimeout(t); resolve(v) }, reject: (e) => { clearTimeout(t); reject(e) } })
              child.send({ id, cmd, args })
            })
          },
          async stop () {
            if (child.connected) child.send({ cmd: 'stop' })
            const kill = setTimeout(() => child.kill('SIGKILL'), 10000)
            await exited
            clearTimeout(kill)
          }
        })
        return
      }
      const w = waiting.get(msg.id)
      if (!w) return
      waiting.delete(msg.id)
      if (msg.error) w.reject(new Error(msg.error))
      else w.resolve(msg.result)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      for (const w of waiting.values()) w.reject(new Error('v2-phone-net exited ' + code))
      reject(new Error('v2-phone-net exited ' + code))
    })
  })
}

if (process.argv.includes('--child')) main().catch((err) => { console.error(err); process.exit(1) })

module.exports = { start }
