const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const { query } = require('../../config/db');
const { httpError, clip } = require('./epicpos.helpers');

// Sinkronisasi member EpixPOS (SQL Server `Member`) -> `members` (MySQL).
// Tidak ada staging: baris baru langsung di-INSERT, member yang sudah ada
// (id sama) dilewati. Kontrak: server/AI-agent/epicpos-member-sync.md.
const DEFAULT_SOURCE = 'EpixPOS';
const MAX_ROWS_PER_REQUEST = 500;
const CHUNK_SIZE = 500;
const MAX_DETAILS = 50;

const MEMBER_ID_MAX_LENGTH = 50;
const PHONE_MAX_LENGTH = 50;
const EMAIL_MAX_LENGTH = 190;
const NAME_MAX_LENGTH = 120;
const ADDRESS_MAX_LENGTH = 500;
const SEX_MAX_LENGTH = 10;
const TIER_ID_MAX = 255;
const DATABASE_MAX_LENGTH = 128;

// Kolom `members.birthdate` NOT NULL; nilai DOB kosong/tidak valid memakai
// default tabel (sama dengan skema `members`).
const DEFAULT_BIRTHDATE = '1990-01-01';
const MIN_BIRTH_YEAR = 1900;

const bcryptSaltRounds = (() => {
  const parsed = Number(process.env.BCRYPT_SALT_ROUNDS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
})();

const normaliseBirthdate = (value) => {
  const text = String(value === null || value === undefined ? '' : value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);

  if (!match) {
    return DEFAULT_BIRTHDATE;
  }

  const dateOnly = `${match[1]}-${match[2]}-${match[3]}`;
  const probe = new Date(`${dateOnly}T00:00:00Z`);
  const year = Number(match[1]);

  if (
    Number.isNaN(probe.getTime()) ||
    probe.toISOString().slice(0, 10) !== dateOnly ||
    year < MIN_BIRTH_YEAR
  ) {
    return DEFAULT_BIRTHDATE;
  }

  return dateOnly;
};

// --- Profil tambahan hasil mapping DBF EpixPOS -------------------------------
// FDELIADDR1 -> address, FSEX -> sex, FJOINDATE -> jointDate, FMCLASS -> tierId.
// epicExport sudah menormalkan sebagian, tetapi server tidak mempercayai klien
// sehingga normalisasi diulang (idempoten).

const normaliseAddress = (value) => {
  const text = String(value === null || value === undefined ? '' : value).trim();

  // POS memakai '0' sebagai placeholder "tidak ada data" (lihat normaliseText epikExport).
  return clip(text === '0' ? '' : text, ADDRESS_MAX_LENGTH);
};

const normaliseSex = (value) => {
  const text = String(value === null || value === undefined ? '' : value).trim().toLowerCase();

  if (!text || text === '0') {
    return '';
  }

  if (text === 'm' || text.startsWith('mal') || text === 'l' || text.startsWith('lak')) {
    return 'Male';
  }

  if (text === 'f' || text.startsWith('fem') || text.startsWith('per')) {
    return 'Female';
  }

  return clip(text.charAt(0).toUpperCase() + text.slice(1), SEX_MAX_LENGTH);
};

// Disimpan sebagai string 'YYYY-MM-DD' (kolom `jointDate` VARCHAR(10)); tidak
// valid/kosong -> '' (bukan null, karena kolom NOT NULL DEFAULT '').
const normaliseJoinDate = (value) => {
  const text = String(value === null || value === undefined ? '' : value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);

  if (!match) {
    return '';
  }

  const dateOnly = `${match[1]}-${match[2]}-${match[3]}`;
  const probe = new Date(`${dateOnly}T00:00:00Z`);

  if (Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== dateOnly) {
    return '';
  }

  return dateOnly;
};

// `MemberType`/FMCLASS berupa teks '0001'; `members.tierId` angka (TINYINT UNSIGNED).
const normaliseTierId = (value) => {
  const text = String(value === null || value === undefined ? '' : value).trim();
  const digits = text.replace(/[^0-9]/g, '');

  if (!digits) {
    return 0;
  }

  const parsed = Number.parseInt(digits, 10);

  return Number.isFinite(parsed) && parsed >= 0 && parsed <= TIER_ID_MAX ? parsed : 0;
};

/**
 * Normalisasi satu baris payload epicExport.
 *
 * `members.phone` dan `members.email` UNIQUE + NOT NULL, sedangkan data POS
 * sering kosong (bahkan banyak member berbagi email yang sama). Mengikuti
 * konvensi import DBF/registrasi, nilai kosong diisi kode member (`id`) supaya
 * baris tetap bisa disimpan; bentrok dengan member lain dilaporkan sebagai
 * `conflicted`, bukan error 500.
 */
const normaliseMemberRow = (raw, index) => {
  const payload = raw && typeof raw === 'object' ? raw : {};
  const rowNo = index + 1;
  const rawId = payload.id === undefined || payload.id === null ? payload.memberId : payload.id;
  const id = String(rawId === undefined || rawId === null ? '' : rawId).trim();
  const rawPhone = String(payload.phone === undefined || payload.phone === null ? '' : payload.phone).trim();
  const rawEmail = String(payload.email === undefined || payload.email === null ? '' : payload.email).trim();
  const phone = rawPhone || id;
  const email = rawEmail || id;
  const issues = [];

  if (!id) {
    issues.push('id wajib diisi');
  } else if (id.length > MEMBER_ID_MAX_LENGTH) {
    issues.push(`id ${id.length} karakter (maks ${MEMBER_ID_MAX_LENGTH})`);
  }

  if (phone.length > PHONE_MAX_LENGTH) {
    issues.push(`phone ${phone.length} karakter (maks ${PHONE_MAX_LENGTH})`);
  }

  if (email.length > EMAIL_MAX_LENGTH) {
    issues.push(`email ${email.length} karakter (maks ${EMAIL_MAX_LENGTH})`);
  }

  const rawName = payload.name === undefined || payload.name === null ? '' : payload.name;
  const name = clip(String(rawName).trim() || id, NAME_MAX_LENGTH);

  return {
    rowNo,
    id,
    phone,
    email,
    name,
    birthdate: normaliseBirthdate(payload.birthdate),
    address: normaliseAddress(payload.address),
    sex: normaliseSex(payload.sex),
    jointDate: normaliseJoinDate(payload.jointDate),
    tierId: normaliseTierId(payload.tierId),
    issues
  };
};

const toDetail = (row, reason) => ({
  rowNo: row.rowNo,
  id: row.id || null,
  name: row.name || null,
  phone: row.phone || null,
  email: row.email || null,
  reason
});

const chunkRows = (rows, size) => {
  const chunks = [];

  for (let offset = 0; offset < rows.length; offset += size) {
    chunks.push(rows.slice(offset, offset + size));
  }

  return chunks;
};

/**
 * Baca member yang sudah ada berdasarkan id/phone/email sekaligus.
 * `phone`/`email` dipakai untuk mendeteksi bentrok unique key sebelum INSERT,
 * sehingga baris yang tidak bisa disimpan dilaporkan sebagai `conflicted`.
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
      `SELECT id, phone, email
         FROM members
        WHERE id IN (${placeholders})
           OR phone IN (${placeholders})
           OR email IN (${placeholders})`,
      [...ids, ...phones, ...emails]
    );

    for (const member of found) {
      const memberId = String(member.id || '');

      existingById.set(memberId.toLowerCase(), memberId);
      ownerByPhone.set(String(member.phone || '').toLowerCase(), memberId);
      ownerByEmail.set(String(member.email || '').toLowerCase(), memberId);
    }
  }

  return { existingById, ownerByPhone, ownerByEmail };
};

/**
 * INSERT baris baru ke `members` (tanpa staging).
 *
 * `INSERT IGNORE` dipakai supaya bentrok unique yang lolos dari pra-cek
 * (mis. proses lain menyisipkan id/phone/email yang sama di antara SELECT dan
 * INSERT) tidak menggagalkan seluruh request; baris itu dihitung `conflicted`.
 */
const insertMembers = async (rows) => {
  if (rows.length === 0) {
    return { inserted: 0, conflicted: 0 };
  }

  // `password_hash` NOT NULL tanpa default: hash bcrypt dari password acak yang
  // langsung dibuang (sama seperti import DBF Igourmate). Member hasil sync
  // tidak bisa login sampai password di-set ulang.
  const passwordHash = await bcrypt.hash(
    crypto.randomBytes(16).toString('hex'),
    bcryptSaltRounds
  );
  let inserted = 0;

  for (const chunk of chunkRows(rows, CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)').join(', ');
    const params = [];

    for (const row of chunk) {
      params.push(
        row.id,
        row.phone,
        row.email.toLowerCase(),
        row.name.replace("00", ""),
        row.birthdate,
        row.address,
        row.sex,
        row.jointDate,
        row.tierId,
        passwordHash
      );
    }

    // eslint-disable-next-line no-await-in-loop
    const result = await query(
      `INSERT IGNORE INTO members
         (id, phone, email, name, birthdate, address, sex, jointDate, tierId,
          password_hash, verified, activated)
       VALUES ${placeholders}`,
      params
    );

    inserted += Number(result.affectedRows || 0);
  }

  return { inserted, conflicted: rows.length - inserted };
};

/**
 * POST /api/admin/sync/epicPos/members
 *
 * Body: { source, database, actor, rows: [{ id, phone, email, birthdate, name }] }
 * Balasan: ringkasan inserted / existing / conflicted / invalid.
 */
const syncMembers = async (payload = {}) => {
  const startedAt = Date.now();
  const source = clip(String(payload.source || DEFAULT_SOURCE).trim() || DEFAULT_SOURCE, 50);
  const database =
    clip(String(payload.database || payload.outletCode || '').trim(), DATABASE_MAX_LENGTH) || null;
  const inputRows = payload.rows;

  if (!Array.isArray(inputRows) || inputRows.length === 0) {
    throw httpError('rows wajib berisi minimal 1 baris member', 422);
  }

  if (inputRows.length > MAX_ROWS_PER_REQUEST) {
    throw httpError(
      `rows melebihi batas ${MAX_ROWS_PER_REQUEST} baris per request; pecah payload di epicExport`,
      422
    );
  }

  const normalised = inputRows.map(normaliseMemberRow);
  const invalidDetails = normalised
    .filter((row) => row.issues.length > 0)
    .map((row) => toDetail(row, row.issues.join('; ')));

  // Cegah satu request menyisipkan id yang sama dua kali (bentrok PRIMARY KEY).
  const seenIds = new Map();
  const duplicateDetails = [];
  const candidates = [];

  for (const row of normalised) {
    if (row.issues.length > 0) {
      continue;
    }

    const idKey = row.id.toLowerCase();

    if (seenIds.has(idKey)) {
      duplicateDetails.push(
        toDetail(row, `id duplikat di payload (sama dengan baris ${seenIds.get(idKey)})`)
      );
      continue;
    }

    seenIds.set(idKey, row.rowNo);
    candidates.push(row);
  }

  const { existingById, ownerByPhone, ownerByEmail } = await loadExistingMembers(candidates);

  let existing = 0;
  const conflictDetails = [];
  const toInsert = [];

  for (const row of candidates) {
    const idKey = row.id.toLowerCase();

    if (existingById.has(idKey)) {
      existing += 1;
      continue;
    }

    const phoneOwner = ownerByPhone.get(row.phone.toLowerCase());

    if (phoneOwner && phoneOwner.toLowerCase() !== idKey) {
      conflictDetails.push(toDetail(row, `phone sudah dipakai member ${phoneOwner}`));
      continue;
    }

    const emailOwner = ownerByEmail.get(row.email.toLowerCase());

    if (emailOwner && emailOwner.toLowerCase() !== idKey) {
      conflictDetails.push(toDetail(row, `email sudah dipakai member ${emailOwner}`));
      continue;
    }

    toInsert.push(row);
  }

  const preConflicts = conflictDetails.length;
  const insertResult = await insertMembers(toInsert);

  if (insertResult.conflicted > 0) {
    conflictDetails.push({
      rowNo: null,
      id: null,
      name: null,
      phone: null,
      email: null,
      reason: `${insertResult.conflicted} baris bentrok unique id/phone/email saat INSERT (dilewati)`
    });
  }

  const conflicted = preConflicts + insertResult.conflicted;
  const invalid = invalidDetails.length;
  const duplicate = duplicateDetails.length;
  const skipped = existing + conflicted + invalid + duplicate;
  const result = {
    source,
    database,
    received: inputRows.length,
    candidates: candidates.length,
    inserted: insertResult.inserted,
    existing,
    conflicted,
    invalid,
    duplicate,
    skipped,
    skippedDetails: [...invalidDetails, ...duplicateDetails, ...conflictDetails].slice(0, MAX_DETAILS)
  };

  result.message =
    `Members synced — ${result.inserted} inserted, ${existing} existing, ` +
    `${skipped - existing} skipped (conflict/invalid/duplicate).`;
  result.durationMs = Date.now() - startedAt;

  return result;
};

module.exports = {
  syncMembers,
  normaliseMemberRow,
  normaliseBirthdate,
  normaliseAddress,
  normaliseSex,
  normaliseJoinDate,
  normaliseTierId,
  MAX_ROWS_PER_REQUEST
};

