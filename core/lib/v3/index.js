'use strict'

/**
 * Protocol v3 (web clients). Not loaded by the phone worklet: core/index.js
 * never requires this directory, so v2 behaviour and the phone bundles are
 * unchanged by it.
 */

module.exports = {
  ...require('./messenger'),
  kdf: require('./kdf'),
  topics: require('./topics'),
  hello: require('./hello'),
  claims: require('./claims'),
  records: require('./records'),
  invites: require('./invites'),
  linkWire: require('./link-wire'),
  mailbox: require('./mailbox'),
  wire: require('./wire'),
  hold: require('./hold'),
  ackTokens: require('./ack-tokens'),
  ...require('./conversation-state'),
  ...require('./presence-view'),
  ...require('./neighbours'),
  ...require('./session'),
  ...require('./core-sync'),
  ...require('./push-caps'),
  ...require('./push-client'),
  pushToken: require('./push-token'),
  ...require('./blind-peer-client'),
  ...require('./ack-queue'),
  ...require('./delivery'),
  ...require('./catch-up'),
  ...require('./group-admin'),
  ...require('./links'),
  ...require('./memory-kv'),
  ...require('./online'),
  media: require('./media'),
  ...require('./media-manager'),
  history: require('./history'),
  historyMatch: require('./history-match'),
  HistoryRecovery: require('./history-recovery').HistoryRecovery,
  fetchListing: require('./history-recovery').fetchListing
}

// swarm-factory.js (Hyperswarm on a shared HyperDHT) is required directly by
// Node and Bare callers. It is kept out of this entry point so the browser
// build doesn't pull in Hyperswarm's native transport; browsers use
// core/browser.js (M5), whose swarms reach the DHT through the relay.
