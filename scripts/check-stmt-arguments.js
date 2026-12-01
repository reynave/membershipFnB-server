/**
 * Diagnosa kompatibilitas prepared statement terhadap server MySQL/MariaDB
 * yang sedang dipakai (lokal biasanya MariaDB, production MySQL 8.0.33).
 *
 * Latar belakang: MySQL 8 menolak argumen `mysqld_stmt_execute` yang tidak
 * cocok dengan `ER_WRONG_ARGUMENTS` (errno 1210) — pesan
 * "Incorrect arguments to mysqld_stmt_execute" — sedangkan MariaDB 10.4
 * menerimanya diam-diam. Script ini memakai `pool.execute()` langsung (tanpa
 * fallback `config/db.js`) supaya perilaku asli server terlihat.
 *
 * Usage: node scripts/check-stmt-arguments.js
 * Exit code 0 = semua argumen diterima server, 1 = ada yang ditolak.
 */
require('../src/config/loadEnv');

const { getPool } = require('../src/config/db');

const CASES = [
  {
    label: 'baseline WHERE id = ?',
    sql: 'SELECT id FROM users WHERE id = ? LIMIT 1',
    params: [1]
  },
  {
    label: 'LIMIT ? (integer)',
    sql: 'SELECT id FROM users ORDER BY id DESC LIMIT ?',
    params: [5]
  },
  {
    label: 'LIMIT ? OFFSET ? (integer)',
    sql: 'SELECT id FROM users ORDER BY id DESC LIMIT ? OFFSET ?',
    params: [5, 0]
  },
  {
    label: 'LIMIT ? OFFSET ? (string)',
    sql: 'SELECT id FROM users ORDER BY id DESC LIMIT ? OFFSET ?',
    params: ['5', '0']
  },
  {
    label: 'LIMIT ? (float)',
    sql: 'SELECT id FROM users ORDER BY id DESC LIMIT ?',
    params: [5.5]
  },
  {
    label: 'param berlebih (sql 0 placeholder, 1 param)',
    sql: 'SELECT id FROM users ORDER BY id DESC LIMIT 5',
    params: [1]
  },
  {
    label: 'param kurang (sql 2 placeholder, 1 param)',
    sql: 'SELECT id FROM users WHERE id = ? OR id = ? LIMIT 5',
    params: [1]
  },
  {
    label: 'param object (bukan skalar)',
    sql: 'SELECT id FROM users WHERE id = ? LIMIT 1',
    params: [{ id: 1 }]
  }
];

const main = async () => {
  const pool = await getPool();
  const [versionRows] = await pool.query('SELECT VERSION() AS version');
  const version = versionRows[0].version;

  console.log(`Server database : ${version}`);
  console.log(`Database        : ${process.env.DB_NAME} @ ${process.env.DB_HOST}`);
  console.log('');

  const failures = [];

  for (const testCase of CASES) {
    try {
      const [rows] = await pool.execute(testCase.sql, testCase.params);
      console.log(`OK    ${testCase.label} -> ${rows.length} row`);
    } catch (error) {
      failures.push({ label: testCase.label, error });
      console.log(`FAIL  ${testCase.label} -> ${error.code || '-'} ${error.errno || '-'} ${error.message}`);
    }
  }

  console.log('');

  if (failures.length === 0) {
    console.log('KESIMPULAN: server menerima semua bentuk argumen di atas.');
    console.log('Kalau production error 1210, kemungkinan besar build yang jalan masih versi lama');
    console.log('(binding LIMIT/OFFSET, param tidak cocok) - cek `pm2 logs` dan versi file service.');
    process.exit(0);
  }

  console.log(`KESIMPULAN: ${failures.length} dari ${CASES.length} bentuk argumen DITOLAK server ini.`);
  console.log('Query dengan pola yang FAIL di atas akan jadi 500 "Incorrect arguments to');
  console.log('mysqld_stmt_execute" - ubah pola SQL-nya (mis. LIMIT/OFFSET di-inline integer).');
  process.exit(1);
};

main().catch((error) => {
  console.error('Diagnosa gagal dijalankan:', error.message);
  process.exit(1);
});
