require("./loadEnv");

const mysql = require("mysql2/promise");

const toNumber = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const dbConfig = {
  host: process.env.DB_HOST || "127.0.0.1",
  port: toNumber(process.env.DB_PORT, 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASS || "",
  database: process.env.DB_NAME || "membership_db"
};

let pool;

const ensureDatabaseExists = async () => {
  const connection = await mysql.createConnection({
    host: dbConfig.host,
    port: dbConfig.port,
    user: dbConfig.user,
    password: dbConfig.password
  });

  await connection.query(`CREATE DATABASE IF NOT EXISTS \`${dbConfig.database}\``);
  await connection.end();
};

const getPool = async () => {
  if (!pool) {
    await ensureDatabaseExists();

    pool = mysql.createPool({
      host: dbConfig.host,
      port: dbConfig.port,
      user: dbConfig.user,
      password: dbConfig.password,
      database: dbConfig.database,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0
    });
  }

  return pool;
};

// MySQL/MariaDB membalas ER_WRONG_ARGUMENTS (1210) saat argumen prepared
// statement tidak cocok: jumlah `?` tidak sama dengan jumlah params, atau ada
// param yang bukan skalar valid (object/array/undefined). Pesan mentahnya
// "Incorrect arguments to mysqld_stmt_execute".
// Daripada endpoint langsung 500, query diulang lewat text protocol
// (`pool.query`, params di-escape client-side) dan kegagalan pertama dicatat
// sekali di log supaya penyebabnya tetap kelihatan.
let warnedWrongArguments = false;

const retryWithTextProtocol = async (activePool, sql, params, error) => {
  if (!warnedWrongArguments) {
    warnedWrongArguments = true;
    console.warn('[DB] ER_WRONG_ARGUMENTS (1210) pada prepared statement, ulang via text protocol.', {
      message: error.message,
      sql,
      paramCount: Array.isArray(params) ? params.length : typeof params,
      placeholderCount: (String(sql).match(/\?/g) || []).length
    });
  }

  const [rows] = await activePool.query(sql, params);
  return rows;
};

// Diagnostik dev: MySQL 8 menolak query (ER_WRONG_ARGUMENTS 1210) bila jumlah
// params tidak sama dengan jumlah `?`, sedangkan MariaDB 10.4 diam-diam
// menerima kelebihan/kekurangan param. Cukup di-warn sekali per SQL supaya
// ketahuan di lokal sebelum naik ke production.
const warnedPlaceholderMismatch = new Set();

const countPlaceholders = (sql) => (String(sql).match(/\?/g) || []).length;

/**
 * Guard untuk statement yang dijalankan lewat `connection.query()` langsung
 * (di luar helper `query()`), mis. di dalam transaksi commit.
 *
 * MySQL 8.0.33 menolak prepared statement yang jumlah parameternya tidak sama
 * dengan jumlah `?` (ER_WRONG_ARGUMENTS 1210), sedangkan MariaDB 10.4 diam-diam
 * menerima param berlebih. Karena itu jumlahnya diperiksa di sini supaya
 * ketahuan saat development, bukan setelah deploy.
 */
const assertPlaceholderCount = (sql, params) => {
  const placeholders = countPlaceholders(sql);
  const paramCount = Array.isArray(params) ? params.length : 0;

  if (placeholders !== paramCount) {
    const error = new Error(
      `SQL punya ${placeholders} placeholder "?" tapi dikirim ${paramCount} param. ` +
        'MySQL 8 akan menolak ini dengan ER_WRONG_ARGUMENTS 1210.'
    );
    error.statusCode = 500;
    throw error;
  }
};

const warnPlaceholderMismatch = (sql, params) => {
  if (!Array.isArray(params) || warnedPlaceholderMismatch.size >= 100) {
    return;
  }

  const placeholders = countPlaceholders(sql);
  if (placeholders === params.length || warnedPlaceholderMismatch.has(sql)) {
    return;
  }

  warnedPlaceholderMismatch.add(sql);
  console.warn('[DB] Jumlah placeholder `?` tidak sama dengan jumlah params.', {
    placeholders,
    paramCount: params.length,
    sql
  });
};

const query = async (sql, params = []) => {
  const activePool = await getPool();

  warnPlaceholderMismatch(sql, params);

  try {
    const [rows] = await activePool.execute(sql, params);
    return rows;
  } catch (error) {
    if (!error || error.code !== 'ER_WRONG_ARGUMENTS') {
      throw error;
    }

    return retryWithTextProtocol(activePool, sql, params, error);
  }
};

const initDatabase = async () => {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      name VARCHAR(120) NOT NULL,
      email VARCHAR(190) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_users_email (email)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS members (
      -- id mengikuti kode member POS/DBF (20 digit) sehingga VARCHAR, bukan AUTO_INCREMENT.
      -- INSERT member baru wajib memakai helper src/helpers/memberId.js.
      id VARCHAR(50) NOT NULL DEFAULT '',
      tierId TINYINT UNSIGNED NOT NULL DEFAULT 0,
      phone VARCHAR(50) NOT NULL DEFAULT '0',
      name VARCHAR(120) NOT NULL,
      email VARCHAR(190) NOT NULL,
      birthdate DATE NOT NULL DEFAULT '1990-01-01',
      password_hash VARCHAR(255) NOT NULL,
      status TINYINT NOT NULL DEFAULT 1,
      verified TINYINT NOT NULL DEFAULT 0,
      activated TINYINT NOT NULL DEFAULT 0,
      presence TINYINT NOT NULL DEFAULT 1,
      inputDate TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updateDate TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_members_email (email),
      UNIQUE KEY phone (phone)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
};

module.exports = {
  query,
  initDatabase,
  getPool,
  assertPlaceholderCount
};
