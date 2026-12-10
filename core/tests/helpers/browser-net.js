'use strict'

/**
 * The network for browser-path tests, in a child process (the test process
 * resolves modules the browser way, browser-env.js, so it can't run UDP):
 * a local HyperDHT testnet and a WebSocket relay built from the zapp-dht-relay
 * fork (`relay(dht, stream)`, its pinned hyperdht), all on 127.0.0.1. Nothing
 * touches the public DHT.
 *
 * With `blindPeer`, it also runs the v3 blind-peer stand-in (FakeBlindPeer,
 * the same checks as M8 will make) as the real one is reached: links over
 * the DHT (here: from browsers, through the relay) carrying blind-peering's
 * '@blind-peer/cores' add-core, and hold/ack over HTTP.
 *
 * Protocol on stdio, one line each:
 *   child → parent  READY {"url": "ws://127.0.0.1:<port>", "blindPeer"?: {"publicKey", "http"}}
 *   parent → child  drop      → closes every relay client at once (a lost link)
 *                   stats     → STATS {"clients": n, "open": n, "blind"?: {holds, acks, adds, refused, links, stored}}
 *   child → parent  DROPPED n | STATS {...}
 * The child exits when stdin closes or on SIGTERM.
 *
 * As a module: start({ blindPeer }) spawns it and returns
 * { url, blindPeer, drop(), stats(), stop() }.
 */

const path = require('path')

const FORK = path.dirname(require.resolve('@zapp/dht-relay'))

async function main () {
  const { WebSocketServer } = require('ws')
  const createTestnet = require(require.resolve('hyperdht/testnet', { paths: [FORK] }))
  const DHT = require(require.resolve('hyperdht', { paths: [FORK] }))
  const { relay } = require('@zapp/dht-relay')
  const RelayStream = require('@zapp/dht-relay/ws')

  const testnet = await createTestnet(3, { host: '127.0.0.1' })
  const dht = new DHT({ bootstrap: testnet.bootstrap, host: '127.0.0.1' })
  await dht.ready()
  const blind = process.argv.includes('--blind-peer') ? await startBlindPeer(DHT, testnet.bootstrap) : null

  const sockets = new Set()
  let clients = 0
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  wss.on('connection', (socket) => {
    clients++
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const stream = new RelayStream(false, socket)
    stream.on('error', () => {})
    relay(dht, stream)
  })
  await new Promise(resolve => wss.once('listening', resolve))

  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    for (const s of sockets) s.terminate()
    await new Promise(resolve => wss.close(resolve))
    if (blind) await blind.stop()
    await dht.destroy().catch(() => {})
    await testnet.destroy().catch(() => {})
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.stdin.on('end', stop)

  let buffered = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffered += chunk
    let i
    while ((i = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, i).trim()
      buffered = buffered.slice(i + 1)
      if (line === 'drop') {
        const n = sockets.size
        for (const s of sockets) s.terminate()
        process.stdout.write('DROPPED ' + n + '\n')
      } else if (line === 'stats') {
        const report = async () => ({ clients, open: sockets.size, blind: blind ? await blind.stats() : undefined })
        report().then((r) => process.stdout.write('STATS ' + JSON.stringify(r) + '\n'))
      }
    }
  })
  process.stdout.write('READY ' + JSON.stringify({ url: 'ws://127.0.0.1:' + wss.address().port, blindPeer: blind ? blind.info : undefined }) + '\n')
}

/** The blind-peer stand-in on its own DHT node, plus its HTTPS API as plain HTTP. */
async function startBlindPeer (DHT, bootstrap) {
  const http = require('http')
  const b4a = require('b4a')
  const { FakeBlindPeer } = require('./v3-blind-peer')
  const bp = new FakeBlindPeer()
  const node = new DHT({ bootstrap, host: '127.0.0.1' })
  const server = node.createServer((conn) => bp.serve(conn))
  await server.listen(bp.keyPair)

  const api = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      let status = 200
      let out
      try {
        out = await bp.post(req.url.slice(1), JSON.parse(body))
      } catch (err) {
        status = err.status || 500
        out = { error: err.message }
      }
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out || {}))
    })
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))

  return {
    info: { publicKey: b4a.toString(bp.keyPair.publicKey, 'hex'), http: 'http://127.0.0.1:' + api.address().port },
    async stats () {
      const stored = {}
      for (const hex of bp.cores.keys()) stored[hex] = await bp.storedBlocks(hex)
      return { holds: bp.log.holds.length, acks: bp.log.acks.length, adds: bp.log.adds.length, refused: bp.log.refused, links: bp.links.length, records: bp.records.size, stubs: bp.stubs.size, stored }
    },
    async stop () {
      api.close()
      await server.close().catch(() => {})
      await node.destroy().catch(() => {})
      await bp.close()
    }
  }
}

/** Spawn the network; resolves once it is listening. Always call stop(). */
function start ({ blindPeer = false, timeoutMs = 20000 } = {}) {
  const { spawn } = require('child_process')
  const args = [__filename].concat(blindPeer ? ['--blind-peer'] : [])
  const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const waiters = []
  let buffered = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffered += chunk
    let i
    while ((i = buffered.indexOf('\n')) !== -1) {
      const line = buffered.slice(0, i)
      buffered = buffered.slice(i + 1)
      const w = waiters.findIndex(x => line.startsWith(x.prefix))
      if (w !== -1) waiters.splice(w, 1)[0].resolve(line.slice(line.indexOf(' ') + 1))
    }
  })
  const expect = (prefix) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('browser-net: no ' + prefix)), timeoutMs)
    waiters.push({ prefix, resolve: (v) => { clearTimeout(timer); resolve(v) } })
  })
  const exited = new Promise(resolve => child.once('exit', resolve))
  return expect('READY').then((json) => ({
    url: JSON.parse(json).url,
    blindPeer: JSON.parse(json).blindPeer || null,
    async drop () {
      const reply = expect('DROPPED')
      child.stdin.write('drop\n')
      return Number(await reply)
    },
    async stats () {
      const reply = expect('STATS')
      child.stdin.write('stats\n')
      return JSON.parse(await reply)
    },
    async stop () {
      child.stdin.end()
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      await exited
      clearTimeout(timer)
    }
  }), (err) => {
    child.kill('SIGKILL')
    throw err
  })
}

if (require.main === module) main().catch((err) => { console.error(err); process.exit(1) })

module.exports = { start }
