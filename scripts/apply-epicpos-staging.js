/**
 * Terapkan DDL staging EpixPOS ke database membership.
 *
 * Membaca `AI-agent/epicpos-sync-staging.sql` (statement dipisah `;`, komentar
 * baris `--` diabaikan) lalu mengeksekusinya satu per satu. DDL-nya
 * `CREATE TABLE IF NOT EXISTS`, jadi aman dijalankan berulang.
 *
 * Usage: node scripts/apply-epicpos-staging.js
 */
require('../src/config/loadEnv');

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const SQL_FILE = path.resolve(__dirname, '../AI-agent/epicpos-sync-staging.sql');

const readStatements = () => {
  const raw = fs.readFileSync(SQL_FILE, 'utf8');

  return raw
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean);
};

const main = async () => {
  const statements = readStatements();

  if (statements.length === 0) {
    throw new Error(`No SQL statement found in ${SQL_FILE}`);
  }

  const connection = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    multipleStatements: false
  });

  try {
    for (const statement of statements) {
      // eslint-disable-next-line no-await-in-loop
      await connection.query(statement);
      const label = statement.split(/\s+/).slice(0, 5).join(' ');
      console.log(`ok - ${label} ...`);
    }

    const [tables] = await connection.query("SHOW TABLES LIKE 'epicpos%'");
    console.log('epicpos tables:', JSON.stringify(tables));
  } finally {
    await connection.end();
  }
};

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('apply-epicpos-staging failed:', error.message);
    process.exit(1);
  });
