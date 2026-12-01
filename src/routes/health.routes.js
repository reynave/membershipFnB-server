const express = require("express");
const pkg = require("../../package.json");

const router = express.Router();

// Waktu proses ini start; dipakai untuk memastikan server production sudah
// di-restart setelah deploy (uptime kecil + startedAt baru).
const startedAt = new Date().toISOString();

router.get("/health", (req, res) => {
  res.json({
    success: true,
    message: "Server is healthy",
    data: {
      version: pkg.version,
      env: process.env.NODE_ENV || "development",
      node: process.version,
      startedAt,
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    }
  });
});

module.exports = router;
