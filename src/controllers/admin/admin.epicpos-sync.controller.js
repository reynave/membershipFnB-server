const { fail, success } = require('../../helpers/response');
const service = require('../../modules/sync/epicpos.service');

const parseBatchId = (req) => {
  const batchId = Number.parseInt(req.params.batchId, 10);

  if (!Number.isInteger(batchId) || batchId <= 0) {
    const error = new Error('batchId must be a positive integer');
    error.statusCode = 422;
    throw error;
  }

  return batchId;
};

const handleError = (res, next, error) => {
  if (error.statusCode && error.statusCode < 500) {
    return fail(res, error.message, error.statusCode, error.details || null);
  }

  return next(error);
};

// EpixPOS sync staging -> review manual -> commit ke `transaction`.
//
// Catatan kompatibilitas: semua SQL endpoint ini ada di
// `modules/sync/epicpos.service.js` dan sudah disesuaikan untuk
// MySQL 8.0.33 (production) sekaligus MariaDB 10.4 (lokal):
// - `page`/`pageSize` divalidasi jadi integer lalu LIMIT/OFFSET di-inline
//   (bukan `LIMIT ?` yang bisa memicu ER_WRONG_ARGUMENTS 1210).
// - Kedua nilai itu juga di-parse ulang di service (`toPage`/`toPageSize`),
//   jadi controller cukup meneruskan `req.query` apa adanya.
const list = async (req, res, next) => {
  try {
    const result = await service.listBatches({
      page: req.query.page,
      pageSize: req.query.pageSize,
      status: req.query.status,
      outletCode: req.query.outletCode,
      search: req.query.search
    });

    return success(res, result, 'EpixPOS sync batches');
  } catch (error) {
    return handleError(res, next, error);
  }
};

const detail = async (req, res, next) => {
  try {
    const batch = await service.getBatch(parseBatchId(req));
    return success(res, batch, 'EpixPOS sync batch detail');
  } catch (error) {
    return handleError(res, next, error);
  }
};

const rows = async (req, res, next) => {
  try {
    const result = await service.getBatchRows(parseBatchId(req), {
      page: req.query.page,
      pageSize: req.query.pageSize,
      severity: req.query.severity,
      search: req.query.search
    });

    return success(res, result, 'EpixPOS sync batch rows');
  } catch (error) {
    return handleError(res, next, error);
  }
};

const commit = async (req, res, next) => {
  try {
    const result = await service.commitBatch(parseBatchId(req), {
      actor: req.user ? req.user.email || req.user.name : null
    });

    return success(res, result, 'EpixPOS sync batch committed');
  } catch (error) {
    return handleError(res, next, error);
  }
};

const remove = async (req, res, next) => {
  try {
    const result = await service.deleteBatch(parseBatchId(req));
    return success(res, result, 'EpixPOS sync batch deleted');
  } catch (error) {
    return handleError(res, next, error);
  }
};

module.exports = {
  list,
  detail,
  rows,
  commit,
  remove
};
