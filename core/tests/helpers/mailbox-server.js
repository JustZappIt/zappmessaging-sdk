'use strict'

/**
 * The real invite mailbox (server/invite-mailbox.js) in-process: its store in
 * a temporary directory, its HTTP listener on an ephemeral loopback port, and
 * a fake swarm whose 'connection' events carry real Noise streams from
 * blind-peer-net's in-memory network (for the phones' Protomux path).
 *
 *   post(path, body, { origin, source })  real HTTP; source sets x-forwarded-for
 *   request                               W7's transport.request shape, for M5's seam
 *   clock.offset                          moves the mailbox's clock
 *   restart()                             closes it and opens the same directory again
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')
const crypto = require('hypercore-crypto')
const { attachInviteMailbox } = require('../../../server/invite-mailbox')
const { Network } = require('./blind-peer-net')

const ORIGIN = 'https://app.example'

async function startMailbox (t, opts = {}) {
  const dir = opts.dir || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zapp-mailbox-v3-')), 'mailbox')
  const clock = { offset: 0, now: () => Date.now() + clock.offset }
  const network = new Network()
  const keyPair = crypto.keyPair()
  const swarm = new EventEmitter()
  network.serve(keyPair, conn => swarm.emit('connection', conn))
  const lines = []
  const env = { dir, clock, network, keyPair, lines, mailbox: null, base: null }

  async function open () {
    env.mailbox = attachInviteMailbox({ swarm }, {
      powBits: 4,
      corsOrigins: [ORIGIN],
      timers: false,
      ...opts.config,
      directory: dir,
      now: () => clock.now(),
      log: line => lines.push(line)
    })
    const address = await env.mailbox.listenHttp(0, '127.0.0.1')
    env.base = 'http://127.0.0.1:' + address.port
  }

  env.restart = async () => {
    await env.mailbox.close()
    await open()
  }

  env.post = async (route, body, { origin, source, method = 'POST', raw } = {}) => {
    const headers = { 'content-type': 'application/json' }
    if (origin) headers.origin = origin
    if (source) headers['x-forwarded-for'] = source
    const res = await fetch(env.base + route, {
      method,
      headers,
      body: method === 'POST' ? (raw !== undefined ? raw : JSON.stringify(body)) : undefined
    })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch (_) {}
    return { status: res.status, headers: res.headers, json }
  }

  /** W7's transport.request: one route-classed call, answered with bytes. */
  env.request = async ({ cls, path: route, method, headers, body }) => {
    env.calls.push({ cls, path: route })
    const res = await fetch(env.base + route, { method, headers: { ...headers, origin: ORIGIN }, body })
    return { status: res.status, headers: [...res.headers], body: new Uint8Array(await res.arrayBuffer()) }
  }
  env.calls = []

  await open()
  t.after(async () => {
    await env.mailbox.close()
    network.destroy()
    fs.rmSync(path.dirname(dir), { recursive: true, force: true })
  })
  return env
}

module.exports = { startMailbox, ORIGIN }
