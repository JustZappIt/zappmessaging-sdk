'use strict'

/**
 * Browser stand-in for udx-native. Browsers have no UDP: the browser path
 * never constructs a HyperDHT node, it reaches the DHT through the relay
 * (@zapp/dht-relay). Hyperswarm and blind-peering still require hyperdht at
 * load time, which requires this; nothing may construct it.
 */
class UDX {
  constructor () {
    throw new Error('udx-native is not available in a browser: use the relay')
  }

  static isIPv4 (host) {
    return typeof host === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  }

  static isIPv6 (host) {
    return typeof host === 'string' && host.includes(':')
  }

  static isIP (host) {
    return UDX.isIPv4(host) ? 4 : UDX.isIPv6(host) ? 6 : 0
  }
}

module.exports = UDX
