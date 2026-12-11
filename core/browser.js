'use strict'

/**
 * The browser entry point (v4 M5): what zapp-web's chat worker (W8) imports.
 * The phone worklets start at core/index.js and never reach this file or
 * anything under lib/browser/ (core/tests/v3-isolation.test.js).
 *
 * Bundle it with the aliases in core/browser-aliases.js (sodium-universal,
 * rocksdb-native, device-file, udx-native, fs, path).
 *
 * Exports:
 * - createWebMessenger: the v3 Messenger on the browser seams (web-messenger.js),
 *   with deleteConversation (also on web.messenger, with pendingInvites,
 *   acceptPending and declinePending for invites to deleted conversations)
 * - the seams one by one, for W8 to compose or test with:
 *   relaySwarmFactory / RelaySwarm   DHT/swarm over the relay
 *   RelayLinks                       a reconnecting relay link source (W7's RelayConnection has the same shape)
 *   relayBlindPeer                   blind-peer links over the relay, hold/ack over HTTP
 *   corePost / jsonCall / HttpError  the route-classed HTTP seam
 *   IdbStorage / IdbKV / retention   sealed IndexedDB storage (M6) and its retention hooks
 * - ImportSession / ImportSessionError: the one-time, receive-only v2 import
 *   session (M10b, lib/v2-import/), for W16's "Bring back chats"
 * - v3: the whole protocol module (Messenger, OnlineSet, kdf, wire, ...)
 */

const { createWebMessenger, DEFAULT_DB } = require('./lib/browser/web-messenger')
const { relaySwarmFactory, RelaySwarm } = require('./lib/browser/relay-swarm')
const { RelayLinks } = require('./lib/browser/relay-links')
const { relayBlindPeer } = require('./lib/browser/blind-peer-link')
const { corePost, jsonCall, HttpError, ROUTE_CLASSES, LINK_ROUTE_CLASSES } = require('./lib/browser/http')
const { IdbKV } = require('./lib/browser/idb-kv')
const IdbStorage = require('./lib/idb-storage')
const retention = require('./lib/idb-storage/retention')
const v3 = require('./lib/v3')
const { ImportSession, ImportSessionError } = require('./lib/v2-import/session')

module.exports = {
  createWebMessenger,
  DEFAULT_DB,
  relaySwarmFactory,
  RelaySwarm,
  RelayLinks,
  relayBlindPeer,
  corePost,
  jsonCall,
  HttpError,
  ROUTE_CLASSES,
  LINK_ROUTE_CLASSES,
  IdbStorage,
  IdbKV,
  retention,
  ImportSession,
  ImportSessionError,
  v3
}
