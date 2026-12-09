/**
 * Stand-in for device-file (hypercore-storage's CORESTORE lock file), for the
 * test that loads Corestore with no native storage modules, as a browser
 * bundle will. It is only constructed for a directory-backed store, never
 * for IdbStorage, so it only has to exist.
 */
module.exports = class DeviceFile {
  constructor () {
    throw new Error('device-file is not available here')
  }
}
