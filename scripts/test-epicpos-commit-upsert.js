/**
 * Regression test untuk upsert staging EpixPOS -> `transaction`
 * (tanpa HTTP, langsung ke service + DB lokal).
 *
 * Kenapa ada: production memakai MySQL 8.0.33, lokal MariaDB 10.4. MySQL 8
 * menolak prepared statement yang jumlah parameternya tidak cocok
 * (ER_WRONG_ARGUMENTS 1210 "Incorrect arguments to mysqld_stmt_execute") dan
 * memberi arti berbeda untuk `affectedRows` upsert, sedangkan MariaDB memaafkan
 * keduanya. Test ini memastikan:
 *   - `INSERT ... ON DUPLICATE KEY UPDATE` mengirim 16 placeholder = 16 param
 *     (dicek lewat `assertPlaceholderCount` milik `config/db`),
 *   - commit pertama menulis 2 baris baru, commit ulang dengan bill sama
 *     menghasilkan 2 update (bukan duplikat),
 *   - nilai staging (totalAmount, note) benar-benar ter-update.
 *
 * Usage: node scripts/test-epicpos-commit-upsert.js
 * (butuh DB lokal siap; data probe selalu dibersihkan di akhir)
 */
require('../src/config/loadEnv');

const db = require('../src/config/db');

// Rekam pemanggilan guard TANPA mematikan validasinya; patch harus dilakukan
// sebelum service di-require supaya destructuring-nya memakai fungsi ini.
const guardCalls = [];
const originalAssertPlaceholderCount = db.assertPlaceholderCount;
db.assertPlaceholderCount = (sql, params) => {
  guardCalls.push({
    placeholders: (String(sql).match(/\?/g) || []).length,
    params: Array.isArray(params) ? params.length : -1
  });

  return originalAssertPlaceholderCount(sql, params);
};

const { query } = db;
const service = require('../src/modules/sync/epicpos.service');

let passed = 0;

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(`FAILED: ${message}`);
  }

  passed += 1;
  console.log(`ok ${passed} - ${message}`);
};

const stamp = Date.now();
const outlet = `TEST_COMMIT_UPSERT_${stamp}`;
const billA = `${outlet}.20260101.00001`;
const billB = `${outlet}.20260101.00002`;
const createdBatches = [];

const createBatch = async (fingerprint) => {
  const result = await query(
    `INSERT INTO epicpos_sync_batch
       (source, outletCode, windowStart, windowEnd, fingerprint,
        row_count, error_count, warning_count, status, created_by)
     VALUES ('EpixPOS', ?, '2026-01-01', '2026-01-01', ?, 2, 0, 0, 'STAGED', 'test')`,
    [outlet, fingerprint]
  );

  const batchId = Number(result.insertId);
  createdBatches.push(batchId);

  await query(
    `INSERT INTO epicpos_check_daily
       (batchId, rowNo, checkId, checkUid, bill, memberId, totalAmount, billDate,
        note, syncType, severity, message, rawJson)
     VALUES (?, 1, '00001', ?, ?, '', 15000, '2026-01-01 10:00:00', 'test-upsert', 'EpixPOS', 'OK', NULL, NULL),
            (?, 2, '00002', ?, ?, '', 25000, '2026-01-01 11:00:00', 'test-upsert', 'EpixPOS', 'OK', NULL, NULL)`,
    [batchId, `${outlet}:20260101:00001`, billA, batchId, `${outlet}:20260101:00002`, billB]
  );

  return batchId;
};

const cleanup = async () => {
  await query('DELETE FROM transaction WHERE bill IN (?, ?)', [billA, billB]);

  if (createdBatches.length > 0) {
    const placeholders = createdBatches.map(() => '?').join(', ');
    await query(`DELETE FROM epicpos_check_daily WHERE batchId IN (${placeholders})`, createdBatches);
    await query(`DELETE FROM epicpos_sync_batch WHERE id IN (${placeholders})`, createdBatches);
  }
};

const run = async () => {
  try {
    const firstBatch = await createBatch(`test-${stamp}-insert`);
    const firstResult = await service.commitBatch(firstBatch, { actor: 'test' });

    assert(firstResult.inserted === 2, 'commit batch baru -> 2 baris inserted');
    assert(firstResult.updated === 0, 'commit batch baru -> 0 baris updated');
    assert(guardCalls.length === 2, 'assertPlaceholderCount jalan sekali per baris');
    assert(
      guardCalls.every((call) => call.placeholders === 16 && call.params === 16),
      'upsert transaction: 16 placeholder == 16 param (aman untuk MySQL 8)'
    );

    const secondBatch = await createBatch(`test-${stamp}-update`);
    const secondResult = await service.commitBatch(secondBatch, { actor: 'test' });

    assert(
      secondResult.updated === 2,
      'commit ulang bill sama -> 2 baris updated (cabang ON DUPLICATE KEY UPDATE)'
    );
    assert(secondResult.inserted === 0, 'commit ulang bill sama -> 0 baris inserted');
    assert(guardCalls.length === 4, 'guard tetap 16 == 16 di commit kedua');

    const rows = await query(
      'SELECT bill, totalAmount, note FROM transaction WHERE bill IN (?, ?) ORDER BY bill ASC',
      [billA, billB]
    );

    assert(rows.length === 2, 'tidak ada duplikat: `transaction.bill` tetap unik');
    assert(
      Number(rows[0].totalAmount) === 15000 && Number(rows[1].totalAmount) === 25000,
      'totalAmount tersimpan sesuai staging'
    );
    assert(
      rows[0].note === 'test-upsert' && rows[1].note === 'test-upsert',
      'note ikut ter-update dari staging'
    );
  } finally {
    await cleanup();

    const leftover = await query('SELECT COUNT(*) AS total FROM transaction WHERE bill IN (?, ?)', [
      billA,
      billB
    ]);
    assert(Number(leftover[0].total) === 0, 'data probe bersih setelah cleanup');
  }
};

run()
  .then(async () => {
    const pool = await db.getPool();
    await pool.end();

    console.log(`\n${passed} assertions passed`);
    process.exit(0);
  })
  .catch(async (error) => {
    console.error(`\nFAILED: ${error.message}`);

    try {
      await cleanup();
      const pool = await db.getPool();
      await pool.end();
    } catch (cleanupError) {
      console.error(`cleanup gagal: ${cleanupError.message}`);
    }

    process.exit(1);
  });
