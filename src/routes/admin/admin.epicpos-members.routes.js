const express = require('express');
const authSyncKey = require('../../middleware/authSyncKey');
const controller = require('../../controllers/admin/admin.epicpos-members.controller');

const router = express.Router();

// EpixPOS member sync -> `members` langsung (tanpa staging).
// Mounted at /api/admin/sync/epicPos/members.
// Server-to-server: header `x-api-key` (SYNC_API_KEY), bukan JWT admin.
router.post('/', authSyncKey, controller.sync);

module.exports = router;
