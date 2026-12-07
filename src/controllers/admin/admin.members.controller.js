const { query } = require('../../config/db');
const { success } = require('../../helpers/response');

const DEFAULT_PAGE_SIZE = 20;

// `birthdate`/`jointDate` dibaca mysql2 sebagai `Date` (kolom DATE) atau string
// 'YYYY-MM-DD' (kolom VARCHAR). Tanggal nol '0000-00-00' menjadi `Invalid Date`,
// yang kalau dikirim apa adanya tampil "Invalid Date" di UI. Normalisasi ke
// 'YYYY-MM-DD' atau null agar halaman detail cukup menampilkan '-' bila kosong.
const pad2 = (value) => String(value).padStart(2, '0');

const formatDateOnly = (value) => {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return null;
    }

    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  }

  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim());
  return match && match[1] !== '0000-00-00' ? match[1] : null;
};

const list = async (req, res, next) => {
  try {
    const page     = Math.max(1, parseInt(req.query.page)     || 1);
    const pageSize = Math.min(100, parseInt(req.query.pageSize) || DEFAULT_PAGE_SIZE);
    const search   = req.query.search   ? `%${req.query.search}%`   : null;
    const tierId   = req.query.tierId   ? parseInt(req.query.tierId) : null;
    const offset   = (page - 1) * pageSize;

    let whereClauses = ['m.presence = 1'];
    const params = [];

    if (search) {
      whereClauses.push('(m.name LIKE ? OR m.email LIKE ? OR m.phone LIKE ?)');
      params.push(search, search, search);
    }
    if (tierId) {
      whereClauses.push('m.tierId = ?');
      params.push(tierId);
    }

    const where = whereClauses.join(' AND ');

    const countRows = await query(
      `SELECT COUNT(*) AS total FROM members m WHERE ${where}`,
      params
    );
    const total = countRows[0].total;

    const q =  `SELECT m.id, m.name, m.email, m.phone, m.birthdate, m.tierId, m.status, m.activated,
              m.verified, m.inputDate, m.updateDate,
              COALESCE(t.name, '') AS tierName,
              (select sum(t.totalAmount) from transaction t where t.memberId = m.id and t.presence = 1) as totalTransactions
       FROM members m
       LEFT JOIN tier t ON m.tierId = t.id
       WHERE ${where}
       ORDER BY m.id DESC
       LIMIT ${Number(pageSize)} OFFSET ${Number(offset)}`;
    const rows = await query(
     q,
      params
    );
    console.log(q);

    return success(res, { total, page, pageSize, rows }, 'Members fetched');
  } catch (err) {
    return next(err);
  }
};

const detail = async (req, res, next) => {
  try {
    // `members.id` adalah VARCHAR (kode 20 digit), jadi jangan di-parse menjadi angka:
    // parseInt membuang leading zero dan gagal untuk ID non-numerik.
    const id = String(req.params.id || '').trim();

    if (!id) {
      const err = new Error('Member not found');
      err.statusCode = 404;
      return next(err);
    }

    const members = await query(
      `SELECT m.id, m.name, m.email, m.phone, m.birthdate, m.address, m.sex, m.jointDate,
              m.tierId, m.status, m.activated, m.verified, m.inputDate, m.updateDate,
              COALESCE(t.name, '') AS tierName
       FROM members m
       LEFT JOIN tier t ON m.tierId = t.id
       WHERE m.id = ? AND m.presence = 1
       LIMIT 1`,
      [id]
    );

    if (members.length === 0) {
      const err = new Error('Member not found');
      err.statusCode = 404;
      return next(err);
    }

    const balanceRows = await query(
      `SELECT
         COALESCE(SUM(pointIn),  0) AS totalPointIn,
         COALESCE(SUM(pointOut), 0) AS totalPointOut,
         COALESCE(SUM(pointIn) - SUM(pointOut), 0) AS balance
       FROM points
       WHERE memberId = ? AND archived = 0 AND presence = 1`,
      [id]
    );

    const history = await query(
      `SELECT p.id, p.transactionId, p.pointIn, p.pointOut, p.transactionDate,
              p.note, p.archived,
              COALESCE(t.bill, '') AS bill,
              COALESCE(t.totalAmount, 0) AS totalAmount,
              COALESCE(mc.name, '') AS merchantName
       FROM points p
       LEFT JOIN transaction t  ON p.transactionId = t.id
       LEFT JOIN merchant   mc ON p.merchantId    = mc.id
       WHERE p.memberId = ? AND p.presence = 1
       ORDER BY p.id DESC
       LIMIT 50`,
      [id]
    );

    const voucherHistory = await query(
      `SELECT mv.id, mv.voucherId, mv.barcode, mv.amount, mv.expiredDate,
              mv.used, mv.usedDate, mv.usedMarchantId,
              mv.inputDate, mv.updateDate,
              COALESCE(v.name, '-') AS voucherName,
              COALESCE(v.pointsRequired, 0) AS pointsRequired,
              COALESCE(v.pointsAmount, 0) AS pointsAmount,
              COALESCE(usedMerchant.name, '-') AS usedMerchantName
       FROM members_voucher mv
       LEFT JOIN voucher v ON mv.voucherId = v.id
       LEFT JOIN merchant usedMerchant ON mv.usedMarchantId = usedMerchant.id
       WHERE mv.memberId = ? AND mv.presence = 1
       ORDER BY mv.id DESC
       LIMIT 50`,
      [id]
    );

    // Riwayat transaksi member (maks 50 terbaru). `transaction.memberId` adalah
    // kode member berbentuk string, jadi dicocokkan persis dengan `members.id`
    // (sama seperti agregat `totalTransactions` di `list()`); transaksi tanpa
    // member (`''` / `'0'`) otomatis tidak ikut.
    const transactionHistory = await query(
      `SELECT t.id, t.bill, t.billDate, t.totalAmount, t.totalRedeem,
              t.redeemCode, t.approvalCode, t.status, t.syncType, t.outletCode, t.note,
              COALESCE(mc.name, '-') AS merchantName
       FROM transaction t
       LEFT JOIN merchant mc ON t.merchantId = mc.id
       WHERE t.memberId = ? AND t.presence = 1
       ORDER BY t.id DESC
       LIMIT 50`,
      [id]
    );

    const member = {
      ...members[0],
      birthdate: formatDateOnly(members[0].birthdate),
      jointDate: formatDateOnly(members[0].jointDate)
    };

    return success(res, {
      member,
      balance: balanceRows[0],
      history,
      voucherHistory,
      transactionHistory
    }, 'Member detail fetched');
  } catch (err) {
    return next(err);
  }
};

module.exports = { list, detail };
