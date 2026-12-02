const { query } = require('../../config/db');
const { success } = require('../../helpers/response');

const DEFAULT_PAGE_SIZE = 20;
const DATE_LITERAL = /^\d{4}-\d{2}-\d{2}$/;

// ===========================================================================
// SQL daftar + detail transaksi — SEMUA JOIN ADA DI SINI (satu tempat).
//
// Endpoint di router:
//   GET /api/admin/transactions           -> list (filter: search, type, outletCode, inputDateFrom/To = rentang billDate)
//   GET /api/admin/transactions/outlets   -> daftar outlet unik untuk dropdown filter
//   GET /api/admin/transactions/:id       -> detail
//
// Tabel `points` TIDAK lagi dibaca di endpoint ini (ledger point punya endpoint
// sendiri: `/api/admin/points`). Konsekuensinya response tidak lagi memuat
// pointIn / pointOut / pointRows / pointId / pointNote / tierName dan
// `type=point_in` tidak didukung lagi.
//
// Alias yang dipakai:
//   t  = transaction
//   m  = members
//   mc = merchant
//
// Kalau menambah LEFT JOIN baru (mis. outlet / merchant kedua):
//   1. tambahkan blok `LEFT JOIN ...` di penanda `-- >>> JOIN BARU <<<`;
//   2. tambahkan kolomnya di daftar SELECT (pakai COALESCE bila boleh null);
//   3. bila perlu difilter, tambahkan kondisinya di `buildFilter()`;
//   4. salin join yang sama ke `buildCountSql()` bila alias-nya dipakai di
//      WHERE supaya total paginasi cocok dengan rows.
// ===========================================================================
const buildListSql = (where, pageSize, offset) => `
SELECT
       t.id, t.bill, t.totalAmount, t.totalRedeem, t.redeemCode, t.approvalCode,
       t.billDate, t.note, t.syncType, t.status, t.outletCode,
       t.archived AS transactionArchived, t.inputDate, t.updateDate,
       NULLIF(CAST(t.memberId AS UNSIGNED), 0) AS memberId,
       t.merchantId,
       COALESCE(m.name,  '-')   AS memberName,
       COALESCE(m.email, '-')   AS memberEmail,
       COALESCE(m.phone, '-')   AS memberPhone,
       COALESCE(mc.name, '-')   AS merchantName
FROM transaction t
-- [JOIN 1] member & merchant
LEFT JOIN members  m  ON CAST(t.memberId AS UNSIGNED) = m.id
LEFT JOIN merchant mc ON t.merchantId = mc.id
-- >>> JOIN BARU <<< (tambahkan LEFT JOIN berikutnya di baris ini)
WHERE ${where}
ORDER BY t.id DESC
LIMIT ${Number(pageSize)} OFFSET ${Number(offset)}`;

// Count wajib memakai JOIN yang sama dengan `buildListSql()` (saat ini hanya
// `m` & `mc`, karena keduanya dipakai di WHERE: search & guard member).
const buildCountSql = (where) => `
SELECT COUNT(*) AS total
FROM transaction t
LEFT JOIN members  m  ON CAST(t.memberId AS UNSIGNED) = m.id
LEFT JOIN merchant mc ON t.merchantId = mc.id
WHERE ${where}`;

const SEARCH_CLAUSE = '(t.bill LIKE ? OR t.note LIKE ? OR t.redeemCode LIKE ? OR m.name LIKE ? OR mc.name LIKE ?)';

// Sumber dropdown "Select Outlet" di admin. `t.presence = 1` disamakan dengan
// filter list supaya outlet yang muncul di dropdown selalu punya baris yang
// bisa ditampilkan; `outletCode` kosong/NULL dibuang.
const OUTLETS_SQL = `
SELECT t.outletCode AS outletCode
FROM transaction t
WHERE t.presence = 1 AND t.outletCode IS NOT NULL AND t.outletCode <> ''
GROUP BY t.outletCode
ORDER BY t.outletCode ASC`;

// Menampilkan SQL final supaya gampang saat merevisi JOIN:
//   - log server: jalankan dengan env DEBUG_SQL=1
//     (PowerShell: $env:DEBUG_SQL='1'; npm run dev)
//   - atau tambahkan `?debugSql=1` pada request -> response ikut memuat
//     `sql: { count, list }` dan `params` yang benar-benar dieksekusi.
const isDebugSql = (req) => process.env.DEBUG_SQL === '1' || String(req?.query?.debugSql || '') === '1';

const logQuery = (req, label, sql, params) => {
  if (!isDebugSql(req)) {
    return;
  }

  console.log(`\n[admin.transactions] ${label}\n${sql.trim()}\n-- params: ${JSON.stringify(params)}\n`);
};

const buildFilter = (req) => {
  const search        = req.query.search ? `%${req.query.search}%` : null;
  const type          = req.query.type || ''; // hanya 'redeem' (lihat catatan di bawah)
  const outletCode    = req.query.outletCode ? String(req.query.outletCode).trim() : '';

  // `inputDateFrom` / `inputDateTo` adalah nama parameter rentang tanggal yang
  // sudah dipakai klien admin (pola sama dengan `admin.points.controller.js`),
  // tetapi yang difilter adalah **bill date** (`t.billDate` = tanggal nota dari
  // POS; kolom DATE di tabel admin), bukan `t.inputDate` (tanggal baris masuk
  // server yang hanya dipakai untuk audit). Filter tanggal = kemarin s/d hari
  // ini akan menghitung transaksi berdasarkan tanggal bill-nya.
  const inputDateFrom = req.query.inputDateFrom ? String(req.query.inputDateFrom) : '';
  const inputDateTo   = req.query.inputDateTo   ? String(req.query.inputDateTo)   : '';

  if (inputDateFrom && !DATE_LITERAL.test(inputDateFrom)) {
    const err = new Error('inputDateFrom must be in YYYY-MM-DD format');
    err.statusCode = 422;
    throw err;
  }

  if (inputDateTo && !DATE_LITERAL.test(inputDateTo)) {
    const err = new Error('inputDateTo must be in YYYY-MM-DD format');
    err.statusCode = 422;
    throw err;
  }

  // Transaksi tanpa member (`memberId` NULL / '' / '0') tidak perlu ditampilkan
  // di ledger. CAST('' AS UNSIGNED) = 0 dan CAST(NULL AS UNSIGNED) = NULL,
  // jadi satu kondisi ini menutup semua kasus tersebut.
  const whereClauses = ['t.presence = 1', 'COALESCE(CAST(t.memberId AS UNSIGNED), 0) > 0'];
  const params = [];

  if (type === 'point_in') {
    // Dulu memakai agregat `points`; tabel itu tidak lagi dibaca di sini, jadi
    // ditolak eksplisit agar klien tidak menerima hasil yang salah.
    const err = new Error("type=point_in is no longer supported; use type=redeem or /api/admin/points");
    err.statusCode = 422;
    throw err;
  }

  if (type === 'redeem') {
    whereClauses.push('t.totalRedeem > 0');
  }

  // Filter outlet persis (dropdown "Select Outlet"). Nilai kosong = semua outlet.
  if (outletCode) {
    whereClauses.push('t.outletCode = ?');
    params.push(outletCode);
  }

  if (search) {
    whereClauses.push(SEARCH_CLAUSE);
    params.push(search, search, search, search, search);
  }

  // Rentang tanggal berdasarkan BILL DATE (`t.billDate`), bukan `t.inputDate`,
  // supaya hasil filter konsisten dengan tanggal yang tampil di tabel admin.
  if (inputDateFrom) {
    whereClauses.push('DATE(t.billDate) >= ?');
    params.push(inputDateFrom);
  }

  if (inputDateTo) {
    whereClauses.push('DATE(t.billDate) <= ?');
    params.push(inputDateTo);
  }

  return { where: whereClauses.join(' AND '), params };
};

const list = async (req, res, next) => {
  try {
    const page     = Math.max(1, parseInt(req.query.page)     || 1);
    const pageSize = Math.min(100, parseInt(req.query.pageSize) || DEFAULT_PAGE_SIZE);
    const offset   = (page - 1) * pageSize;
    const { where, params } = buildFilter(req);

    const countSql = buildCountSql(where);
    logQuery(req, 'COUNT SQL', countSql, params);

    const countRows = await query(countSql, params);
    const total = countRows[0].total;

    const listSql = buildListSql(where, pageSize, offset);
    logQuery(req, 'LIST SQL', listSql, params);

    const rows = await query(listSql, params);

    const payload = { total, page, pageSize, rows };

    if (isDebugSql(req)) {
      payload.sql = { count: countSql.trim(), list: listSql.trim() };
      payload.params = params;
    }

    return success(res, payload, 'Transactions fetched');
  } catch (err) {
    return next(err);
  }
};

const detail = async (req, res, next) => {
  try {
    const id = parseInt(req.params.id);

    if (!Number.isInteger(id) || id <= 0) {
      const err = new Error('Invalid transaction id');
      err.statusCode = 422;
      return next(err);
    }

    const detailSql = buildListSql('t.id = ? AND t.presence = 1', 1, 0);
    logQuery(req, 'DETAIL SQL', detailSql, [id]);

    const rows = await query(detailSql, [id]);

    if (rows.length === 0) {
      const err = new Error('Transaction not found');
      err.statusCode = 404;
      return next(err);
    }

    return success(res, rows[0], 'Transaction detail fetched');
  } catch (err) {
    return next(err);
  }
};

// GET /api/admin/transactions/outlets
// Balasan: { total, rows: ["OUTLET_A", "OUTLET_B", ...] } — dipakai dropdown
// "Select Outlet" di admin (urut A-Z, tanpa outlet kosong).
const outlets = async (req, res, next) => {
  try {
    logQuery(req, 'OUTLETS SQL', OUTLETS_SQL, []);

    const rows = await query(OUTLETS_SQL);
    const list = rows.map((row) => String(row.outletCode));

    return success(res, { total: list.length, rows: list }, 'Transaction outlets fetched');
  } catch (err) {
    return next(err);
  }
};

module.exports = { list, detail, outlets };
