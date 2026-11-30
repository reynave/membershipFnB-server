const { fail, success } = require('../../helpers/response');
const service = require('../../modules/sync/epicpos-members.service');

const handleError = (res, next, error) => {
  if (error.statusCode && error.statusCode < 500) {
    return fail(res, error.message, error.statusCode, error.details || null);
  }

  return next(error);
};

/**
 * POST /api/admin/sync/epicPos/members
 *
 * Push member EpixPOS dari epicExport. Tanpa staging: baris baru langsung
 * masuk `members`, member dengan id yang sudah ada dilewati.
 */
const sync = async (req, res, next) => {
  try {
    const body = req.body || {};
    const result = await service.syncMembers({
      source: body.source || req.headers['x-source'],
      database: body.database || body.outletCode || req.headers['x-outlet-code'],
      rows: body.rows,
      actor: body.actor || 'epicExport'
    });

    return success(res, result, result.message, 201);
  } catch (error) {
    return handleError(res, next, error);
  }
};

module.exports = {
  sync
};
