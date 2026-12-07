const path = require('path');
const multer = require('multer');
const { success, fail } = require('../../helpers/response');
const { IgourmeteDbfParseError } = require('../../modules/import/igourmete-dbf.parser');
const service = require('../../modules/import/member-dbf.service');

// Upload `Member.dbf` EpixPOS -> langsung ke tabel `members` (tanpa staging).
// Lihat server/AI-agent/member-dbf-import.md.
const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = new Set(['.dbf']);
const ALLOWED_MIME_TYPES = new Set([
  'application/octet-stream',
  'application/x-dbf',
  'application/dbf',
  'application/x-dbase',
  'application/x-dbf-db',
  'application/vnd.dbase',
  'application/x-dbf-file',
  // Browser memilih multipart Content-Type dari asosiasi file OS, bukan dari isi
  // file. Di mesin tanpa dBASE/FoxPro terpasang, `.dbf` bisa terkirim sebagai
  // `text/plain`; ekstensi + parser header DBF tetap menjadi penjaga utama.
  'text/plain'
]);

const decodeFileName = (name) => {
  const value = String(name || '');

  if (!value || /[^\u0000-\u00ff]/.test(value)) {
    return value;
  }

  const decoded = Buffer.from(value, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? value : decoded;
};

const fileFilter = (_req, file, cb) => {
  const originalName = decodeFileName(file.originalname);
  const extension = path.extname(originalName).toLowerCase();
  const mimetype = String(file.mimetype || '').toLowerCase();

  file.originalname = originalName;

  if (!ALLOWED_EXTENSIONS.has(extension)) {
    const error = new Error(
      `The member import must be a .dbf file (received "${extension || originalName || 'unknown'}")`
    );
    error.statusCode = 422;
    return cb(error);
  }

  if (mimetype && !ALLOWED_MIME_TYPES.has(mimetype)) {
    const error = new Error(
      `Unsupported content type "${file.mimetype}". Upload Member.dbf as .dbf`
    );
    error.statusCode = 422;
    return cb(error);
  }

  return cb(null, true);
};

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  fileFilter,
  limits: { fileSize: MAX_FILE_SIZE_BYTES }
}).single('file');

const isTruthy = (value) => ['1', 'true', 'yes', 'on'].includes(String(value || '').toLowerCase());

const handleError = (res, next, error) => {
  if (error instanceof IgourmeteDbfParseError) {
    return fail(res, error.message, error.statusCode || 422, error.details);
  }

  if (error.statusCode && error.statusCode < 500) {
    return fail(res, error.message, error.statusCode, error.details || null);
  }

  return next(error);
};

const upload = (req, res, next) => {
  uploadMiddleware(req, res, async (uploadError) => {
    if (uploadError) {
      if (uploadError instanceof multer.MulterError) {
        const error = new Error(
          uploadError.code === 'LIMIT_FILE_SIZE'
            ? 'DBF file must not exceed 20MB'
            : `Upload failed: ${uploadError.message}`
        );
        error.statusCode = 422;
        return handleError(res, next, error);
      }

      return handleError(res, next, uploadError);
    }

    if (!req.file) {
      const error = new Error('DBF file is required (multipart field name: file)');
      error.statusCode = 422;
      return handleError(res, next, error);
    }

    if (!Buffer.isBuffer(req.file.buffer) || req.file.buffer.length === 0) {
      const error = new Error('DBF file is empty');
      error.statusCode = 422;
      return handleError(res, next, error);
    }

    const dryRun = isTruthy(req.query.dryRun) || isTruthy(req.body && req.body.dryRun);

    try {
      const result = await service.importMemberDbf({
        buffer: req.file.buffer,
        fileName: req.file.originalname,
        encoding: req.body && req.body.encoding ? req.body.encoding : 'auto',
        actor: req.user ? req.user.email || req.user.name : null,
        dryRun
      });

      return success(
        res,
        result,
        dryRun ? 'Member DBF preview (dry run)' : 'Member DBF imported',
        dryRun ? 200 : 201
      );
    } catch (error) {
      return handleError(res, next, error);
    }
  });
};

module.exports = { upload };
