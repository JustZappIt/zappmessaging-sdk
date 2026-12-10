'use strict'

/**
 * Browser stand-in for device-file, the lock file hypercore-storage takes for
 * a directory-backed Corestore. The browser store is always IdbStorage, which
 * takes its own Web Lock, so this is only ever required, never constructed.
 */
module.exports = class DeviceFile {
  constructor () {
    throw new Error('device-file is not available in a browser: use IdbStorage')
  }
}
