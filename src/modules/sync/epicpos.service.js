const { getPool, query, assertPlaceholderCount } = require('../../config/db');
const {
  MAX_ROWS_PER_REQUEST,
  DEFAULT_PAGE_SIZE,
  DEFAULT_ROW_PAGE_SIZE,
  httpError,
  clip,
  formatDateOnly,
  formatDateTime,
  parseDateTime,
  parseJsonColumn,
  normaliseOutletCode,
  normaliseWindowDate,
  normaliseStatus,
  normaliseSeverity,
  toPage,
  toPageSize,
  resolveMemberIds,
  buildFingerprint,
  resolveMerchantId
} = require('./epicpos.helpers');

const DEFAULT_SOURCE = 'EpixPOS';
const DEFAULT_SYNC_TYPE = 'EpixPOS';
const DEFAULT_NOTE = 'EpixPOS 3rd party';

// Disamakan dengan kolom di `epicpos_check_daily` (AI-agent/epicpos-sync-staging.sql).
const DAILY_ROW_COLUMNS = [
  'batchId',
  'rowNo',
  'checkId',
  'checkUid',
  'bill',
  'memberId',
  'totalAmount',
  'billDate',
  'note',
  'syncType',
  'severity',
  'message',
  'rawJson'
];

// Kolom `epicpos_sync_batch` yang dipakai `serializeBatch()`. Dipilih eksplisit
// (bukan `SELECT *`) supaya query stabil di MySQL 8.0.33 maupun MariaDB lokal:
// hasil tidak bergantung urutan/kolom tambahan dan tidak menarik kolom JSON
// besar yang tidak dipakai endpoint list.
const BATCH_COLUMNS = [
  'id',
  'source',
  'outletCode',
  'windowStart',
  'windowEnd',
  'fingerprint',
  'row_count',
  'error_count',
  'warning_count',
  'status',
  'commit_result',
  'created_by',
  'created_at',
  'committed_by',
  'committed_at'
];

const BATCH_SELECT = BATCH_COLUMNS.join(', ');

/**
 * Upsert baris staging ke `transaction` yang jalan sama di MySQL 8.0.33
 * (production) dan MariaDB 10.4 (lokal):
 *
 * - Fungsi `VALUES(col)` di `ON DUPLICATE KEY UPDATE` **tidak** dipakai karena
 *   deprecated sejak MySQL 8.0.20 (warning 1287) dan akan dihapus.
 * - Row alias `AS new` (pengganti resminya) **tidak** dipakai karena belum
 *   didukung MariaDB 10.4.
 * - Karena itu nilai kolom yang di-update dikirim ulang sebagai placeholder:
 *   9 placeholder di INSERT + 7 di UPDATE = 16, harus sama dengan panjang
 *   `buildTransactionUpsertParams()` (dijaga `assertPlaceholderCount`).
 */
const TRANSACTION_UPSERT_SQL = `INSERT INTO transaction
   (checkUid, memberId, merchantId, outletCode, bill, totalAmount, totalRedeem,
    redeemCode, approvalCode, billDate, note, syncType)
 VALUES (?, ?, ?, ?, ?, ?, 0, '', '', ?, ?, ?)
 ON DUPLICATE KEY UPDATE
   checkUid = ?,
   memberId = ?,
   outletCode = ?,
   totalAmount = ?,
   billDate = ?,
   note = ?,
   syncType = ?`;

const buildTransactionUpsertParams = (row, merchantId, outletCode) => [
  row.checkUid,
  row.memberId,
  merchantId,
  outletCode,
  row.bill,
  row.totalAmount,
  row.billDate,
  row.note,
  row.syncType,
  // Diulang untuk klausa ON DUPLICATE KEY UPDATE.
  row.checkUid,
  row.memberId,
  outletCode,
  row.totalAmount,
  row.billDate,
  row.note,
  row.syncType
];

const EXISTING_BILL_CHUNK_SIZE = 500;

/**
 * Kumpulan `bill` yang sudah ada di `transaction`.
 *
 * `affectedRows` dari `INSERT ... ON DUPLICATE KEY UPDATE` tidak bisa dipakai
 * untuk membedakan insert vs update lintas engine: MySQL 8 mengembalikan 0 bila
 * baris lama tidak berubah, sedangkan MariaDB 10.4 mengembalikan 1. Karena itu
 * status tiap baris (insert/update) ditentukan dari hasil query ini supaya
 * angka `inserted`/`updated` sama di production (MySQL 8) dan lokal (MariaDB).
 */
const fetchExistingBills = async (connection, bills) => {
  const existing = new Set();
  const uniqueBills = [...new Set(bills.filter(Boolean))];

  for (let offset = 0; offset < uniqueBills.length; offset += EXISTING_BILL_CHUNK_SIZE) {
    const chunk = uniqueBills.slice(offset, offset + EXISTING_BILL_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');

    // eslint-disable-next-line no-await-in-loop
    const [rows] = await connection.query(
      `SELECT bill FROM transaction WHERE bill IN (${placeholders})`,
      chunk
    );

    rows.forEach((row) => existing.add(row.bill));
  }

  return existing;
};

/**
 * Klausa `LIMIT ... OFFSET ...` versi inline.
 *
 * MySQL 8 (production 8.0.33) menolak prepared statement `LIMIT ? OFFSET ?`
 * bila parameter diikat sebagai string/non-integer dan membalas
 * ER_WRONG_ARGUMENTS 1210 - "Incorrect arguments to mysqld_stmt_execute".
 * Nilai di sini dipaksa integer lewat `Math.trunc` (bukan sekadar
 * `String(...)`), jadi tidak ada jalan masuk karakter non-angka ke SQL.
 */
const limitClause = (pageSize, offset) => {
  const size = Number(pageSize);
  const start = Number(offset);

  const safeSize = Number.isFinite(size) && size > 0 ? Math.trunc(size) : DEFAULT_PAGE_SIZE;
  const safeStart = Number.isFinite(start) && start > 0 ? Math.trunc(start) : 0;

  return `LIMIT ${safeSize} OFFSET ${safeStart}`;
};

const bulkInsert = async (connection, table, columns, rows) => {
  if (rows.length === 0) {
    return;
  }

  const chunkSize = Math.max(1, Math.floor(1000 / columns.length));
  const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`;

  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const placeholders = chunk.map(() => rowPlaceholder).join(', ');
    const values = chunk.flatMap((row) => columns.map((column) => row[column]));

    // eslint-disable-next-line no-await-in-loop
    await connection.query(
      `INSERT INTO \`${table}\` (${columns.join(', ')}) VALUES ${placeholders}`,
      values
    );
  }
};

/**
 * Ubah payload dari epicExport menjadi baris staging lengkap dengan severity.
 *
 * ERROR   -> baris tidak akan pernah dikirim ke `transaction` (memblokir commit)
 * WARNING -> baris tetap bisa di-commit, admin perlu review
 * OK      -> baris bersih
 */
const buildStagedRows = (payloadRows, knownMembers) => {
  const seenBills = new Map();
  const duplicateBills = [];
  const unknownMembers = [];

  const rows = payloadRows.map((rawRow, index) => {
    const rowNo = index + 1;
    const payload = rawRow && typeof rawRow === 'object' ? rawRow : {};
    const issues = [];
    const warnings = [];

    const bill = clip(String(payload.bill || '').trim(), 50);
    const checkId = clip(String(payload.checkId || '').trim(), 50);
    const checkUid = clip(String(payload.checkUid || '').trim() || bill, 50);
    const memberId = clip(String(payload.memberId || '').trim(), 50);
    const totalAmount = Number(payload.totalAmount);
    const billDate = parseDateTime(payload.billDate);
    const note = clip(String(payload.note || '').trim() || DEFAULT_NOTE, 250);
    const syncType = clip(String(payload.syncType || '').trim() || DEFAULT_SYNC_TYPE, 250);

    if (!bill) {
      issues.push('bill wajib diisi');
    } else if (seenBills.has(bill)) {
      const firstRowNo = seenBills.get(bill);
      warnings.push(`bill duplikat di payload (sama dengan baris ${firstRowNo})`);
      duplicateBills.push({ bill, rowNo, firstRowNo });
    } else {
      seenBills.set(bill, rowNo);
    }

    if (!Number.isFinite(totalAmount) || totalAmount < 0) {
      issues.push(`totalAmount harus angka >= 0 (diterima: ${JSON.stringify(payload.totalAmount)})`);
    }

    if (!billDate) {
      issues.push(
        `billDate tidak valid (diterima: ${JSON.stringify(payload.billDate)}, format YYYY-MM-DD HH:MM:SS)`
      );
    }

    if (memberId && !knownMembers.has(memberId)) {
      warnings.push(`memberId ${memberId} belum terdaftar di members`);
      unknownMembers.push(memberId);
    }

    const severity = issues.length > 0 ? 'ERROR' : warnings.length > 0 ? 'WARNING' : 'OK';
    const message = [...issues, ...warnings].join('; ') || null;

    return {
      rowNo,
      checkId,
      checkUid,
      bill,
      memberId,
      totalAmount: Number.isFinite(totalAmount) ? Math.round(totalAmount) : 0,
      billDate,
      note,
      syncType,
      severity,
      message: message ? clip(message, 500) : null,
      rawJson: JSON.stringify(payload)
    };
  });

  return {
    rows,
    duplicateBills,
    unknownMembers: [...new Set(unknownMembers)]
  };
};

const serializeBatch = (row) => {
  const rowCount = Number(row.row_count || 0);
  const errorCount = Number(row.error_count || 0);
  const warningCount = Number(row.warning_count || 0);

  return {
    batchId: Number(row.id),
    source: row.source || DEFAULT_SOURCE,
    outletCode: row.outletCode || '',
    window: {
      startDate: formatDateOnly(row.windowStart),
      endDate: formatDateOnly(row.windowEnd)
    },
    fingerprint: row.fingerprint || '',
    rowCount,
    okCount: Math.max(0, rowCount - errorCount - warningCount),
    warningCount,
    errorCount,
    status: row.status,
    commitResult: parseJsonColumn(row.commit_result, null),
    createdAt: formatDateTime(row.created_at),
    createdBy: row.created_by || null,
    committedAt: formatDateTime(row.committed_at),
    committedBy: row.committed_by || null
  };
};

const listBatches = async (options = {}) => {
  const page = toPage(options.page);
  const pageSize = toPageSize(options.pageSize, DEFAULT_PAGE_SIZE);
  const offset = (page - 1) * pageSize;

  const whereClauses = [];
  const params = [];
  const status = normaliseStatus(options.status);

  if (status) {
    whereClauses.push('status = ?');
    params.push(status);
  }

  if (options.outletCode) {
    whereClauses.push('outletCode = ?');
    params.push(String(options.outletCode).trim());
  }

  if (options.search) {
    const like = `%${String(options.search).trim()}%`;
    whereClauses.push('(outletCode LIKE ? OR created_by LIKE ? OR CAST(id AS CHAR) LIKE ?)');
    params.push(like, like, like);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM epicpos_sync_batch ${whereSql}`,
    params
  );
  const total = Number(countRows[0].total);

  // `pageSize`/`offset` sudah integer tervalidasi (toPageSize/toPage), jadi
  // LIMIT/OFFSET di-inline lewat `limitClause()` - bukan `LIMIT ? OFFSET ?`
  // yang bisa ditolak MySQL 8 dengan ER_WRONG_ARGUMENTS 1210.
  const rows = await query(
    `SELECT ${BATCH_SELECT}
       FROM epicpos_sync_batch
       ${whereSql}
       ORDER BY id DESC
       ${limitClause(pageSize, offset)}`,
    params
  );

  return {
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    batches: rows.map((row) => ({
      ...serializeBatch(row),
      canCommit: row.status === 'STAGED' && Number(row.error_count) === 0
    }))
  };
};

const getBatch = async (batchId) => {
  const rows = await query(
    `SELECT ${BATCH_SELECT} FROM epicpos_sync_batch WHERE id = ? LIMIT 1`,
    [batchId]
  );

  if (rows.length === 0) {
    throw httpError(`EpixPOS batch ${batchId} not found`, 404);
  }

  const batch = serializeBatch(rows[0]);

  return {
    ...batch,
    canCommit: batch.status === 'STAGED' && batch.errorCount === 0
  };
};

const getBatchRows = async (batchId, options = {}) => {
  const batchRows = await query('SELECT id, status FROM epicpos_sync_batch WHERE id = ? LIMIT 1', [
    batchId
  ]);

  if (batchRows.length === 0) {
    throw httpError(`EpixPOS batch ${batchId} not found`, 404);
  }

  const page = toPage(options.page);
  const pageSize = toPageSize(options.pageSize, DEFAULT_ROW_PAGE_SIZE);
  const offset = (page - 1) * pageSize;

  const whereClauses = ['batchId = ?'];
  const params = [batchId];
  const severity = normaliseSeverity(options.severity);

  if (severity) {
    whereClauses.push('severity = ?');
    params.push(severity);
  }

  if (options.search) {
    const like = `%${String(options.search).trim()}%`;
    whereClauses.push(
      '(bill LIKE ? OR checkUid LIKE ? OR checkId LIKE ? OR memberId LIKE ? OR message LIKE ?)'
    );
    params.push(like, like, like, like, like);
  }

  const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

  const countRows = await query(
    `SELECT COUNT(*) AS total FROM epicpos_check_daily ${whereSql}`,
    params
  );
  const total = Number(countRows[0].total);

  // Sama seperti listBatches: LIMIT/OFFSET integer di-inline, bukan di-bind.
  const rows = await query(
    `SELECT id, rowNo, checkId, checkUid, bill, memberId, totalAmount, billDate, note, syncType,
            severity, message, rawJson
       FROM epicpos_check_daily
       ${whereSql}
       ORDER BY rowNo ASC, id ASC
       ${limitClause(pageSize, offset)}`,
    params
  );

  return {
    batchId: Number(batchId),
    status: batchRows[0].status,
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    rows: rows.map((row) => ({
      id: Number(row.id),
      rowNo: Number(row.rowNo),
      checkId: row.checkId || null,
      checkUid: row.checkUid || null,
      bill: row.bill || null,
      memberId: row.memberId || null,
      totalAmount: Number(row.totalAmount || 0),
      billDate: formatDateTime(row.billDate),
      note: row.note || null,
      syncType: row.syncType || DEFAULT_SYNC_TYPE,
      severity: row.severity,
      message: row.message || null,
      data: parseJsonColumn(row.rawJson, {}) || {}
    }))
  };
};

const isTruthy = (value) => [true, 1, '1', 'true', 'TRUE'].includes(value);

/**
 * Simpan payload push epicExport ke tabel staging (belum menyentuh
 * `transaction`). Baris ERROR memblokir commit, WARNING hanya perlu review.
 */
const stageChecks = async (payload = {}) => {
  const source = clip(String(payload.source || DEFAULT_SOURCE).trim() || DEFAULT_SOURCE, 50);
  const outletCode = normaliseOutletCode(
    payload.outletCode || payload.outlet || process.env.EPICPOS_DEFAULT_OUTLET
  );
  const window = payload.window && typeof payload.window === 'object' ? payload.window : {};
  const windowStart = normaliseWindowDate(window.startDate, 'window.startDate');
  const windowEnd = normaliseWindowDate(window.endDate, 'window.endDate');
  const inputRows = payload.rows;

  if (!Array.isArray(inputRows) || inputRows.length === 0) {
    throw httpError('rows wajib berisi minimal 1 baris check', 422);
  }

  if (inputRows.length > MAX_ROWS_PER_REQUEST) {
    throw httpError(
      `rows melebihi batas ${MAX_ROWS_PER_REQUEST} baris per request; pecah payload di epicExport`,
      422
    );
  }

  const knownMembers = await resolveMemberIds(
    inputRows.map((row) => (row && typeof row === 'object' ? row.memberId : ''))
  );
  const { rows: stagedRows, duplicateBills, unknownMembers } = buildStagedRows(
    inputRows,
    knownMembers
  );

  const errorCount = stagedRows.filter((row) => row.severity === 'ERROR').length;
  const warningCount = stagedRows.filter((row) => row.severity === 'WARNING').length;
  const fingerprint = buildFingerprint({
    source,
    outletCode,
    windowStart,
    windowEnd,
    bills: stagedRows.map((row) => row.bill).filter(Boolean)
  });

  const duplicates = await query(
    `SELECT id, status, created_at
       FROM epicpos_sync_batch
      WHERE fingerprint = ?
      ORDER BY id DESC
      LIMIT 1`,
    [fingerprint]
  );

  const override = isTruthy(payload.override);

  if (duplicates.length > 0 && !override) {
    throw httpError(
      `Batch #${duplicates[0].id} (${duplicates[0].status}) berisi data yang sama sudah pernah dikirim. Kirim override=true untuk tetap membuat batch baru.`,
      409,
      {
        existingBatchId: Number(duplicates[0].id),
        status: duplicates[0].status,
        createdAt: formatDateTime(duplicates[0].created_at)
      }
    );
  }

  const actor = clip(String(payload.actor || 'epicExport').trim() || 'epicExport', 100);
  const pool = await getPool();
  const connection = await pool.getConnection();
  let batchId;

  try {
    await connection.beginTransaction();

    const [result] = await connection.query(
      `INSERT INTO epicpos_sync_batch
         (source, outletCode, windowStart, windowEnd, fingerprint,
          row_count, error_count, warning_count, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'STAGED', ?)`,
      [
        source,
        outletCode,
        windowStart,
        windowEnd,
        fingerprint,
        stagedRows.length,
        errorCount,
        warningCount,
        actor
      ]
    );

    batchId = Number(result.insertId);

    await bulkInsert(
      connection,
      'epicpos_check_daily',
      DAILY_ROW_COLUMNS,
      stagedRows.map((row) => ({ batchId, ...row }))
    );

    await connection.commit();
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      // Connection may already be rolled back; keep the original error.
    }

    throw error;
  } finally {
    connection.release();
  }

  if (isTruthy(payload.autoCommit) && errorCount === 0) {
    const commit = await commitBatch(batchId, { actor });
    const refreshed = await getBatch(batchId);

    return { ...refreshed, canCommit: false, duplicateBills, unknownMembers, commit };
  }

  const batch = await getBatch(batchId);

  return { ...batch, duplicateBills, unknownMembers };
};

/**
 * Upsert baris staging yang valid ke `transaction`.
 *
 * `transaction.bill` UNIQUE => commit ulang batch baru dengan bill yang sama
 * akan memperbarui baris lama (bukan duplikat), sama seperti import iGourmete.
 */
const commitBatch = async (batchId, options = {}) => {
  const pool = await getPool();
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT ${BATCH_SELECT} FROM epicpos_sync_batch WHERE id = ? FOR UPDATE`,
      [batchId]
    );

    if (rows.length === 0) {
      throw httpError(`EpixPOS batch ${batchId} not found`, 404);
    }

    const batch = rows[0];

    if (batch.status !== 'STAGED') {
      throw httpError(
        `Batch ${batchId} is ${batch.status}; only a STAGED batch can be committed.`,
        409
      );
    }

    if (Number(batch.error_count) > 0) {
      throw httpError(
        `Batch ${batchId} masih punya ${batch.error_count} baris ERROR. Perbaiki data di POS lalu push ulang.`,
        409
      );
    }

    const [dailyRows] = await connection.query(
      `SELECT rowNo, checkUid, bill, memberId, totalAmount, billDate, note, syncType
         FROM epicpos_check_daily
        WHERE batchId = ? AND severity <> 'ERROR'
        ORDER BY rowNo ASC, id ASC`,
      [batchId]
    );

    const merchantId = resolveMerchantId(batch.outletCode);
    // Outlet pencatat transaksi diambil dari header staging, bukan dari baris check.
    const outletCode = clip(String(batch.outletCode || '').trim(), 250);
    // Insert vs update ditentukan dari kondisi `transaction` sebelum upsert.
    const existingBills = await fetchExistingBills(
      connection,
      dailyRows.map((row) => row.bill)
    );
    let inserted = 0;
    let updated = 0;

    for (const row of dailyRows) {
      // Lihat TRANSACTION_UPSERT_SQL: portable untuk MySQL 8.0.33 & MariaDB 10.4.
      const upsertParams = buildTransactionUpsertParams(row, merchantId, outletCode);

      // Jumlah param harus pas dengan jumlah `?` (MySQL 8 -> ER_WRONG_ARGUMENTS 1210).
      assertPlaceholderCount(TRANSACTION_UPSERT_SQL, upsertParams);

      // eslint-disable-next-line no-await-in-loop
      await connection.query(TRANSACTION_UPSERT_SQL, upsertParams);

      if (existingBills.has(row.bill)) {
        updated += 1;
      } else {
        inserted += 1;
        // Bill duplikat di batch yang sama: kemunculan berikutnya = update.
        existingBills.add(row.bill);
      }
    }

    const skipped = Math.max(0, Number(batch.row_count || 0) - dailyRows.length);
    const result = {
      batchId: Number(batchId),
      status: 'COMMITTED',
      outletCode: batch.outletCode,
      inserted,
      updated,
      skipped,
      transactions: {
        inserted,
        updated,
        skipped,
        syncType: DEFAULT_SYNC_TYPE,
        merchantId
      }
    };

    result.message =
      `Batch #${batchId} committed — ${inserted} transaction row(s) inserted` +
      (updated > 0 ? `, ${updated} updated` : '') +
      (skipped > 0 ? `, ${skipped} row(s) skipped` : '') +
      `.`;

    await connection.query(
      `UPDATE epicpos_sync_batch
          SET status = 'COMMITTED', committed_by = ?, committed_at = NOW(), commit_result = ?
        WHERE id = ? AND status = 'STAGED'`,
      [clip(options.actor, 100), JSON.stringify(result), batchId]
    );

    await connection.commit();

    return result;
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      // Connection may already be rolled back; keep the original error.
    }

    throw error;
  } finally {
    connection.release();
  }
};

const deleteBatch = async (batchId) => {
  const pool = await getPool();
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    const [rows] = await connection.query(
      'SELECT id, status FROM epicpos_sync_batch WHERE id = ? FOR UPDATE',
      [batchId]
    );

    if (rows.length === 0) {
      throw httpError(`EpixPOS batch ${batchId} not found`, 404);
    }

    if (rows[0].status !== 'STAGED') {
      throw httpError(
        `Batch ${batchId} is ${rows[0].status}; only a STAGED batch can be deleted.`,
        409
      );
    }

    const [result] = await connection.query(
      'DELETE FROM epicpos_check_daily WHERE batchId = ?',
      [batchId]
    );

    await connection.query('DELETE FROM epicpos_sync_batch WHERE id = ?', [batchId]);
    await connection.commit();

    return {
      batchId: Number(batchId),
      deletedRows: Number(result.affectedRows || 0)
    };
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      // Connection may already be rolled back; keep the original error.
    }

    throw error;
  } finally {
    connection.release();
  }
};

module.exports = {
  stageChecks,
  listBatches,
  getBatch,
  getBatchRows,
  commitBatch,
  deleteBatch
};
