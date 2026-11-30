-- --------------------------------------------------------
-- EpixPOS check sync staging
-- --------------------------------------------------------
-- Flow:
--   1. epicExport (SQL Server lokal) membaca OP_MonthlyCheck lalu push via
--      POST /api/v1/pos/checks (header x-api-key) ke server membership.
--   2. Setiap request membuat satu baris `epicpos_sync_batch` (header) dan
--      menulis satu baris per check ke `epicpos_check_daily` (status STAGED).
--   3. POST /api/admin/imports/epicpos/:batchId/commit meng-upsert baris
--      staging yang valid ke `transaction` (unique key `transaction.bill`),
--      lalu menandai batch COMMITTED. Baris staging tidak dihapus (audit).
--
-- Dijalankan dengan: node scripts/apply-epicpos-staging.js
-- (idempoten: semua statement memakai IF NOT EXISTS).
-- --------------------------------------------------------

SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `epicpos_sync_batch` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `source` VARCHAR(50) NOT NULL DEFAULT 'EpixPOS' COMMENT 'Asal data (header x-source / body.source)',
  `outletCode` VARCHAR(50) NOT NULL DEFAULT '' COMMENT 'Kode outlet, default nama database EpicPOS',
  `windowStart` DATE NULL COMMENT 'startDate yang diminta epicExport',
  `windowEnd` DATE NULL COMMENT 'endDate yang diminta epicExport',
  `fingerprint` CHAR(64) NOT NULL DEFAULT '' COMMENT 'SHA-256 outlet + window + daftar bill',
  `row_count` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Jumlah baris yang dikirim',
  `error_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `warning_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `status` ENUM('STAGED','COMMITTED','REJECTED') NOT NULL DEFAULT 'STAGED',
  `commit_result` JSON NULL COMMENT 'Rekap hasil upsert ke transaction',
  `created_by` VARCHAR(100) NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `committed_by` VARCHAR(100) NULL,
  `committed_at` DATETIME NULL,
  PRIMARY KEY (`id`),
  KEY `ix_epicpos_sync_batch_outlet_window` (`outletCode`, `windowStart`, `windowEnd`),
  KEY `ix_epicpos_sync_batch_status` (`status`),
  KEY `ix_epicpos_sync_batch_fingerprint` (`fingerprint`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Header staging sinkronisasi check EpixPOS (3rd party)';

CREATE TABLE IF NOT EXISTS `epicpos_check_daily` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `batchId` BIGINT UNSIGNED NOT NULL,
  `rowNo` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Urutan baris dalam request (1-based)',
  `checkId` VARCHAR(50) NOT NULL DEFAULT '' COMMENT 'OP_MonthlyCheck.CheckID',
  `checkUid` VARCHAR(50) NOT NULL DEFAULT '' COMMENT 'outlet:yyyymmdd:checkId',
  `bill` VARCHAR(50) NOT NULL DEFAULT '' COMMENT 'outlet.yyyymmdd.checkId (unik di transaction)',
  `memberId` VARCHAR(50) NOT NULL DEFAULT '' COMMENT 'OP_MonthlyItemDiscount.Remark',
  `totalAmount` BIGINT NOT NULL DEFAULT 0 COMMENT 'OP_MonthlyCheck.CheckTotal (dibulatkan)',
  `billDate` DATETIME NULL COMMENT 'OP_MonthlyCheck.TimeOpen (waktu lokal POS)',
  `note` VARCHAR(250) NOT NULL DEFAULT '',
  `syncType` VARCHAR(250) NOT NULL DEFAULT 'EpixPOS',
  `severity` ENUM('OK','WARNING','ERROR') NOT NULL DEFAULT 'OK',
  `message` VARCHAR(500) NULL,
  `rawJson` JSON NULL COMMENT 'Payload baris apa adanya dari epicExport',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_epicpos_check_daily_batch_row` (`batchId`, `rowNo`),
  KEY `ix_epicpos_check_daily_bill` (`bill`),
  KEY `ix_epicpos_check_daily_batch_severity` (`batchId`, `severity`),
  CONSTRAINT `fk_epicpos_check_daily_batch`
    FOREIGN KEY (`batchId`) REFERENCES `epicpos_sync_batch` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Baris staging check EpixPOS';
