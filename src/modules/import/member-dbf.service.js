const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const { getPool, query, assertPlaceholderCount } = require('../../config/db');
const { parseIgourmeteDbf, parseDateValue } = require('./igourmete-dbf.parser');

// Import file DBF `Member` (master member EpixPOS) -> tabel `members`, TANPA
// staging. Alasannya: profil member idempotent terhadap kode member `id`
// (PRIMARY KEY), tidak menyentuh ledger transaksi/poin, dan bisa diulang tanpa
// efek samping. Staging (`dbf_import_batch`) hanya dipakai untuk data check /
// transaksi yang perlu direview dan di-dedup per `bill`.
//
// Kontrak API: server/AI-agent/member-dbf-import.md
const CHUNK_SIZE = 500;
const PREVIEW_LIMIT = 20;
const MAX_ISSUES = 50;

const MEMBER_ID_MAX_LENGTH = 50;
const PHONE_MAX_LENGTH = 50;
const EMAIL_MAX_LENGTH = 190;
const NAME_MAX_LENGTH = 120;
const ADDRESS_MAX_LENGTH = 500;
const SEX_MAX_LENGTH = 10;
const TIER_ID_MAX = 255;

// `members.birthdate` NOT NULL; DOB kosong/tidak valid memakai default tabel.
const DEFAULT_BIRTHDATE = '1990-01-01';
const MIN_BIRTH_YEAR = 1900;

const bcryptSaltRounds = (() => {
  const parsed = Number(process.env.BCRYPT_SALT_ROUNDS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
})();

/**
 * Nama kolom DBF kandidat untuk setiap field logis.
 *
 * Nama kolom `Member.dbf` EpixPOS sudah dikonfirmasi lewat `dryRun=1`:
 * `FMEMBER`, `FNAME`, `FPHONE1`, `FDELIADDR1`, `FDOB`, `FSEX`, `FJOINDATE`,
 * `FMCLASS`. Nama lain dipertahankan sebagai cadangan untuk file DBF dari POS
 * lain: nama yang benar-benar ada di file dipakai, sisanya dilewati.
 */
const FIELD_CANDIDATES = {
  id: ['FMEMBER', 'FMEMBERID', 'FMEMBER_ID', 'MEMBERID', 'MEMBER_ID', 'FKODE', 'FCODE', 'CODE'],
  name: ['FNAME', 'FNAMA', 'FNAMALENGKAP', 'FDISPLAYNAME', 'FULLNAME', 'DISPLAYNAME', 'NAME'],
  firstName: ['FIRSTNAME', 'FNAMADEPAN'],
  lastName: ['LASTNAME', 'FNAMABELAKANG'],
  // EpixPOS menyimpan nomor member di `FPHONE1` (`FPHONE2`/`FPHONE3` = nomor
  // cadangan, dipakai bila `FPHONE1` kosong).
  phone: [
    'FPHONE1',
    'FPHONE2',
    'FPHONE3',
    'FPHONE',
    'FMOBILE',
    'FMOBILENO',
    'FHANDPHONE',
    'FTELP',
    'FTELEPON',
    'FNOTELP',
    'FTEL',
    'MOBILE',
    'MOBILENO',
    'PHONE'
  ],
  email: ['FEMAIL', 'FEMAILADDRESS', 'EMAIL'],
  birthdate: ['FDOB', 'FBIRTHDATE', 'FBIRTHDAY', 'FTGLLAHIR', 'FTANGGALLAHIR', 'DOB', 'BIRTHDATE'],
  address: ['FDELIADDR1', 'FADDRESS', 'FADDR', 'FALAMAT', 'FALAMAT1', 'ADDRESS', 'STREET'],
  sex: ['FSEX', 'FGENDER', 'SEX', 'GENDER'],
  jointDate: [
    'FJOINDATE',
    'FJOINTDATE',
    'FJOIN',
    'FTGLJOIN',
    'FTANGGALJOIN',
    'JOINDATE',
    'REGDATE'
  ],
  tierId: ['FMCLASS', 'FMEMBERCLASS', 'FCLASS', 'FMEMBERTYPE', 'MEMBERTYPE', 'CLASSID', 'TIERID']
};

const httpError = (message, statusCode, details) => {
  const error = new Error(message);
  error.statusCode = statusCode;

  if (details) {
    error.details = details;
  }

  return error;
};

const text = (value) => String(value === null || value === undefined ? '' : value).trim();

const clip = (value, maxLength) => {
  const value2 = text(value);
  return value2.length > maxLength ? value2.slice(0, maxLength) : value2;
};

const normaliseMemberId = (value) => {
  const code = text(value);

  // POS memakai '0' sebagai placeholder "tidak ada data".
  if (!code || code === '0') {
    return '';
  }

  return code;
};

// Mengikuti normalisasi `sync/epicpos-members.service.js` (server tidak
// mempercayai nilai mentah DBF). Kembalian '' / 0 berarti "tidak ada data",
// sehingga pada UPDATE kolom lama tidak ditimpa nilai kosong.
const normaliseAddress = (value) => {
  const value2 = text(value);
  return clip(value2 === '0' ? '' : value2, ADDRESS_MAX_LENGTH);
};

const normaliseSex = (value) => {
  const value2 = text(value).toLowerCase();

  if (!value2 || value2 === '0') {
    return '';
  }

  if (value2 === 'm' || value2.startsWith('mal') || value2 === 'l' || value2.startsWith('lak')) {
    return 'Male';
  }

  if (value2 === 'f' || value2.startsWith('fem') || value2.startsWith('per')) {
    return 'Female';
  }

  return clip(value2.charAt(0).toUpperCase() + value2.slice(1), SEX_MAX_LENGTH);
};

// `FJOINDATE`/`FJOINTDATE` di `Member.dbf` EpixPOS bertipe Character berisi
// `YYYYMMDD` (bukan tipe D), sedangkan kolom bertipe D dikonversi parser menjadi
// `YYYY-MM-DD`. `parseDateValue` menangani Date, `YYYYMMDD`, dan `YYYY-MM-DD`
// sekaligus sehingga hasilnya selalu `YYYY-MM-DD` ('' bila kosong/tidak valid).
// Contoh: '20240115' -> '2024-01-15' (format DATE MySQL).
const normaliseJoinDate = (value) => parseDateValue(value) || '';

const normaliseTierId = (value) => {
  const digits = text(value).replace(/[^0-9]/g, '');

  if (!digits) {
    return 0;
  }

  const parsed = Number.parseInt(digits, 10);

  return Number.isFinite(parsed) && parsed >= 0 && parsed <= TIER_ID_MAX ? parsed : 0;
};

// null (bukan default) supaya UPDATE hanya menimpa birthdate bila DBF benar-benar
// punya tanggal lahir yang valid. `FDOB` di `Member.dbf` EpixPOS bertipe Character
// `YYYYMMDD` ('19851231'), jadi konversinya memakai `parseDateValue` yang juga
// menerima Date / `YYYY-MM-DD` dan memvalidasi tanggal mustahil (mis. 20230230).
const normaliseBirthdateOrNull = (value) => {
  const dateOnly = parseDateValue(value);

  if (!dateOnly) {
    return null;
  }

  return Number(dateOnly.slice(0, 4)) < MIN_BIRTH_YEAR ? null : dateOnly;
};

const toDateOnly = (value) => {
  if (!value) {
    return null;
  }

  // Kolom DATE dibaca mysql2 sebagai `Date` (local time) dan bisa jadi
  // `Invalid Date` untuk tanggal nol '0000-00-00'.
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return null;
    }

    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // Kolom VARCHAR(10) menyimpan 'YYYY-MM-DD'; ''/'0000-00-00' -> null.
  return parseDateValue(value);
};

const chunkRows = (rows, size) => {
  const chunks = [];

  for (let offset = 0; offset < rows.length; offset += size) {
    chunks.push(rows.slice(offset, offset + size));
  }

  return chunks;
};


/**
 * Petakan nama kolom DBF asli ke setiap field logis (case-insensitive).
 * Contoh: `{ id: 'FMEMBERID', address: 'FDELIADDR1', ... }`.
 */
const resolveMapping = (columnNames) => {
  const byUpper = new Map();

  for (const name of columnNames) {
    byUpper.set(String(name).toUpperCase(), name);
  }

  const mapping = {};

  for (const [logical, candidates] of Object.entries(FIELD_CANDIDATES)) {
    mapping[logical] =
      candidates.map((candidate) => byUpper.get(candidate)).find(Boolean) || null;
  }

  return mapping;
};

const readField = (data, mapping, logical) => {
  const field = mapping[logical];
  return field ? data[field] : undefined;
};

// Nomor cadangan EpixPOS: dicoba berurutan bila `FPHONE1` kosong / placeholder '0'.
// `resolveMapping` hanya memilih satu kolom per field logis, jadi kolom cadangan
// dibaca langsung dari record (case-insensitive).
const PHONE_FALLBACK_FIELDS = ['FPHONE2', 'FPHONE3'];

const firstFilledField = (data, fieldNames) => {
  const keys = Object.keys(data);

  for (const name of fieldNames) {
    const key = keys.find((item) => String(item).toUpperCase() === name);

    if (!key) {
      continue;
    }

    const value = text(data[key]);

    if (value && value !== '0') {
      return value;
    }
  }

  return '';
};

/** Normalisasi satu record DBF menjadi bentuk kolom `members`. */
const mapMemberRow = (row, mapping) => {
  const data = row.data || {};
  const rawId = text(readField(data, mapping, 'id'));
  const firstName = text(readField(data, mapping, 'firstName'));
  const lastName = text(readField(data, mapping, 'lastName'));
  const rawName =
    text(readField(data, mapping, 'name')) ||
    [firstName, lastName].filter(Boolean).join(' ').trim();
  const id = normaliseMemberId(rawId);

  // `members.phone` diambil dari DBF (`FPHONE1`), dengan nomor cadangan
  // (`FPHONE2`/`FPHONE3`) bila kolom utama kosong. Placeholder '0'/kosong
  // dianggap "tidak ada data" sehingga dipakai kode member supaya kolom UNIQUE
  // NOT NULL tetap terisi.
  const primaryPhone = text(readField(data, mapping, 'phone'));
  const rawPhone =
    primaryPhone && primaryPhone !== '0'
      ? primaryPhone
      : firstFilledField(data, PHONE_FALLBACK_FIELDS);

  return {
    rowNo: row.rowNo,
    deleted: Boolean(row.isDeleted),
    rawId,
    id,
    name: clip(rawName || id, NAME_MAX_LENGTH),
    phone: clip(rawPhone || id, PHONE_MAX_LENGTH),
    // true = nomor berasal dari DBF (bukan fallback kode member); UPDATE hanya
    // menimpa `phone` bila nomornya benar-benar ada di DBF.
    phoneFromDbf: Boolean(rawPhone),
    email: clip(text(readField(data, mapping, 'email')).toLowerCase() || id.toLowerCase(), EMAIL_MAX_LENGTH),
    birthdate: normaliseBirthdateOrNull(readField(data, mapping, 'birthdate')),
    address: normaliseAddress(readField(data, mapping, 'address')),
    sex: normaliseSex(readField(data, mapping, 'sex')),
    jointDate: normaliseJoinDate(readField(data, mapping, 'jointDate')),
    tierId: normaliseTierId(readField(data, mapping, 'tierId'))
  };
};

/**
 * Bandingkan baris DBF dengan baris `members` yang sudah ada.
 *
 * Hanya field yang BERBEDA dan TIDAK kosong di DBF yang masuk `SET`, sehingga
 * import ulang file yang sama tidak menimpa nilai baru dan tidak menimpa kolom
 * dengan string kosong. `id`/`email` tidak pernah di-update (unique key).
 * `phone` ikut di-update dari DBF (`FPHONE1`) asal nomornya benar-benar ada di
 * DBF dan belum dipakai member lain (`phoneBlocked`), karena `phone` UNIQUE.
 */
const buildUpdatePlan = (member, current, { phoneBlocked = false } = {}) => {
  const sets = [];
  const params = [];
  let phoneChanged = false;

  if (member.name && member.name !== text(current.name)) {
    sets.push('name = ?');
    params.push(member.name);
  }

  if (
    member.phoneFromDbf &&
    !phoneBlocked &&
    member.phone !== text(current.phone)
  ) {
    sets.push('phone = ?');
    params.push(member.phone);
    phoneChanged = true;
  }

  if (member.birthdate && member.birthdate !== toDateOnly(current.birthdate)) {
    sets.push('birthdate = ?');
    params.push(member.birthdate);
  }

  if (member.address && member.address !== text(current.address)) {
    sets.push('address = ?');
    params.push(member.address);
  }

  if (member.sex && member.sex !== text(current.sex)) {
    sets.push('sex = ?');
    params.push(member.sex);
  }

  // `jointDate` bisa DATE (dibaca mysql2 sebagai `Date` di local time) atau
  // VARCHAR(10) 'YYYY-MM-DD'; bandingkan sebagai tanggal, bukan teks mentah.
  const currentJointDate = toDateOnly(current.jointDate) || '';

  if (member.jointDate && member.jointDate !== currentJointDate) {
    sets.push('jointDate = ?');
    params.push(member.jointDate);
  }

  if (member.tierId > 0 && member.tierId !== Number(current.tierId || 0)) {
    sets.push('tierId = ?');
    params.push(member.tierId);
  }

  return { changed: sets.length > 0, sets, params, phoneChanged };
};

/**
 * Baca member yang sudah ada berdasarkan id/phone/email sekaligus.
 * `phone`/`email` dipakai untuk mendeteksi bentrok unique sebelum INSERT.
 */
const loadExistingMembers = async (rows) => {
  const existingById = new Map();
  const ownerByPhone = new Map();
  const ownerByEmail = new Map();

  for (const chunk of chunkRows(rows, CHUNK_SIZE)) {
    const ids = chunk.map((row) => row.id);
    const phones = chunk.map((row) => row.phone);
    const emails = chunk.map((row) => row.email);
    const placeholders = chunk.map(() => '?').join(', ');

    // eslint-disable-next-line no-await-in-loop
    const found = await query(
      `SELECT id, phone, email, name, birthdate, address, sex, jointDate, tierId
         FROM members
        WHERE id IN (${placeholders})
           OR phone IN (${placeholders})
           OR email IN (${placeholders})`,
      [...ids, ...phones, ...emails]
    );

    for (const member of found) {
      const memberId = String(member.id || '');

      existingById.set(memberId.toLowerCase(), member);
      ownerByPhone.set(String(member.phone || '').toLowerCase(), memberId);
      ownerByEmail.set(String(member.email || '').toLowerCase(), memberId);
    }
  }

  return { existingById, ownerByPhone, ownerByEmail };
};


/**
 * Tentukan aksi per baris: insert / update / unchanged / conflict.
 *
 * Bentrok dicek terhadap unique `id`/`phone`/`email` milik member lain.
 * `phone` diperlakukan khusus karena nomornya diambil dari DBF (`FPHONE1`) dan
 * di POS sering dipakai bersama (satu keluarga):
 *   - INSERT: nomor yang sudah dipakai member lain / baris lain tidak dipakai,
 *     tetapi member tetap di-insert memakai kode member sebagai `phone`
 *     (dihitung `phoneFallback`) supaya datanya tidak hilang.
 *   - UPDATE: `phone` tidak ditimpa bila nomornya sudah dipakai member lain.
 * `email` yang bentrok tetap dilaporkan `conflict` (baris dilewati).
 */
const classifyCandidates = (candidates, { existingById, ownerByPhone, ownerByEmail }) => {
  // Nomor yang sudah "diklaim" pada proses ini (DB + baris sebelumnya di file).
  const claimedPhones = new Map();
  const insertEmails = new Set();
  const plans = [];
  const issues = [];
  let phoneFallback = 0;

  for (const member of candidates) {
    const idKey = member.id.toLowerCase();
    const current = existingById.get(idKey);
    const phoneKey = member.phone.toLowerCase();
    const phoneOwner = ownerByPhone.get(phoneKey) || claimedPhones.get(phoneKey);
    const phoneBlocked = Boolean(phoneOwner) && String(phoneOwner).toLowerCase() !== idKey;

    if (current) {
      const plan = buildUpdatePlan(member, current, { phoneBlocked });
      plans.push({ member, action: plan.changed ? 'update' : 'unchanged', plan });

      if (phoneBlocked && member.phoneFromDbf && member.phone !== text(current.phone)) {
        issues.push({
          rowNo: member.rowNo,
          id: member.id,
          message: `phone ${member.phone} sudah dipakai member ${phoneOwner}; phone tidak ditimpa`
        });
      } else if (plan.phoneChanged) {
        claimedPhones.set(phoneKey, idKey);
      }

      continue;
    }

    const emailKey = member.email.toLowerCase();
    const emailOwner = ownerByEmail.get(emailKey);
    const emailBlocked = Boolean(emailOwner) && String(emailOwner).toLowerCase() !== idKey;

    if (emailBlocked || insertEmails.has(emailKey)) {
      plans.push({ member, action: 'conflict', plan: null });
      issues.push({
        rowNo: member.rowNo,
        id: member.id,
        message: emailBlocked
          ? `email sudah dipakai member ${emailOwner}`
          : 'email duplikat di file'
      });
      continue;
    }

    if (phoneBlocked) {
      // `members.phone` UNIQUE: nomor keluarga tidak bisa dipakai dua kali.
      // Member tetap disimpan dengan kode member sebagai `phone`.
      issues.push({
        rowNo: member.rowNo,
        id: member.id,
        message: `phone ${member.phone} sudah dipakai member ${phoneOwner}; memakai kode member`
      });
      member.phone = clip(member.id, PHONE_MAX_LENGTH);
      member.phoneFromDbf = false;
      phoneFallback += 1;
    }

    insertEmails.add(emailKey);
    claimedPhones.set(member.phone.toLowerCase(), idKey);
    plans.push({ member, action: 'insert', plan: null });
  }

  return { plans, issues, phoneFallback };
};

/**
 * POST /api/admin/members/import-dbf
 *
 * `dryRun = true` hanya mengembalikan preview + rencana aksi tanpa menulis.
 * `dryRun = false` menjalankan INSERT member baru dan UPDATE profil member yang
 * sudah ada dalam satu transaksi (rollback bila ada error).
 */
const importMemberDbf = async ({ buffer, fileName, encoding, actor, dryRun = false } = {}) => {
  const parsed = await parseIgourmeteDbf(buffer, { encoding: encoding || 'auto' });
  const columnNames = parsed.columns.map((column) => column.name);
  const mapping = resolveMapping(columnNames);

  if (!mapping.id) {
    throw httpError(
      'Kolom kode member tidak ditemukan di file DBF. Diharapkan salah satu dari: ' +
        `${FIELD_CANDIDATES.id.join(', ')}. Kolom yang ada: ${columnNames.join(', ')}.`,
      422,
      { columns: columnNames, candidates: FIELD_CANDIDATES.id }
    );
  }

  const mapped = parsed.rows.map((row) => mapMemberRow(row, mapping));
  const invalid = [];
  const issues = [];
  const seenIds = new Map();
  let deleted = 0;
  const candidates = [];

  for (const member of mapped) {
    if (member.deleted) {
      deleted += 1;
      continue;
    }

    if (!member.id) {
      invalid.push(member);
      issues.push({ rowNo: member.rowNo, id: null, message: 'kode member kosong / "0"' });
      continue;
    }

    if (member.rawId.length > MEMBER_ID_MAX_LENGTH) {
      invalid.push(member);
      issues.push({
        rowNo: member.rowNo,
        id: null,
        message: `kode member ${member.rawId.length} karakter (maks ${MEMBER_ID_MAX_LENGTH})`
      });
      continue;
    }

    const idKey = member.id.toLowerCase();

    if (seenIds.has(idKey)) {
      invalid.push(member);
      issues.push({
        rowNo: member.rowNo,
        id: member.id,
        message: `kode member duplikat di file (sama dengan baris ${seenIds.get(idKey)})`
      });
      continue;
    }

    seenIds.set(idKey, member.rowNo);
    candidates.push(member);
  }


  const existing = await loadExistingMembers(candidates);
  const classified = classifyCandidates(candidates, existing);
  issues.push(...classified.issues);

  const counts = {
    insert: classified.plans.filter((item) => item.action === 'insert').length,
    update: classified.plans.filter((item) => item.action === 'update').length,
    unchanged: classified.plans.filter((item) => item.action === 'unchanged').length,
    conflict: classified.plans.filter((item) => item.action === 'conflict').length
  };

  const preview = classified.plans.slice(0, PREVIEW_LIMIT).map((item) => ({
    rowNo: item.member.rowNo,
    id: item.member.id,
    name: item.member.name || null,
    phone: item.member.phone || null,
    email: item.member.email || null,
    birthdate: item.member.birthdate,
    address: item.member.address || null,
    sex: item.member.sex || null,
    jointDate: item.member.jointDate || null,
    tierId: item.member.tierId,
    action: item.action
  }));

  const base = {
    fileName: clip(fileName, 255) || 'Member.dbf',
    actor: clip(actor, 100) || null,
    encoding: parsed.encoding,
    dryRun: Boolean(dryRun),
    recordCount: parsed.recordCount,
    rowCount: parsed.rowCount,
    columns: columnNames,
    mapping,
    deleted,
    invalid: invalid.length,
    candidates: candidates.length,
    inserted: 0,
    updated: 0,
    unchanged: counts.unchanged,
    conflicted: counts.conflict,
    // Baris insert yang nomor DBF-nya (`FPHONE1`) sudah dipakai member lain
    // sehingga disimpan memakai kode member sebagai `phone`.
    phoneFallback: classified.phoneFallback,
    skipped: deleted + invalid.length,
    planned: counts,
    preview,
    issues: issues.slice(0, MAX_ISSUES)
  };

  if (dryRun) {
    return {
      ...base,
      message:
        `Preview ${base.fileName}: ${counts.insert} insert, ${counts.update} update, ` +
        `${counts.unchanged} unchanged, ${counts.conflict} conflict` +
        (base.phoneFallback > 0 ? `, ${base.phoneFallback} phone bersama` : '') +
        ' — belum ada yang disimpan.'
    };
  }

  const rowsToInsert = classified.plans
    .filter((item) => item.action === 'insert')
    .map((item) => item.member);
  const rowsToUpdate = classified.plans.filter((item) => item.action === 'update');

  const pool = await getPool();
  const connection = await pool.getConnection();
  let inserted = 0;
  let updated = 0;

  try {
    await connection.beginTransaction();

    if (rowsToInsert.length > 0) {
      // `password_hash` NOT NULL tanpa default: hash bcrypt dari password acak
      // yang langsung dibuang (sama seperti sync EpixPOS & import Igourmate).
      const passwordHash = await bcrypt.hash(
        crypto.randomBytes(16).toString('hex'),
        bcryptSaltRounds
      );

      for (const chunk of chunkRows(rowsToInsert, CHUNK_SIZE)) {
        const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)').join(', ');
        const params = [];

        for (const row of chunk) {
          params.push(
            row.id,
            row.phone,
            row.email,
            row.name,
            row.birthdate || DEFAULT_BIRTHDATE,
            row.address || null,
            row.sex,
            row.jointDate,
            row.tierId,
            passwordHash
          );
        }

        // eslint-disable-next-line no-await-in-loop
        const [result] = await connection.query(
          `INSERT IGNORE INTO members
             (id, phone, email, name, birthdate, address, sex, jointDate, tierId,
              password_hash, verified, activated)
           VALUES ${placeholders}`,
          params
        );

        inserted += Number(result.affectedRows || 0);
      }
    }

    for (const item of rowsToUpdate) {
      const plan = item.plan;
      const sql = `UPDATE members SET ${[...plan.sets, 'updateDate = NOW()'].join(', ')} WHERE id = ?`;
      const params = [...plan.params, item.member.id];

      assertPlaceholderCount(sql, params);

      // eslint-disable-next-line no-await-in-loop
      const [result] = await connection.query(sql, params);

      if (Number(result.affectedRows || 0) > 0) {
        updated += 1;
      }
    }

    await connection.commit();
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      // Connection mungkin sudah rollback; pertahankan error asli.
    }

    connection.release();
    throw error;
  }

  connection.release();

  // Baris insert yang ditolak `INSERT IGNORE` = bentrok unique yang lolos pra-cek.
  const conflicted = counts.conflict + Math.max(0, rowsToInsert.length - inserted);
  const unchanged = counts.unchanged + Math.max(0, rowsToUpdate.length - updated);

  return {
    ...base,
    inserted,
    updated,
    unchanged,
    conflicted,
    message:
      `Import ${base.fileName}: ${inserted} member baru, ${updated} diperbarui` +
      (unchanged > 0 ? `, ${unchanged} tidak berubah` : '') +
      (conflicted > 0 ? `, ${conflicted} bentrok id/email/phone` : '') +
      (base.phoneFallback > 0 ? `, ${base.phoneFallback} phone bersama memakai kode member` : '') +
      (base.skipped > 0 ? `, ${base.skipped} baris dilewati` : '') +
      '.'
  };
};

module.exports = {
  importMemberDbf,
  resolveMapping,
  FIELD_CANDIDATES
};

