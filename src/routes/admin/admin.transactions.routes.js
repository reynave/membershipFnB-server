const express = require('express');
const auth = require('../../middleware/auth');
const controller = require('../../controllers/admin/admin.transactions.controller');

const router = express.Router();

// `/outlets` harus di atas `/:id` supaya tidak tertangkap sebagai id.
router.get('/',         auth, controller.list);
router.get('/outlets',  auth, controller.outlets);
router.get('/:id',      auth, controller.detail);

module.exports = router;
