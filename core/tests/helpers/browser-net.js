'use strict'

/**
 * The network for browser-path tests, in a child process (the test process
 * resolves modules the browser way, browser-env.js, so it can't run UDP):
 * a local HyperDHT testnet and a WebSocket relay built from the zapp-dht-relay
 * fork (`relay(dht, stream)`, its pinned hyperdht), all on 127.0.0.1. Nothing
 * touches the public DHT.
 *
 * Protocol on stdio, one line each:
 *   child → parent  READY {"url": "ws://127.0.0.1:<port>"}
 *   parent → child  drop      → closes every relay client at once (a lost link)
 *                   stats     → STATS {"clients": n, "open": n}
 *   child → parent  DROPPED n | STATS {...}
 * The child exits when stdin closes or on SIGTERM.
 *
 * As a module: start() spawns it and returns { url, drop(), stats(), stop() }.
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
        process.stdout.write('STATS ' + JSON.stringify({ clients, open: sockets.size }) + '\n')
      }
    }
  })
  process.stdout.write('READY ' + JSON.stringify({ url: 'ws://127.0.0.1:' + wss.address().port }) + '\n')
}

/** Spawn the network; resolves once it is listening. Always call stop(). */
function start ({ timeoutMs = 20000 } = {}) {
  const { spawn } = require('child_process')
  const child = spawn(process.execPath, [__filename], { stdio: ['pipe', 'pipe', 'inherit'] })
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
