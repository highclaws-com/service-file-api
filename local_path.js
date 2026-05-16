// Local filesystem access is only for internal workflows that cannot use WebDAV
// directly yet, such as HLS transcoding and WOPI document editing.
const fs = require('fs/promises');
const path = require('path');

function createPathResolver(root) {
  if (!root) throw new Error('ROOT is required');
  const safeRoot = path.resolve(root);

  return async function resolveSafePath(userPath = '/') {
    if (userPath.includes('\0')) throw new Error('Invalid path: null byte detected');

    const safePath = path.resolve(safeRoot, userPath.replace(/^\//, ''));
    if (safePath !== safeRoot && !safePath.startsWith(safeRoot + path.sep)) {
      throw new Error('Invalid path');
    }

    try {
      const realPath = await fs.realpath(safePath);
      if (realPath !== safeRoot && !realPath.startsWith(safeRoot + path.sep)) {
        throw new Error('Invalid path: symlink escape detected');
      }
      return realPath;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const parentDir = path.dirname(safePath);
      const realParent = await fs.realpath(parentDir);
      if (realParent !== safeRoot && !realParent.startsWith(safeRoot + path.sep)) {
        throw new Error('Invalid path: symlink escape detected');
      }
      return path.join(realParent, path.basename(safePath));
    }
  };
}

module.exports = { createPathResolver };
