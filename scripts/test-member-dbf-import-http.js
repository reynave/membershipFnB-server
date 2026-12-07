/**
 * HTTP smoke test for the member DBF import (langsung ke `members`, tanpa staging).
 *
 * Boots a minimal express app with the real admin router and verifies:
 *   - POST /api/admin/members/import-dbf butuh JWT (401 tanpa token)
 *   - ekstensi selain .dbf ditolak (422)
 *   - dryRun hanya preview (tidak menulis), non-dryRun insert baru
 *   - mapping FDELIADDR1/FSEX/FJOINDATE/FMCLASS -> address/sex/jointDate/tierId
 *   - FDOB/FJOINTDATE bertipe Character `YYYYMMDD` -> DATE `YYYY-MM-DD`
 *   - FPHONE1 -> phone (FPHONE2 cadangan, nomor bersama -> kode member)
 *   - GET /api/admin/members/:id mengembalikan address/sex/birthdate/jointDate
 *   - baris deleted / id kosong / id duplikat / bentrok phone-email dilewati
 *   - re-import bersifat idempotent (tidak insert lagi)
 *   - member lama yang profilnya kosong di-backfill (update, bukan insert)
 *
 * Usage: node scripts/test-member-dbf-import-http.js
 */
require('../src/config/loadEnv');

const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../src/config/db');
const errorHandler = require('../src/middleware/errorHandler');
const adminRoutes = require('../src/routes/admin');

const PREFIX = 'TESTDBF';
const ENDPOINT = '/api/admin/members/import-dbf';
const JWT_SECRET = process.env.JWT_SECRET || 'local-dev-secret';

let passed = 0;

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(`FAILED: ${message}`);
  }

  passed += 1;
  console.log(`ok ${passed} - ${message}`);
};

const pad2 = (value) => String(value).padStart(2, '0');

// dBase III writer minimal (dbffile.create menulis header non-standar yang
// ditolak validator parser, jadi header disusun manual).
const buildDbf = (fields, records) => {
  const headerLength = 32 + fields.length * 32 + 1;
  const recordLength = 1 + fields.reduce((sum, field) => sum + field.size, 0);
  const buffer = Buffer.alloc(headerLength + records.length * recordLength + 1);
  const now = new Date();

  buffer.writeUInt8(0x03, 0);
  buffer.writeUInt8(now.getFullYear() - 1900, 1);
  buffer.writeUInt8(now.getMonth() + 1, 2);
  buffer.writeUInt8(now.getDate(), 3);
  buffer.writeUInt32LE(records.length, 4);
  buffer.writeUInt16LE(headerLength, 8);
  buffer.writeUInt16LE(recordLength, 10);
  buffer.writeUInt8(0x03, 29);

  let offset = 32;

  for (const field of fields) {
    buffer.write(field.name.slice(0, 11), offset, 'latin1');
    buffer.writeUInt8(field.type.charCodeAt(0), offset + 11);
    buffer.writeUInt8(field.size, offset + 16);
    buffer.writeUInt8(field.dec || 0, offset + 17);
    offset += 32;
  }

  buffer.writeUInt8(0x0d, offset);

  records.forEach((record, index) => {
    let cursor = headerLength + index * recordLength;
    buffer.writeUInt8(record.__deleted ? 0x2a : 0x20, cursor);
    cursor += 1;

    for (const field of fields) {
      const value = record[field.name];
      let value2 = '';

      if (value !== null && value !== undefined) {
        if (field.type === 'D') {
          value2 = value instanceof Date
            ? `${value.getUTCFullYear()}${pad2(value.getUTCMonth() + 1)}${pad2(value.getUTCDate())}`
            : String(value).replace(/-/g, '').slice(0, 8);
        } else {
          value2 = String(value);
        }
      }

      value2 = value2.slice(0, field.size);
      value2 = field.type === 'N' ? value2.padStart(field.size, ' ') : value2.padEnd(field.size, ' ');
      buffer.write(value2, cursor, field.size, 'latin1');
      cursor += field.size;
    }
  });

  buffer.writeUInt8(0x1a, buffer.length - 1);
  return buffer;
};

const DBF_FIELDS = [
  { name: 'FMEMBERID', type: 'C', size: 20 },
  { name: 'FNAME', type: 'C', size: 40 },
  // `Member.dbf` EpixPOS menyimpan nomor member di FPHONE1; FPHONE2 = cadangan.
  { name: 'FPHONE1', type: 'C', size: 30 },
  { name: 'FPHONE2', type: 'C', size: 30 },
  { name: 'FEMAIL', type: 'C', size: 60 },
  { name: 'FDOB', type: 'D', size: 8 },
  { name: 'FDELIADDR1', type: 'C', size: 100 },
  { name: 'FSEX', type: 'C', size: 10 },
  { name: 'FJOINDATE', type: 'D', size: 8 },
  { name: 'FMCLASS', type: 'C', size: 4 }
];

const postDbf = async (baseUrl, token, buffer, options = {}) => {
  const form = new FormData();
  form.append(
    'file',
    new Blob([buffer], { type: 'application/x-dbf' }),
    options.fileName || 'Member.dbf'
  );

  if (options.dryRun) {
    form.append('dryRun', '1');
  }

  const headers = {};

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`${baseUrl}${ENDPOINT}`, { method: 'POST', headers, body: form });
  return { status: response.status, body: await response.json() };
};

const getMember = async (id) => {
  const rows = await query(
    'SELECT id, phone, email, name, birthdate, address, sex, jointDate, tierId FROM members WHERE id = ?',
    [id]
  );

  return rows[0] || null;
};

const getDetail = async (baseUrl, token, id) => {
  const response = await fetch(`${baseUrl}/api/admin/members/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  return { status: response.status, body: await response.json() };
};

const cleanup = async () => {
  await query(`DELETE FROM members WHERE id LIKE '${PREFIX}%'`);
};

const dateOnly = (value) => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return null;
    }

    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  }

  const text = String(value === null || value === undefined ? '' : value).trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return match ? match[1] : null;
};

// `jointDate` bisa DATE (mysql2 -> Date) atau VARCHAR(10). Nilai kosong yang
// ditulis '' ke kolom DATE oleh MariaDB non-strict menjadi tanggal nol
// '0000-00-00' yang terbaca sebagai `Invalid Date`.
const isEmptyDate = (value) =>
  value === null ||
  value === undefined ||
  value === '' ||
  value === '0000-00-00' ||
  (value instanceof Date && Number.isNaN(value.getTime()));

const start = async () => {
  await cleanup();

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/admin', adminRoutes);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = jwt.sign(
    { sub: '1', email: 'tester@local', name: 'Tester' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  try {
    const noToken = await postDbf(baseUrl, null, buildDbf(DBF_FIELDS, []));
    assert(noToken.status === 401, 'POST /members/import-dbf requires a bearer token');

    const badFile = await postDbf(baseUrl, token, Buffer.from('hello'), { fileName: 'x.txt' });
    assert(badFile.status === 422, 'a non-.dbf upload is rejected with 422');

    const A1 = `${PREFIX}A1`;
    const A2 = `${PREFIX}A2`;
    const A5 = `${PREFIX}A5`;
    const importBuffer = buildDbf(DBF_FIELDS, [
      {
        FMEMBERID: A1,
        FNAME: 'DBF ALPHA',
        FPHONE1: '081200000011',
        FEMAIL: 'dbf.alpha@example.com',
        FDOB: new Date(Date.UTC(1990, 4, 6)),
        FDELIADDR1: 'JL ALPHA 1',
        FSEX: 'FEMALE',
        FJOINDATE: new Date(Date.UTC(2024, 0, 15)),
        FMCLASS: '0002'
      },
      {
        FMEMBERID: A2,
        FNAME: 'DBF BETA',
        FPHONE1: '',
        FPHONE2: '',
        FEMAIL: '',
        FDOB: null,
        FDELIADDR1: '0',
        FSEX: '0',
        FJOINDATE: null,
        FMCLASS: ''
      },
      { __deleted: true, FMEMBERID: `${PREFIX}DEL`, FNAME: 'DELETED' },
      { FMEMBERID: '', FNAME: 'NO ID' },
      {
        FMEMBERID: A5,
        FNAME: 'DBF CONFLICT',
        FPHONE1: '081200000015',
        FEMAIL: 'dbf.alpha@example.com',
        FMCLASS: '0001'
      }
    ]);

    const dry = await postDbf(baseUrl, token, importBuffer, { dryRun: true });
    assert(dry.status === 200, 'dry run returns 200');
    const dryData = dry.body.data;
    assert(dryData.dryRun === true && dryData.inserted === 0, 'dry run inserts nothing');
    assert(dryData.planned.insert === 2, 'dry run plans 2 inserts');
    assert(dryData.conflicted === 1, 'dry run detects 1 phone/email conflict');
    assert(dryData.deleted === 1 && dryData.invalid === 1, 'deleted + invalid rows counted');
    assert(
      dryData.mapping.id === 'FMEMBERID' &&
        dryData.mapping.phone === 'FPHONE1' &&
        dryData.mapping.address === 'FDELIADDR1' &&
        dryData.mapping.sex === 'FSEX' &&
        dryData.mapping.jointDate === 'FJOINDATE' &&
        dryData.mapping.tierId === 'FMCLASS',
      'DBF columns mapped to member fields (FPHONE1 -> phone)'
    );
    assert((await getMember(A1)) === null, 'dry run did not write members');

    const applied = await postDbf(baseUrl, token, importBuffer);
    assert(applied.status === 201, 'real import returns 201');
    const appliedData = applied.body.data;
    assert(appliedData.inserted === 2, 'real import inserts 2 members');
    assert(appliedData.conflicted === 1, 'real import reports 1 conflict');
    assert(appliedData.skipped === 2, 'real import skips deleted + invalid rows');

    const a1 = await getMember(A1);
    assert(a1 !== null, 'A1 member inserted');
    assert(a1.name === 'DBF ALPHA', 'A1 name stored');
    assert(a1.phone === '081200000011', 'FPHONE1 stored as phone on insert');
    assert(a1.address === 'JL ALPHA 1', 'FDELIADDR1 -> address');
    assert(a1.sex === 'Female', 'FSEX normalised to Female');
    assert(dateOnly(a1.jointDate) === '2024-01-15', 'FJOINDATE stored as YYYY-MM-DD');
    assert(Number(a1.tierId) === 2, 'FMCLASS 0002 -> tierId 2');
    assert(dateOnly(a1.birthdate) === '1990-05-06', 'FDOB stored as birthdate');

    const detail = await getDetail(baseUrl, token, A1);
    assert(detail.status === 200 && detail.body.data.member.id === A1, 'member detail returns the member');
    assert(
      detail.body.data.member.address === 'JL ALPHA 1' && detail.body.data.member.sex === 'Female',
      'member detail returns address + sex'
    );
    assert(
      detail.body.data.member.birthdate === '1990-05-06' &&
        detail.body.data.member.jointDate === '2024-01-15',
      'member detail returns birthdate + jointDate as YYYY-MM-DD'
    );

    const a2 = await getMember(A2);
    assert(a2 !== null, 'A2 member inserted');
    assert(a2.phone === A2 && a2.email === A2.toLowerCase(), 'blank phone/email fall back to member id');
    assert(
      a2.address === null && a2.sex === '' && isEmptyDate(a2.jointDate) && Number(a2.tierId) === 0,
      'placeholder 0 / blanks stored empty'
    );
    const detailA2 = await getDetail(baseUrl, token, A2);
    assert(detailA2.body.data.member.jointDate === null, 'member detail returns null for empty jointDate');
    assert((await getMember(A5)) === null, 'conflicting row not inserted');


    const again = await postDbf(baseUrl, token, importBuffer);
    const againData = again.body.data;
    assert(againData.inserted === 0, 're-import inserts nothing');
    assert(againData.updated === 0, 're-import of unchanged values updates nothing');
    assert(againData.unchanged === 2, 're-import reports 2 unchanged members');

    // `phone` diambil dari DBF `FPHONE1`: nomor bersama (keluarga) tidak boleh
    // menggagalkan insert (kolom UNIQUE) dan `FPHONE2` dipakai bila FPHONE1 kosong.
    const PH1 = `${PREFIX}PH1`;
    const PH2 = `${PREFIX}PH2`;
    const PH3 = `${PREFIX}PH3`;
    const PHONE_FIELDS = [
      { name: 'FMEMBER', type: 'C', size: 20 },
      { name: 'FNAME', type: 'C', size: 40 },
      { name: 'FPHONE1', type: 'C', size: 20 },
      { name: 'FPHONE2', type: 'C', size: 20 }
    ];
    const phoneBuffer = buildDbf(PHONE_FIELDS, [
      { FMEMBER: PH1, FNAME: 'PHONE OWNER', FPHONE1: '081200099901' },
      { FMEMBER: PH2, FNAME: 'PHONE FAMILY', FPHONE1: '081200099901' },
      { FMEMBER: PH3, FNAME: 'PHONE SECOND', FPHONE1: '', FPHONE2: '081200099903' }
    ]);

    const phoneDry = await postDbf(baseUrl, token, phoneBuffer, { dryRun: true });
    assert(
      phoneDry.body.data.mapping.phone === 'FPHONE1',
      'FPHONE1 preferred over the other phone columns'
    );
    assert(
      phoneDry.body.data.phoneFallback === 1 && phoneDry.body.data.inserted === 0,
      'dry run counts the shared-phone row without writing'
    );

    const phoneImport = await postDbf(baseUrl, token, phoneBuffer);
    assert(
      phoneImport.body.data.inserted === 3 && phoneImport.body.data.phoneFallback === 1,
      'shared phone still inserts every member (falls back to member code)'
    );

    const ph1 = await getMember(PH1);
    const ph2 = await getMember(PH2);
    const ph3 = await getMember(PH3);
    assert(ph1.phone === '081200099901', 'FPHONE1 stored as phone');
    assert(ph2.phone === PH2, 'member sharing a phone keeps the member code as phone');
    assert(ph3.phone === '081200099903', 'blank FPHONE1 falls back to FPHONE2');

    // Member lama dengan profil kosong harus di-backfill (UPDATE, bukan insert).
    const E1 = `${PREFIX}E1`;
    await query(
      `INSERT INTO members
         (id, phone, email, name, password_hash, birthdate, address, sex, tierId, verified, activated)
       VALUES (?, ?, ?, ?, 'x', '1990-01-01', NULL, '', 0, 0, 0)`,
      [E1, `${PREFIX}P1`, `${PREFIX}e1@example.com`, 'OLD NAME']
    );

    const backfillBuffer = buildDbf(DBF_FIELDS, [
      {
        FMEMBERID: E1,
        FNAME: 'NEW NAME',
        FPHONE1: `${PREFIX}P1`,
        FEMAIL: `${PREFIX}e1@example.com`,
        FDOB: new Date(Date.UTC(1985, 1, 2)),
        FDELIADDR1: 'JL BACKFILL 9',
        FSEX: 'M',
        FJOINDATE: new Date(Date.UTC(2022, 6, 1)),
        FMCLASS: '0003'
      }
    ]);

    const backfill = await postDbf(baseUrl, token, backfillBuffer);
    assert(
      backfill.body.data.updated === 1 && backfill.body.data.inserted === 0,
      'existing member backfilled via UPDATE (no new insert)'
    );

    const e1 = await getMember(E1);
    assert(e1.name === 'NEW NAME', 'backfill updates name');
    assert(e1.address === 'JL BACKFILL 9', 'backfill fills blank address');
    assert(e1.sex === 'Male', 'backfill normalises FSEX M -> Male');
    assert(dateOnly(e1.jointDate) === '2022-07-01', 'backfill fills jointDate');
    assert(Number(e1.tierId) === 3, 'backfill fills tierId');
    assert(dateOnly(e1.birthdate) === '1985-02-02', 'backfill fills birthdate');

    const backfillAgain = await postDbf(baseUrl, token, backfillBuffer);
    assert(
      backfillAgain.body.data.updated === 0 && backfillAgain.body.data.unchanged === 1,
      're-running the backfill is idempotent'
    );

    // Baris baru yang emailnya sudah dipakai member lain -> conflict (bukan error).
    const X1 = `${PREFIX}X1`;
    const X2 = `${PREFIX}X2`;
    await query(
      `INSERT INTO members (id, phone, email, name, password_hash, verified, activated)
       VALUES (?, ?, ?, 'TAKEN', 'x', 0, 0)`,
      [X1, `${PREFIX}PX1`, `${PREFIX}taken@example.com`]
    );

    const conflictBuffer = buildDbf(DBF_FIELDS, [
      {
        FMEMBERID: X2,
        FNAME: 'EMAIL TAKEN',
        FPHONE1: `${PREFIX}PX2`,
        FEMAIL: `${PREFIX}taken@example.com`
      }
    ]);
    const conflict = await postDbf(baseUrl, token, conflictBuffer);
    assert(
      conflict.body.data.conflicted === 1 && conflict.body.data.inserted === 0,
      'new id with an existing email counts as conflict'
    );
    assert((await getMember(X2)) === null, 'conflicting new member not inserted');

    // Member lama yang `phone`-nya masih berisi kode member ikut di-backfill dari
    // DBF, tetapi nomor milik member lain tidak boleh ditimpa (unique).
    const phoneUpdateBuffer = buildDbf(DBF_FIELDS, [
      { FMEMBERID: E1, FPHONE1: `${PREFIX}P1X` }
    ]);
    const phoneUpdate = await postDbf(baseUrl, token, phoneUpdateBuffer);
    assert(
      phoneUpdate.body.data.updated === 1 && phoneUpdate.body.data.inserted === 0,
      'existing member picks up FPHONE1 as phone'
    );
    assert((await getMember(E1)).phone === `${PREFIX}P1X`, 'phone filled from DBF FPHONE1');

    const phoneTakenBuffer = buildDbf(DBF_FIELDS, [
      { FMEMBERID: E1, FPHONE1: `${PREFIX}PX1` }
    ]);
    const phoneTaken = await postDbf(baseUrl, token, phoneTakenBuffer);
    assert(
      phoneTaken.body.data.updated === 0 && phoneTaken.body.data.unchanged === 1,
      'phone owned by another member is not overwritten'
    );
    assert((await getMember(E1)).phone === `${PREFIX}P1X`, 'phone stays the same when taken');

    // `Member.dbf` EpixPOS menyimpan FDOB/FJOINTDATE sebagai Character `YYYYMMDD`
    // (bukan tipe D), jadi konversi ke DATE MySQL diuji dengan kolom Character.
    const D1 = `${PREFIX}D1`;
    const COMPACT_DATE_FIELDS = [
      { name: 'FMEMBER', type: 'C', size: 20 },
      { name: 'FNAME', type: 'C', size: 40 },
      { name: 'FDOB', type: 'C', size: 8 },
      { name: 'FJOINTDATE', type: 'C', size: 8 },
      { name: 'FDELIADDR1', type: 'C', size: 60 },
      { name: 'FSEX', type: 'C', size: 10 }
    ];
    const compactBuffer = buildDbf(COMPACT_DATE_FIELDS, [
      {
        FMEMBER: D1,
        FNAME: 'DBF COMPACT',
        FDOB: '19851231',
        FJOINTDATE: '20240115',
        FDELIADDR1: 'JL COMPACT 7',
        FSEX: 'L'
      }
    ]);

    const compact = await postDbf(baseUrl, token, compactBuffer);
    assert(
      compact.body.data.mapping.birthdate === 'FDOB' &&
        compact.body.data.mapping.jointDate === 'FJOINTDATE',
      'Character date columns FDOB/FJOINTDATE mapped'
    );
    assert(compact.body.data.inserted === 1, 'compact date row inserted');

    const d1 = await getMember(D1);
    assert(dateOnly(d1.birthdate) === '1985-12-31', 'FDOB 19851231 -> birthdate 1985-12-31');
    assert(dateOnly(d1.jointDate) === '2024-01-15', 'FJOINTDATE 20240115 -> jointDate 2024-01-15');
    assert(d1.sex === 'Male', 'FSEX L normalised to Male');

    const detailD1 = await getDetail(baseUrl, token, D1);
    assert(
      detailD1.body.data.member.birthdate === '1985-12-31' &&
        detailD1.body.data.member.jointDate === '2024-01-15',
      'member detail converts compact dates to YYYY-MM-DD'
    );
  } finally {
    server.close();
    await cleanup();
  }
};

start()
  .then(() => {
    console.log(`\n${passed} assertion(s) passed`);
    process.exit(0);
  })
  .catch((error) => {
    console.error(`\n${error.message}`);
    process.exit(1);
  });

