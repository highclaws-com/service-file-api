const multer = require('multer');
const fs = require('fs/promises');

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
        cb(null, `${file.originalname}.incomplete`);
      },
    }),
    limits: { fileSize: maxUploadBytes }
  });

  app.post('/api/upload', (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: `Upload error: ${err.message}` });
      }
      if (err) return res.status(500).json({ error: err.message || 'Unknown upload error' });
      next();
    });
  }, async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

      const originalName = req.file.originalname;
      const targetPath = normalizeUserPath(req.query.dir || '/', originalName);
      await fs.rename(req.file.path, await resolveSafePath(targetPath));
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
