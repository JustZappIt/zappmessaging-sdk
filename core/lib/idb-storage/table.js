/**
 * In-memory pieces of the IndexedDB backend: the ordered key index (Table)
 * and the plaintext value cache (ValueCache).
 */

const BULK = 64

function lowerBound (arr, x) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] < x) lo = mid + 1
    else hi = mid
  }
  return lo
}

function upperBound (arr, x) {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (arr[mid] <= x) lo = mid + 1
    else hi = mid
  }
  return lo
}

class Table {
  constructor (keys = [], map = new Map()) {
    this.keys = keys // sorted hex storage keys
    this.map = map // hex storage key -> hex record id
    this.frozen = false // shared with a snapshot: copy before changing
  }

  clone () {
    return new Table(this.keys.slice(), new Map(this.map))
  }

  /** [lo, hi) indices of keys inside the bounds (hex strings; '' or null = unbounded). */
  range ({ gt = null, gte = null, lt = null, lte = null }) {
    const keys = this.keys
    let lo = 0
    let hi = keys.length
    if (gte) lo = Math.max(lo, lowerBound(keys, gte))
    if (gt) lo = Math.max(lo, upperBound(keys, gt))
    if (lt) hi = Math.min(hi, lowerBound(keys, lt))
    if (lte) hi = Math.min(hi, upperBound(keys, lte))
    return [lo, Math.max(lo, hi)]
  }

  remove (dels) {
    if (dels.length > BULK) {
      const gone = new Set(dels)
      this.keys = this.keys.filter((k) => !gone.has(k))
    } else {
      for (const k of dels) {
        const i = lowerBound(this.keys, k)
        if (this.keys[i] === k) this.keys.splice(i, 1)
      }
    }
    for (const k of dels) this.map.delete(k)
  }

  insert (puts) {
    const fresh = []
    for (const [k, rid] of puts) {
      if (!this.map.has(k)) fresh.push(k)
      this.map.set(k, rid)
    }
    if (fresh.length > BULK) {
      fresh.sort()
      const merged = new Array(this.keys.length + fresh.length)
      let i = 0
      let j = 0
      let n = 0
      while (i < this.keys.length || j < fresh.length) {
        if (j >= fresh.length || (i < this.keys.length && this.keys[i] < fresh[j])) merged[n++] = this.keys[i++]
        else merged[n++] = fresh[j++]
      }
      this.keys = merged
    } else {
      for (const k of fresh) this.keys.splice(lowerBound(this.keys, k), 0, k)
    }
  }
}

/** Plaintext value cache by record id; evicted and removed values are zeroed. */
class ValueCache {
  constructor (maxBytes) {
    this.max = maxBytes
    this.map = new Map()
    this.bytes = 0
  }

  get (rid) {
    const v = this.map.get(rid)
    if (v === undefined) return undefined
    this.map.delete(rid)
    this.map.set(rid, v)
    return v
  }

  set (rid, value) {
    if (value.byteLength > this.max) return
    this.delete(rid)
    this.map.set(rid, value)
    this.bytes += value.byteLength
    while (this.bytes > this.max) {
      const [oldest] = this.map.keys()
      this.delete(oldest)
    }
  }

  delete (rid) {
    const v = this.map.get(rid)
    if (v === undefined) return
    this.map.delete(rid)
    this.bytes -= v.byteLength
    v.fill(0)
  }

  clear () {
    for (const v of this.map.values()) v.fill(0)
    this.map.clear()
    this.bytes = 0
  }
}

module.exports = { Table, ValueCache }
