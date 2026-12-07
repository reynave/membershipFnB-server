const express = require('express');
const auth = require('../../middleware/auth');
const controller = require('../../controllers/admin/admin.members.controller');
const dbfController = require('../../controllers/admin/admin.members-dbf.controller');

const router = express.Router();

router.get('/',    auth, controller.list);
// Upload `Member.dbf` EpixPOS -> langsung ke `members` (tanpa staging).
router.post('/import-dbf', auth, dbfController.upload);
router.get('/:id', auth, controller.detail);

module.exports = router;

