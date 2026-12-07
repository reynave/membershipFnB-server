/**
 * HTTP smoke test for the EpixPOS member sync (langsung ke `members`).
 *
 * Boots a minimal express app with the real admin router and verifies:
 *   - POST /api/admin/sync/epicPos/members API-key guard
 *   - insert baru, skip member yang sudah ada, fallback phone/email, default DOB
 *   - bentrok phone/email, baris invalid, id duplikat dalam satu payload
 *   - push ulang bersifat idempotent (tidak insert lagi)
 *   - validasi payload (rows kosong / di atas 500 baris)
 *
 * Usage: node scripts/test-epicpos-members-http.js
 */
require('../src/config/loadEnv');

const express = require('express');
const { query } = require('../src/config/db');
const errorHandler = require('../src/middleware/errorHandler');
const adminRoutes = require('../src/routes/admin');

const PREFIX = 'TESTSYNC';
const ENDPOINT = '/api/admin/sync/epicPos/members';
const SYNC_API_KEY = String(process.env.SYNC_API_KEY || '').trim();

let passed = 0;

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(`FAILED: ${message}`);
  }

  passed += 1;
  console.log(`ok ${passed} - ${message}`);
};

const postRows = async (baseUrl, headers, body) => {
  const response = await fetch(`${baseUrl}${ENDPOINT}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  return { status: response.status, body: await response.json() };
};

const start = async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/admin', adminRoutes);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const syncHeaders = { 'x-api-key': SYNC_API_KEY, 'x-source': 'EpixPOS' };

  try {
    const noKey = await postRows(baseUrl, {}, { rows: [{ id: `${PREFIX}NOKEY` }] });
    assert(noKey.status === 401, 'POST /sync/epicPos/members requires the x-api-key header');

    const wrongKey = await postRows(
      baseUrl,
      { 'x-api-key': 'epicpos_wrong' },
      { rows: [{ id: `${PREFIX}WRONGKEY` }] }
    );
    assert(wrongKey.status === 401, 'POST /sync/epicPos/members rejects a wrong API key');

    const existingRows = await query(
      'SELECT id, phone, email FROM members ORDER BY id ASC LIMIT 1'
    );
    const existing = existingRows[0] || null;
    const rows = [
      {
        id: `${PREFIX}A1`,
        phone: `${PREFIX}PHONE1`,
        email: `${PREFIX}a1@example.com`,
        birthdate: '1990-05-06',
        name: '  Test A1  ',
        address: '  PIK 2  ',
        sex: 'FEMALE',
        jointDate: '2026-11-22T14:15:47.000Z',
        tierId: '0001'
      },
      {
        id: `${PREFIX}B1`,
        phone: '',
        email: '',
        birthdate: '',
        name: '',
        address: '',
        sex: '',
        jointDate: '',
        tierId: ''
      },
      {
        id: `${PREFIX}C1`,
        phone: `${PREFIX}PHONE3`,
        email: `${PREFIX}c1@example.com`,
        birthdate: 'not-a-date',
        name: 'Test C1'
      },
      { id: '', phone: '', email: '', birthdate: '', name: 'Tanpa ID' },
      {
        id: `${PREFIX}A1`,
        phone: `${PREFIX}PHONE1`,
        email: `${PREFIX}a1@example.com`,
        name: 'Duplikat'
      }
    ];

    if (existing) {
      rows.push({ id: existing.id, phone: '', email: '', name: 'Existing member' });
      rows.push({
        id: `${PREFIX}D1`,
        phone: existing.phone,
        email: `${PREFIX}d1@example.com`,
        name: 'Bentrok phone'
      });
    }

    const expectedExisting = existing ? 1 : 0;
    const expectedConflicted = existing ? 1 : 0;
    const payload = {
      source: 'EpixPOS',
      database: 'GTL_GADING_SERPONG',
      actor: 'epicExport:test',
      rows
    };

    const created = await postRows(baseUrl, syncHeaders, payload);
    const createdData = created.body.data || {};

    assert(
      created.status === 201 && created.body.success === true,
      'POST /sync/epicPos/members inserts members directly (201)'
    );
    assert(
      createdData.inserted === 3 &&
        createdData.existing === expectedExisting &&
        createdData.conflicted === expectedConflicted &&
        createdData.invalid === 1 &&
        createdData.duplicate === 1 &&
        createdData.received === rows.length &&
        createdData.candidates === rows.length - 2,
      'the response classifies inserted / existing / conflicted / invalid / duplicate rows'
    );
    assert(
      createdData.source === 'EpixPOS' && createdData.database === 'GTL_GADING_SERPONG',
      'the response echoes source and database'
    );

    const stored = await query(
      `SELECT id, phone, email, name,
              DATE_FORMAT(birthdate, '%Y-%m-%d') AS birthdate,
              address, sex, jointDate, tierId,
              password_hash
         FROM members
        WHERE id IN (?, ?, ?)`,
      [`${PREFIX}A1`, `${PREFIX}B1`, `${PREFIX}C1`]
    );
    const byId = new Map(stored.map((row) => [row.id, row]));
    const a1 = byId.get(`${PREFIX}A1`);
    const b1 = byId.get(`${PREFIX}B1`);
    const c1 = byId.get(`${PREFIX}C1`);

    // `members.email` selalu disimpan lowercase oleh insertMembers(), dan email
    // kosong jatuh ke kode member — jadi ekspektasi di sini juga lowercase.
    assert(
      stored.length === 3 &&
        a1 &&
        a1.phone === `${PREFIX}PHONE1` &&
        a1.email === `${PREFIX}a1@example.com`.toLowerCase() &&
        a1.name === 'Test A1' &&
        a1.birthdate === '1990-05-06' &&
        a1.address === 'PIK 2' &&
        a1.sex === 'Female' &&
        a1.jointDate === '2026-11-22' &&
        Number(a1.tierId) === 1 &&
        /^\$2/.test(a1.password_hash || ''),
      'A1 keeps phone/email, trims the name, maps address/sex/jointDate/tierId and gets a bcrypt password hash'
    );
    assert(
      b1 &&
        b1.phone === `${PREFIX}B1` &&
        b1.email === `${PREFIX}B1`.toLowerCase() &&
        b1.name === `${PREFIX}B1` &&
        b1.birthdate === '1990-01-01' &&
        b1.address === '' &&
        b1.sex === '' &&
        b1.jointDate === '' &&
        Number(b1.tierId) === 0,
      'empty phone/email/name/DOB/profile fields fall back to the member code, default birthdate and blank profile'
    );
    assert(
      c1 && c1.birthdate === '1990-01-01',
      'an unusable DOB is replaced with the members default birthdate'
    );

    const repeat = await postRows(baseUrl, syncHeaders, payload);
    assert(
      repeat.status === 201 &&
        repeat.body.data.inserted === 0 &&
        repeat.body.data.existing === 3 + expectedExisting,
      'pushing the same members again inserts nothing (idempotent)'
    );

    const emptyRows = await postRows(baseUrl, syncHeaders, { rows: [] });
    assert(emptyRows.status === 422, 'an empty rows array is rejected with 422');

    const tooMany = await postRows(baseUrl, syncHeaders, {
      rows: Array.from({ length: 501 }, (_, index) => ({ id: `${PREFIX}X${index}` }))
    });
    assert(tooMany.status === 422, 'a payload above 500 rows is rejected with 422');
  } finally {
    await query('DELETE FROM members WHERE id LIKE ?', [`${PREFIX}%`]);
    server.close();
    process.env.NODE_ENV = previousNodeEnv;
    console.log('info - EpixPOS member sync test rows were removed');
  }

  console.log(`\n${passed} assertions passed`);
};

start()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\nEpixPOS member sync HTTP test failed:', error.message);
    process.exit(1);
  });
