const { XMLParser } = require('fast-xml-parser');

const propfindParser = new XMLParser({
  ignoreAttributes: true,
  ignoreDeclaration: true,
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: false,
});

function createWebdavClient(baseUrl, token) {
  if (!baseUrl || !token) return null;
  const root = baseUrl.replace(/\/$/, '');
  const rootPath = normalizePath(new URL(root).pathname);
  const auth = 'Basic ' + Buffer.from(`webdav:${token}`).toString('base64');

  const urlFor = (userPath = '/') => {
    const parts = userPath.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    return `${root}/${parts}`;
  };

  const request = async (method, userPath, headers = {}, body) => {
    const requestOptions = { method, headers: { Authorization: auth, ...headers }, body };
    if (body && typeof body.pipe === 'function') requestOptions.duplex = 'half';
    const res = await fetch(urlFor(userPath), requestOptions);
    if (!res.ok && res.status !== 201 && res.status !== 204 && res.status !== 207) {
      const error = new Error(`WebDAV ${method} failed with ${res.status}`);
      error.method = method;
      error.status = res.status;
      throw error;
    }
    return res;
  };

  const list = async (userPath = '/') => {
    const res = await request('PROPFIND', userPath, {
      Depth: '1',
      'Content-Type': 'application/xml; charset=utf-8',
    }, `<?xml version="1.0" encoding="utf-8" ?>
      <D:propfind xmlns:D="DAV:">
        <D:prop>
          <D:resourcetype/>
          <D:getcontentlength/>
          <D:getlastmodified/>
        </D:prop>
      </D:propfind>`);
    const xml = await res.text();
    return parsePropfind(xml, userPath, rootPath);
  };

  return {
    list,
    get: (userPath, headers = {}) => request('GET', userPath, headers),
    put: (userPath, body, contentType = 'application/octet-stream', headers = {}) => request(
      'PUT',
      userPath,
      { ...headers, 'Content-Type': contentType },
      body
    ),
    mkdir: (userPath) => request('MKCOL', userPath),
    remove: (userPath) => request('DELETE', userPath),
    move: (from, to) => request('MOVE', from, { Destination: urlFor(to), Overwrite: 'F' }),
    copy: (from, to) => request('COPY', from, { Destination: urlFor(to), Overwrite: 'F' }),
  };
}

function parsePropfind(xml, requestedPath, rootPath) {
  const requested = normalizePath(requestedPath);
  const webdavRoot = normalizePath(rootPath);
  const document = propfindParser.parse(xml);
  const responses = toArray(document?.multistatus?.response);

  return responses.map((response) => {
    const href = stringValue(response?.href);
    const itemPath = hrefToPath(href, webdavRoot);
    if (!itemPath || normalizePath(itemPath) === requested) return null;
    const prop = firstOkProp(response);

    return {
      name: safeDecodeURIComponent(itemPath.split('/').filter(Boolean).pop() || ''),
      isDir: Boolean(prop?.resourcetype?.collection !== undefined),
      size: Number(stringValue(prop?.getcontentlength) || 0),
      mtime: stringValue(prop?.getlastmodified),
      path: itemPath,
      ext: itemPath.includes('.') ? itemPath.split('.').filter(Boolean).pop().toLowerCase() : '',
    };
  }).filter(Boolean);
}

function firstOkProp(response) {
  const propstats = toArray(response?.propstat);
  const okPropstat = propstats.find((propstat) => stringValue(propstat?.status).includes(' 200 '));
  return okPropstat?.prop || propstats[0]?.prop || {};
}

function hrefToPath(href, rootPath) {
  try {
    const parsed = new URL(href, 'http://webdav.local');
    return stripRootPath(safeDecodeURIComponent(parsed.pathname), rootPath);
  } catch {
    return stripRootPath(safeDecodeURIComponent(String(href).split('?')[0] || '/'), rootPath);
  }
}

function stripRootPath(userPath, rootPath) {
  const normalized = normalizePath(userPath);
  const root = normalizePath(rootPath);
  if (normalized === root) return '/';
  if (!normalized.startsWith(root + '/')) throw new Error('WebDAV href is outside configured root');
  return normalizePath(normalized.slice(root.length));
}

function normalizePath(userPath = '/') {
  const cleaned = '/' + String(userPath).split('/').filter(Boolean).join('/');
  return cleaned === '/' ? '/' : cleaned.replace(/\/$/, '');
}

function toArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function stringValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return '';
  return String(value).trim();
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

module.exports = { createWebdavClient, parsePropfind };
