/**
 * HTTP smoke test for the EpixPOS check staging sync.
 *
 * Boots a minimal express app with the real POS v1 + admin routers (no
 * socket.io) and verifies:
 *   - POST /api/v1/pos/checks API-key guard, staging, duplicate guard
 *   - admin list/detail/rows guards
 *   - commit into `transaction` (bill prefix, idempotent re-commit)
 *   - autoCommit, delete of a STAGED batch, payload validation
 *
 * Usage: node scripts/test-epicpos-sync-http.js
 */
require('../src/config/loadEnv');

const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../src/config/db');
const errorHandler = require('../src/middleware/errorHandler');
const adminRoutes = require('../src/routes/admin');
const posRoutes = require('../src/routes/v1/pos.router');

const OUTLET = 'TEST_SYNC_OUTLET';
const SYNC_API_KEY = String(process.env.SYNC_API_KEY || '').trim();
const JWT_SECRET = process.env.JWT_SECRET || 'local-dev-secret';

const createdBatches = [];

let passed = 0;

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(`FAILED: ${message}`);
  }

  passed += 1;
  console.log(`ok ${passed} - ${message}`);
};

const bill = (suffix) => `${OUTLET}.20260915.${suffix}`;

const row = (suffix, overrides = {}) => ({
  checkId: suffix,
  checkUid: `${OUTLET}:20260915:${suffix}`,
  bill: bill(suffix),
  memberId: '',
  totalAmount: 150000,
  billDate: '2026-09-15 10:00:00',
  ...overrides
});

const postRows = async (baseUrl, headers, body) => {
  const response = await fetch(`${baseUrl}/api/v1/pos/checks`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  return { status: response.status, body: await response.json() };
};

const purgeBatch = async (batchId) => {
  await query('DELETE FROM epicpos_check_daily WHERE batchId = ?', [batchId]);
  await query('DELETE FROM epicpos_sync_batch WHERE id = ?', [batchId]);
};

const start = async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api/v1/pos', posRoutes);
  app.use('/api/admin', adminRoutes);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = jwt.sign(
    { sub: 1, email: 'epicpos-http-test@example.com', name: 'HTTP Test' },
    JWT_SECRET,
    { expiresIn: '10m' }
  );
  const adminHeaders = { Authorization: `Bearer ${token}` };
  const syncHeaders = { 'x-api-key': SYNC_API_KEY };

  try {
    const noKey = await postRows(baseUrl, {}, { outletCode: OUTLET, rows: [row('1901')] });
    assert(noKey.status === 401, 'POST /pos/checks requires the x-api-key header');

    const wrongKey = await postRows(
      baseUrl,
      { 'x-api-key': 'epicpos_wrong' },
      { outletCode: OUTLET, rows: [row('1901')] }
    );
    assert(wrongKey.status === 401, 'POST /pos/checks rejects a wrong API key');

    const mixedPayload = {
      outletCode: OUTLET,
      window: { startDate: '2026-09-15', endDate: '2026-09-15' },
      rows: [
        row('1001'),
        row('1002', { memberId: '00000000000000000000', totalAmount: 20000 }),
        row('1003', { totalAmount: 'not-a-number' })
      ]
    };

    const mixed = await postRows(baseUrl, syncHeaders, mixedPayload);
    const mixedBatchId = mixed.body.data && mixed.body.data.batchId;
    if (mixedBatchId) {
      createdBatches.push(mixedBatchId);
    }

    assert(
      mixed.status === 201 && mixed.body.success === true,
      'POST /pos/checks stages the batch (201)'
    );
    assert(
      mixed.body.data.rowCount === 3 &&
        mixed.body.data.okCount === 1 &&
        mixed.body.data.warningCount === 1 &&
        mixed.body.data.errorCount === 1,
      'staging classifies rows as OK / WARNING / ERROR'
    );
    assert(
      mixed.body.data.canCommit === false && mixed.body.data.window.endDate === '2026-09-15',
      'a batch with ERROR rows cannot be committed'
    );

    const duplicate = await postRows(baseUrl, syncHeaders, mixedPayload);
    assert(duplicate.status === 409, 'pushing the same bill set twice is rejected with 409');

    const unauthorizedList = await fetch(`${baseUrl}/api/admin/imports/epicpos`);
    assert(unauthorizedList.status === 401, 'the admin staging list requires a bearer token');

    const list = await fetch(`${baseUrl}/api/admin/imports/epicpos?status=STAGED&pageSize=5`, {
      headers: adminHeaders
    });
    const listBody = await list.json();
    assert(
      list.status === 200 && listBody.data.batches.some((item) => item.batchId === mixedBatchId),
      'GET /admin/imports/epicpos lists the staged batch'
    );

    const detail = await fetch(`${baseUrl}/api/admin/imports/epicpos/${mixedBatchId}`, {
      headers: adminHeaders
    });
    const detailBody = await detail.json();
    assert(
      detail.status === 200 && detailBody.data.outletCode === OUTLET,
      'GET /admin/imports/epicpos/:batchId returns the batch header'
    );

    const warningRows = await fetch(
      `${baseUrl}/api/admin/imports/epicpos/${mixedBatchId}/rows?severity=WARNING`,
      { headers: adminHeaders }
    );
    const warningBody = await warningRows.json();
    assert(
      warningBody.data.total === 1 &&
        warningBody.data.rows[0].bill === bill('1002') &&
        /belum terdaftar/.test(warningBody.data.rows[0].message),
      'GET rows filters by severity and exposes the warning message'
    );

    const blockedCommit = await fetch(
      `${baseUrl}/api/admin/imports/epicpos/${mixedBatchId}/commit`,
      {
        method: 'POST',
        headers: { ...adminHeaders, 'Content-Type': 'application/json' },
        body: '{}'
      }
    );
    assert(blockedCommit.status === 409, 'commit of a batch with ERROR rows is rejected with 409');

    const clean = await postRows(baseUrl, syncHeaders, {
      outletCode: OUTLET,
      window: { startDate: '2026-09-15', endDate: '2026-09-15' },
      override: true,
      rows: [row('1001'), row('1002', { memberId: '00000000000000000000', totalAmount: 20000 })]
    });
    const cleanBatchId = clean.body.data.batchId;
    createdBatches.push(cleanBatchId);

    assert(
      clean.status === 201 && clean.body.data.canCommit === true && clean.body.data.errorCount === 0,
      'a clean batch is committable'
    );

    const commit = await fetch(`${baseUrl}/api/admin/imports/epicpos/${cleanBatchId}/commit`, {
      method: 'POST',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: '{}'
    });
    const commitBody = await commit.json();
    assert(
      commit.status === 200 &&
        commitBody.data.inserted === 2 &&
        commitBody.data.transactions.syncType === 'EpixPOS',
      'POST /commit writes staging rows into transaction'
    );

    const transactionRows = await query(
      `SELECT bill, checkUid, memberId, outletCode, totalAmount, billDate, syncType
         FROM transaction
        WHERE bill IN (?, ?)
        ORDER BY bill ASC`,
      [bill('1001'), bill('1002')]
    );
    const secondTransaction = transactionRows.find((item) => item.bill === bill('1002'));
    assert(
      transactionRows.length === 2 &&
        secondTransaction &&
        secondTransaction.memberId === '00000000000000000000' &&
        secondTransaction.outletCode === OUTLET &&
        secondTransaction.totalAmount === 20000 &&
        secondTransaction.checkUid === `${OUTLET}:20260915:1002` &&
        secondTransaction.syncType === 'EpixPOS',
      'commit keeps the outlet bill prefix, outletCode, member code and POS timestamp'
    );

    const secondCommit = await fetch(
      `${baseUrl}/api/admin/imports/epicpos/${cleanBatchId}/commit`,
      { method: 'POST', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: '{}' }
    );
    assert(secondCommit.status === 409, 'a double commit is rejected with 409');

    const removeCommitted = await fetch(`${baseUrl}/api/admin/imports/epicpos/${cleanBatchId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert(removeCommitted.status === 409, 'DELETE of a committed batch is rejected with 409');

    const repush = await postRows(baseUrl, syncHeaders, {
      outletCode: OUTLET,
      window: { startDate: '2026-09-15', endDate: '2026-09-15' },
      override: true,
      rows: [
        row('1001', { totalAmount: 175000 }),
        row('1002', { memberId: '00000000000000000000', totalAmount: 21000 })
      ]
    });
    const repushBatchId = repush.body.data.batchId;
    createdBatches.push(repushBatchId);

    const repushCommit = await fetch(
      `${baseUrl}/api/admin/imports/epicpos/${repushBatchId}/commit`,
      { method: 'POST', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: '{}' }
    );
    const repushCommitBody = await repushCommit.json();
    const repushedRows = await query(
      'SELECT totalAmount FROM transaction WHERE bill IN (?, ?) ORDER BY bill ASC',
      [bill('1001'), bill('1002')]
    );

    assert(
      repushCommit.status === 200 &&
        repushCommitBody.data.inserted === 0 &&
        repushCommitBody.data.updated === 2 &&
        repushedRows.length === 2 &&
        Number(repushedRows[1].totalAmount) === 21000,
      're-committing the same bills updates transaction instead of duplicating it'
    );

    const auto = await postRows(baseUrl, syncHeaders, {
      outletCode: OUTLET,
      window: { startDate: '2026-09-16', endDate: '2026-09-16' },
      autoCommit: true,
      rows: [row('1004', { checkId: '1004', checkUid: `${OUTLET}:20260916:1004`, bill: bill('1004') })]
    });
    if (auto.body.data && auto.body.data.batchId) {
      createdBatches.push(auto.body.data.batchId);
    }

    assert(
      auto.status === 201 &&
        auto.body.data.status === 'COMMITTED' &&
        auto.body.data.commit &&
        auto.body.data.commit.inserted === 1,
      'autoCommit stages and commits in a single request'
    );

    const removable = await postRows(baseUrl, syncHeaders, {
      outletCode: OUTLET,
      window: { startDate: '2026-09-17', endDate: '2026-09-17' },
      rows: [row('1005')]
    });
    const removableId = removable.body.data.batchId;
    createdBatches.push(removableId);

    const remove = await fetch(`${baseUrl}/api/admin/imports/epicpos/${removableId}`, {
      method: 'DELETE',
      headers: adminHeaders
    });
    const removeBody = await remove.json();
    assert(
      remove.status === 200 && removeBody.data.deletedRows === 1,
      'DELETE removes a STAGED batch and its rows'
    );

    const tooMany = await postRows(baseUrl, syncHeaders, {
      outletCode: OUTLET,
      rows: Array.from({ length: 501 }, (_, index) => row(String(2000 + index)))
    });
    assert(tooMany.status === 422, 'a payload above 500 rows is rejected with 422');

    const badOutlet = await postRows(baseUrl, syncHeaders, {
      outletCode: 'BAD/OUTLET',
      rows: [row('1006')]
    });
    assert(badOutlet.status === 422, 'an invalid outletCode is rejected with 422');
  } finally {
    for (const batchId of createdBatches) {
      // eslint-disable-next-line no-await-in-loop
      await purgeBatch(batchId);
    }

    await query('DELETE FROM transaction WHERE bill LIKE ?', [`${OUTLET}.%`]);
    server.close();
    process.env.NODE_ENV = previousNodeEnv;
    console.log('info - EpixPOS staging batches and transactions were removed');
  }

  console.log(`\n${passed} assertions passed`);
};

start()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('\nEpixPOS HTTP test failed:', error.message);
    process.exit(1);
  });
