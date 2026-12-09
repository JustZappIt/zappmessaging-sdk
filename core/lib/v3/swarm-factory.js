'use strict'

/**
 * Default `createSwarm` for Node and Bare: one Hyperswarm per session, all
 * sharing one HyperDHT node.
 *
 * Each session still has its own Noise key pair and its own topic, which is
 * what decision 3 asks of the network keys. What a shared DHT node does
 * share is the UDP socket, so DHT nodes see one address behind all of a
 * device's sessions; they see that on the direct route anyway (plan h).
 *
 * M5 replaces this in the browser with a factory that opens one relay
 * connection per session (plan h, F7: the relay then can't tie sessions
 * together by WebSocket).
 *
 * Hyperswarm destroys its DHT when it is destroyed, so each swarm gets a
 * view of the shared node whose `destroy` only detaches that swarm's
 * listeners.
 */

const Hyperswarm = require('hyperswarm')

function sharedDhtView (dht) {
  const listeners = []
  return new Proxy(dht, {
    get (target, prop) {
      if (prop === 'destroy') {
        return async () => {
          for (const [event, fn] of listeners.splice(0)) target.removeListener(event, fn)
        }
      }
      if (prop === 'on' || prop === 'addListener') {
        return (event, fn) => {
          listeners.push([event, fn])
          target.on(event, fn)
          return target
        }
      }
      const value = target[prop]
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}

/**
 * @param {Object} dht a HyperDHT node the caller owns and destroys
 * @param {Object} [opts] extra Hyperswarm options
 * @returns {(o: {keyPair, firewall}) => Hyperswarm}
 */
function sharedDhtSwarmFactory (dht, opts = {}) {
  return ({ keyPair, firewall }) => new Hyperswarm({ ...opts, keyPair, firewall, dht: sharedDhtView(dht) })
}

module.exports = { sharedDhtSwarmFactory, sharedDhtView }
