const express = require('express');
const cors = require('cors');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { createPathResolver } = require('./local_path');
const { registerHlsRoutes } = require('./hls');
const { registerMulterRoutes } = require('./multer');
const { registerWopiRoutes } = require('./wopi');
const { createWebdavClient } = require('./webdav');

const PORT = process.env.PORT || 8971;
const PAGE_LIMIT = positiveInteger(process.env.PAGE_LIMIT || 20, 'PAGE_LIMIT');
const MAX_UPLOAD_MB = positiveInteger(process.env.MAX_UPLOAD_MB || 50, 'MAX_UPLOAD_MB');
const MAX_UPLOAD_STRING = `${MAX_UPLOAD_MB}mb`;
const ROOT = process.env.ROOT;

const app = express();
const resolveSafePath = createPathResolver(ROOT);
const webdav = createWebdavClient(process.env.WEBDAV_URL, process.env.WEBDAV_TOKEN);

if (!webdav) {
  throw new Error('WEBDAV_URL and WEBDAV_TOKEN are required for file operations');
}

app.use(cors());
const jsonParser = express.json();
app.use((req, res, next) => {
  // File saves stream raw bytes to WebDAV; JSON parsing would consume/corrupt the body.
  if (req.method === 'PUT' && req.path === '/api/file/content') return next();
  return jsonParser(req, res, next);
});

registerWopiRoutes(app, webdav, resolveSafePath, MAX_UPLOAD_STRING, process.env.WOPI_TOKEN || process.env.SANDBOX_WOPI_TOKEN);
registerMulterRoutes(app, normalizeUserPath, resolveSafePath, MAX_UPLOAD_MB);
registerHlsRoutes(app, resolveSafePath);

function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function normalizeUserPath(dir, name = '') {
  return path.join(dir || '/', name).replace(/\\/g, '/');
}

function returnErrorCode(res, err, fallback) {
  let payload;
  if (err.status === 412) payload = { status: 409, code: 'FILE_EXISTS', error: 'Destination already exists' };
  else if (err.status === 404) payload = { status: 404, code: 'FILE_NOT_FOUND', error: 'File not found' };
  else if (err.status === 409) payload = { status: 409, code: 'FILE_CONFLICT', error: 'File operation conflict' };
  else if (err.status === 413) payload = { status: 413, code: 'FILE_TOO_LARGE', error: 'File too large' };
  else payload = { status: 500, code: 'FILE_OPERATION_FAILED', error: err.message || fallback };

  res.status(payload.status).json({ code: payload.code, error: payload.error });
}

async function readSortedDirectory(dir, sortBy = 'name', sortOrder = 'asc') {
  return (await webdav.list(dir))
    .sort((a, b) => {
      if (a.isDir && !b.isDir) return -1;
      if (!a.isDir && b.isDir) return 1;
      let comparison = 0;
      if (sortBy === 'size') comparison = a.size - b.size;
      else if (sortBy === 'ext') comparison = a.ext.localeCompare(b.ext, undefined, { sensitivity: 'base' });
      else if (sortBy === 'mtime') comparison = new Date(a.mtime) - new Date(b.mtime);
      else comparison = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      return sortOrder === 'desc' ? -comparison : comparison;
    });
}

app.get('/api/healthz', (req, res) => res.json({ ok: true }));

app.get('/api/files', async (req, res) => {
  try {
    const dir = req.query.dir || '/';
    const requestedPage = positiveInteger(req.query.page || 1, 'page');
    const fileList = await readSortedDirectory(dir, req.query.sortBy || 'name', req.query.sortOrder || 'asc');
    const totalItems = fileList.length;
    const totalPages = Math.ceil(totalItems / PAGE_LIMIT) || 1;
    const page = Math.min(requestedPage, totalPages);
    const startIndex = (page - 1) * PAGE_LIMIT;
    res.json({
      items: fileList.slice(startIndex, startIndex + PAGE_LIMIT),
      pagination: { page, limit: PAGE_LIMIT, totalItems, totalPages },
    });
  } catch (err) {
    res.status(500).json({ error: 'Cannot read directory' });
  }
});

app.get('/api/locate', async (req, res) => {
  try {
    const requestedPath = decodeURIComponent(req.query.path || '');
    if (!requestedPath) return res.status(400).json({ error: 'Path is required' });
    const opensDirectory = requestedPath === '/' || requestedPath.endsWith('/');
    const userPath = normalizeUserPath(requestedPath);
    const parentDir = path.dirname(userPath) === '.' ? '/' : path.dirname(userPath);
    const dir = opensDirectory ? userPath : parentDir;
    const fileList = await readSortedDirectory(dir, req.query.sortBy || 'name', req.query.sortOrder || 'asc');
    const file = opensDirectory
      ? null
      : fileList.find(
        (entry) => entry.path === userPath || entry.name === path.basename(userPath)
      );
    const index = file ? fileList.findIndex((entry) => entry.path === file.path) : -1;
    const page = index >= 0 ? Math.floor(index / PAGE_LIMIT) + 1 : 1;
    const totalItems = fileList.length;
    const totalPages = Math.ceil(totalItems / PAGE_LIMIT) || 1;
    const startIndex = (page - 1) * PAGE_LIMIT;
    res.json({
      dir,
      file: file || null,
      items: fileList.slice(startIndex, startIndex + PAGE_LIMIT),
      pagination: { page, limit: PAGE_LIMIT, totalItems, totalPages },
    });
  } catch (err) {
    res.status(404).json({ error: 'File not found' });
  }
});

app.get('/api/file/content', async (req, res) => {
  try {
    if (!req.query.path) return res.status(400).json({ error: 'Path is required' });
    const upstream = await webdav.get(
      req.query.path,
      req.headers.range ? { Range: req.headers.range } : {}
    );
    res.status(upstream.status);
    res.set({
      // Not inline: if Bob emails Alice report.html and she opens it from her
      // sandbox, its script would run there with her login and could read all
      // her files. <img>, <audio> and fetch() ignore this header, so previews
      // still work.
      'Content-Disposition': `attachment; filename="${encodeURIComponent(path.basename(req.query.path))}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
      'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
    });
    if (upstream.headers.get('accept-ranges')) {
      res.set('Accept-Ranges', upstream.headers.get('accept-ranges'));
    }
    if (upstream.headers.get('content-range')) {
      res.set('Content-Range', upstream.headers.get('content-range'));
    }
    if (upstream.headers.get('content-length')) {
      res.set('Content-Length', upstream.headers.get('content-length'));
    }
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    if (res.headersSent) return;
    res.status(404).json({ error: 'File not found' });
  }
});

app.put('/api/file/content', async (req, res) => {
  try {
    if (!req.query.path) return res.status(400).json({ error: 'Path is required' });

    const contentLength = req.headers['content-length'];
    const contentBytes = contentLength ? Number(contentLength) : 0;
    if (contentLength && (!Number.isFinite(contentBytes) || contentBytes < 0)) {
      return res.status(400).json({ error: 'Invalid Content-Length' });
    }
    if (contentBytes > MAX_UPLOAD_MB * 1024 * 1024) {
      return res.status(413).json({ error: 'File too large' });
    }

    await webdav.put(
      req.query.path,
      // Forward the still-unread request body as a stream so binary files stay intact.
      req,
      req.headers['content-type'] || 'application/octet-stream',
      contentLength ? { 'Content-Length': contentLength } : {}
    );
    res.json({ message: 'File saved successfully' });
  } catch (err) {
    if (err.status === 507) {
      res.status(507).json({ code: 'STORAGE_FULL', error: 'Storage is full' });
    } else {
      res.status(500).json({ error: 'Failed to save file' });
    }
  }
});

app.post('/api/folders', async (req, res) => {
  try {
    const userPath = normalizeUserPath(req.body.dir || '/', req.body.name || '');
    await webdav.mkdir(userPath);
    res.status(201).json({ message: 'Folder created' });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to create folder' });
  }
});

app.post('/api/file/rename', async (req, res) => {
  try {
    const to = normalizeUserPath(path.dirname(req.body.path), req.body.name);
    await webdav.move(req.body.path, to);
    res.json({ message: 'Renamed' });
  } catch (err) {
    returnErrorCode(res, err, 'Failed to rename');
  }
});

app.post('/api/file/move', async (req, res) => {
  try {
    await webdav.move(req.body.from, req.body.to);
    res.json({ message: 'Moved' });
  } catch (err) {
    returnErrorCode(res, err, 'Failed to move');
  }
});

app.post('/api/file/copy', async (req, res) => {
  try {
    await webdav.copy(req.body.from, req.body.to);
    res.json({ message: 'Copied' });
  } catch (err) {
    // Do not rm the destination on error: it may have existed before this copy.
    // e.g. cp missing.txt b.txt fails with 404, and rm would delete the existing b.txt.
    returnErrorCode(res, err, 'Failed to copy');
  }
});

app.delete('/api/file', async (req, res) => {
  try {
    await webdav.remove(req.query.path);
    res.json({ message: 'Deleted' });
  } catch (err) {
    returnErrorCode(res, err, 'Failed to delete');
  }
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`File API running on http://0.0.0.0:${PORT}`);
});

server.on('error', (err) => console.error('Server error event:', err));
