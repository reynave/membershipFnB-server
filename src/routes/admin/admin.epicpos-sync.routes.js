const express = require('express');
const auth = require('../../middleware/auth');
const controller = require('../../controllers/admin/admin.epicpos-sync.controller');

const router = express.Router();

// EpixPOS check sync -> staging tables (epicpos_sync_batch / epicpos_check_daily).
// Mounted at /api/admin/imports/epicpos.
router.get('/',                  auth, controller.list);
router.get('/:batchId',          auth, controller.detail);
router.get('/:batchId/rows',     auth, controller.rows);
router.post('/:batchId/commit',  auth, controller.commit);
router.delete('/:batchId',       auth, controller.remove);

module.exports = router;
