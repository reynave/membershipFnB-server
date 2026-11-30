const { fail, success } = require('../../helpers/response');
const service = require('../../modules/sync/epicpos.service');

const handleError = (res, next, error) => {
  if (error.statusCode && error.statusCode < 500) {
    return fail(res, error.message, error.statusCode, error.details || null);
  }

  return next(error);
};

/**
 * POST /api/v1/pos/checks
 *
 * Bulk push check EpixPOS dari epicExport ke tabel staging
 * (`epicpos_sync_batch` + `epicpos_check_daily`). Tidak menulis ke
 * `transaction`; admin yang melakukan commit.
 */
const sync = async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await service.stageChecks({
      source: body.source || req.headers['x-source'],
      outletCode: body.outletCode || body.outlet || req.headers['x-outlet-code'],
      window: body.window,
      rows: body.rows,
      autoCommit: body.autoCommit,
      override: body.override,
      actor: body.actor || 'epicExport'
    });

    const message =
      result.status === 'COMMITTED'
        ? `Batch #${result.batchId} staged and committed (${result.rowCount} row)`
        : `Batch #${result.batchId} staged (${result.okCount} OK, ${result.warningCount} WARNING, ${result.errorCount} ERROR)`;

    return success(res, result, message, 201);
  } catch (error) {
    return handleError(res, next, error);
  }
};

module.exports = {
  sync
};
