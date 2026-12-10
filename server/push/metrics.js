'use strict'

/**
 * Aggregate counters only (plan i, audit minor 8): counts and gauges, never an
 * IP, endpoint, token, key or per-request time. Names are fixed strings from
 * this directory's code, so the set of keys is bounded.
 */
class Metrics {
  constructor () {
    this.counters = Object.create(null)
    this.gauges = Object.create(null)
  }

  inc (name, by = 1) {
    this.counters[name] = (this.counters[name] || 0) + by
  }

  set (name, value) {
    this.gauges[name] = value
  }

  get (name) {
    return this.counters[name] || this.gauges[name] || 0
  }

  snapshot () {
    return { counters: { ...this.counters }, gauges: { ...this.gauges } }
  }
}

module.exports = { Metrics }
