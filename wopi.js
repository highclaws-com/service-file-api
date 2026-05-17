const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const locks = new Map();
const AGENT_UID = Number(process.env.AGENT_UID || 1000);
const AGENT_GID = Number(process.env.AGENT_GID || 1000);

function registerWopiRoutes(app, resolveSafePath, maxUploadString = '50mb', requiredToken = '') {
  const requireWopiToken = (req, res, next) => {
    if (!requiredToken) return next();
    const auth = req.headers.authorization || '';
    const token = req.query.access_token || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (token !== requiredToken) return res.status(401).json({ error: 'Unauthorized WOPI request' });
    next();
  };

  app.get('/wopi/files/:id', requireWopiToken, async (req, res) => {
    try {
      const filePath = Buffer.from(req.params.id, 'base64url').toString('utf8');
      const targetPath = await resolveSafePath(filePath);
      const stat = await fs.stat(targetPath);
      res.json({
        BaseFileName: path.basename(targetPath),
        OwnerId: 'user1',
        Size: stat.size,
        UserId: 'user1',
        Version: stat.mtimeMs.toString(),
        UserFriendlyName: 'HighClaws User',
        UserCanWrite: true,
        SupportsUpdate: true,
        SupportsLocks: true,
      });
    } catch (err) {
      res.status(404).json({ error: 'File not found' });
    }
  });

  app.post('/wopi/files/:id', requireWopiToken, express.raw({ type: '*/*', limit: maxUploadString }), (req, res) => {
    const fileId = req.params.id;
    const override = (req.headers['x-wopi-override'] || '').toUpperCase();
    const requestLock = req.headers['x-wopi-lock'] || '';
    const oldLock = req.headers['x-wopi-oldlock'] || '';
    const currentLock = locks.get(fileId);

    if (override === 'LOCK') {
      if (oldLock && currentLock && currentLock.lockId !== oldLock) {
        res.set('X-WOPI-Lock', currentLock.lockId);
        return res.status(409).json({ error: 'Lock mismatch' });
      }
      if (!oldLock && currentLock && currentLock.lockId !== requestLock) {
        res.set('X-WOPI-Lock', currentLock.lockId);
        return res.status(409).json({ error: 'Lock mismatch' });
      }
      locks.set(fileId, { lockId: requestLock, timestamp: Date.now() });
      return res.json({});
    }

    if (override === 'GET_LOCK') {
      res.set('X-WOPI-Lock', currentLock ? currentLock.lockId : '');
      return res.json({});
    }

    if (override === 'REFRESH_LOCK') {
      if (!currentLock || currentLock.lockId !== requestLock) {
        res.set('X-WOPI-Lock', currentLock ? currentLock.lockId : '');
        return res.status(409).json({ error: 'Lock mismatch' });
      }
      currentLock.timestamp = Date.now();
      return res.json({});
    }

    if (override === 'UNLOCK') {
      if (!currentLock || currentLock.lockId !== requestLock) {
        res.set('X-WOPI-Lock', currentLock ? currentLock.lockId : '');
        return res.status(409).json({ error: 'Lock mismatch' });
      }
      locks.delete(fileId);
      return res.json({});
    }

    return res.status(400).json({ error: `Unknown X-WOPI-Override: ${override}` });
  });

  app.get('/wopi/files/:id/contents', requireWopiToken, async (req, res) => {
    try {
      const filePath = Buffer.from(req.params.id, 'base64url').toString('utf8');
      res.sendFile(await resolveSafePath(filePath));
    } catch (err) {
      res.status(404).json({ error: 'File not found' });
    }
  });

  app.post('/wopi/files/:id/contents', requireWopiToken, express.raw({ type: '*/*', limit: maxUploadString }), async (req, res) => {
    let tmpPath;
    try {
      const filePath = Buffer.from(req.params.id, 'base64url').toString('utf8');
      const targetPath = await resolveSafePath(filePath);
      tmpPath = targetPath + '.tmp.' + crypto.randomBytes(6).toString('hex');
      await fs.writeFile(tmpPath, req.body);
      await fs.chown(tmpPath, AGENT_UID, AGENT_GID);
      await fs.rename(tmpPath, targetPath);
      await fs.chown(targetPath, AGENT_UID, AGENT_GID);
      const stat = await fs.stat(targetPath);
      res.json({ LastModifiedTime: stat.mtime.toISOString() });
    } catch (err) {
      if (tmpPath) await fs.unlink(tmpPath).catch(() => {});
      res.status(500).json({ error: 'Failed to save file' });
    }
  });
}

module.exports = { registerWopiRoutes };
