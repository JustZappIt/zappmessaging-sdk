'use strict'

/**
 * Browser stand-in for `fs`. hypercore-storage requires it at load time and,
 * with an IdbStorage backend, touches it only for its crash-recovery marker
 * file: it stats `<db.path>/RECOVERING` on open (absent here, so no recovery
 * runs) and writes it after certain storage errors (a no-op here; IdbStorage
 * reports its errors through `onerror`). Nothing else on the browser path
 * uses fs. Reads fail; writes do nothing.
 */

function missing (path) {
  const err = new Error('ENOENT: no file system in a browser: ' + path)
  err.code = 'ENOENT'
  return err
}

module.exports = {
  existsSync: () => false,
  statSync: (p) => { throw missing(p) },
  readFileSync: (p) => { throw missing(p) },
  readdirSync: () => [],
  writeFileSync: () => {},
  unlinkSync: () => {},
  mkdirSync: () => {},
  renameSync: () => {},
  promises: {
    stat: async (p) => { throw missing(p) },
    readFile: async (p) => { throw missing(p) },
    unlink: async () => {}
  }
}
