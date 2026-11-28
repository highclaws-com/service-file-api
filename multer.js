const multer = require('multer');
const fs = require('fs/promises');

const AGENT_UID = Number(process.env.AGENT_UID || 1000);
const AGENT_GID = Number(process.env.AGENT_GID || 1000);

function registerMulterRoutes(app, normalizeUserPath, resolveSafePath, maxUploadMb) {
  const maxUploadBytes = maxUploadMb * 1024 * 1024;

  const upload = multer({
    storage: multer.diskStorage({
      destination: async (req, file, cb) => {
        try {
          cb(null, await resolveSafePath(req.query.dir || '/'));
        } catch (err) {
          cb(err);
        }
      },
      filename: (req, file, cb) => {
        file.originalname = Buffer.from(file.originalname, 'latin1').toString('utf8');
        req.incompleteName = `${file.originalname}.incomplete`;
        cb(null, req.incompleteName);
      },
    }),
    limits: { fileSize: maxUploadBytes }
  });

  app.post('/api/upload', (req, res, next) => {
    upload.single('file')(req, res, async (err) => {
      if (!err) return next();
      if (req.incompleteName) {
        const incompletePath = normalizeUserPath(req.query.dir || '/', req.incompleteName);
        await fs.rm(await resolveSafePath(incompletePath), { force: true });
      }
      if (err instanceof multer.MulterError) {
        res.status(400).json({ error: `Upload error: ${err.message}` });
      } else if (err.code === 'ENOSPC') {
        res.status(507).json({ code: 'STORAGE_FULL', error: 'Storage is full' });
      } else {
        res.status(500).json({ error: err.message || 'Unknown upload error' });
      }
    });
  }, async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

      const originalName = req.file.originalname;
      const targetPath = normalizeUserPath(req.query.dir || '/', originalName);
      const resolvedTarget = await resolveSafePath(targetPath);
      await fs.rename(req.file.path, resolvedTarget);
      await fs.chown(resolvedTarget, AGENT_UID, AGENT_GID);
      res.json({
        message: 'File uploaded successfully',
        file: { filename: originalName, path: targetPath, size: req.file.size }
      });
    } catch (err) {
      if (req.file?.path) await fs.unlink(req.file.path).catch(() => {});
      res.status(500).json({ error: err.message || 'Upload failed' });
    }
  });
}

module.exports = { registerMulterRoutes };
