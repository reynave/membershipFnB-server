require('../config/loadEnv');

const crypto = require('crypto');

// Autentikasi server-to-server (epicExport -> membership API).
// Bukan JWT admin dan bukan token POS: satu API key statis di header `x-api-key`.
const authSyncKey = (req, res, next) => {
  const expected = String(process.env.SYNC_API_KEY || '').trim();

  if (!expected) {
    return res.status(503).json({
      success: false,
      message: 'SYNC_API_KEY belum dikonfigurasi di server'
    });
  }

  const provided = String(req.headers['x-api-key'] || '').trim();

  if (!provided) {
    return res.status(401).json({
      success: false,
      message: 'Missing x-api-key header'
    });
  }

  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);
  const match =
    providedBuffer.length === expectedBuffer.length &&
    crypto.timingSafeEqual(providedBuffer, expectedBuffer);

  if (!match) {
    return res.status(401).json({
      success: false,
      message: 'Invalid API key'
    });
  }

  return next();
};

module.exports = authSyncKey;
