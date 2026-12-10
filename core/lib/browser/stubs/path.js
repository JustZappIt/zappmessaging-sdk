'use strict'

/**
 * Browser stand-in for `path`: the POSIX subset hypercore-storage uses (join,
 * dirname) with Node's normalisation of `.` and `..`, so `join('idb:x', '..')`
 * is '.' as under Node.
 */

function normalize (p) {
  if (p === '') return '.'
  const absolute = p.startsWith('/')
  const out = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!absolute) out.push('..')
      continue
    }
    out.push(part)
  }
  const joined = out.join('/')
  return absolute ? '/' + joined : (joined || '.')
}

function join (...parts) {
  return normalize(parts.filter((x) => typeof x === 'string' && x !== '').join('/'))
}

function dirname (p) {
  const n = normalize(p)
  const i = n.lastIndexOf('/')
  if (i === -1) return '.'
  return i === 0 ? '/' : n.slice(0, i)
}

function basename (p) {
  const n = normalize(p)
  return n.slice(n.lastIndexOf('/') + 1)
}

const path = { sep: '/', delimiter: ':', normalize, join, resolve: join, dirname, basename }
path.posix = path
module.exports = path
