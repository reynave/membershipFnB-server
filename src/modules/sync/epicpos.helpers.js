const crypto = require('crypto');

const { getPool, query } = require('../../config/db');

// Staging sinkronisasi check EpixPOS (3rd party POS).
// Alur: stage (STAGED) -> review admin -> commit (upsert ke `transaction`).
const MAX_ROWS_PER_REQUEST = 500;
const CHUNK_SIZE = 500;
const DEFAULT_PAGE_SIZE = 10;
const DEFAULT_ROW_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

const STATUSES = new Set(['STAGED', 'COMMITTED', 'REJECTED']);
const SEVERITIES = new Set(['OK', 'WARNING', 'ERROR']);
const OUTLET_CODE_PATTERN = /^[A-Za-z0-9_\- ]{1,50}$/;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const httpError = (message, statusCode, details) => {
  const error = new Error(message);
  error.statusCode = statusCode;

  if (details) {
    error.details = details;
  }

  return error;
};

const clip = (value, maxLength) => {
  if (value === null || value === undefined) {
    return '';
  }

  const text = String(value);
  return text.length > maxLength ? text.slice(0, maxLength) : text;
};

const pad2 = (value) => String(value).padStart(2, '0');

const formatDateOnly = (value) => {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
  }

  return String(value).slice(0, 10);
};

const formatDateTime = (value) => {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return `${formatDateOnly(value)} ${pad2(value.getHours())}:${pad2(value.getMinutes())}:${pad2(
      value.getSeconds()
    )}`;
  }

  return String(value).slice(0, 19).replace('T', ' ');
};

/**
 * epicExport mengirim billDate sebagai string waktu lokal POS
 * (`YYYY-MM-DD HH:MM:SS`). String dipertahankan apa adanya (tanpa konversi
 * timezone) supaya `transaction.billDate` sama dengan jam di mesin POS.
 */
const parseDateTime = (value) => {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (value instanceof Date) {
    return formatDateTime(value);
  }

  const text = String(value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(text);

  if (!match) {
    return null;
  }

  const [, year, month, day, hour = '00', minute = '00', second = '00'] = match;
  const dateOnly = `${year}-${month}-${day}`;
  const probe = new Date(`${dateOnly}T00:00:00Z`);

  if (Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== dateOnly) {
    return null;
  }

  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
    return null;
  }

  return `${dateOnly} ${hour}:${minute}:${second}`;
};

const parseJsonColumn = (value, fallback) => {
  if (value === null || value === undefined || value === '') {
    return fallback;
  }

  if (typeof value === 'object') {
    return value;
  }

  try {
    return JSON.parse(value);
  } catch (error) {
    return fallback;
  }
};

const normaliseOutletCode = (value) => {
  const outletCode = String(value || '').trim();

  if (!outletCode) {
    throw httpError('outletCode wajib diisi (contoh: GTL_GADING_SERPONG)', 422);
  }

  if (!OUTLET_CODE_PATTERN.test(outletCode)) {
    throw httpError(
      'outletCode tidak valid (hanya huruf, angka, spasi, "-", "_", maksimal 50 karakter)',
      422
    );
  }

  return outletCode;
};

const normaliseWindowDate = (value, field) => {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  const text = String(value).trim();

  if (!DATE_ONLY_PATTERN.test(text)) {
    throw httpError(`${field} harus format YYYY-MM-DD`, 422);
  }

  const probe = new Date(`${text}T00:00:00Z`);

  if (Number.isNaN(probe.getTime()) || probe.toISOString().slice(0, 10) !== text) {
    throw httpError(`${field} bukan tanggal yang valid`, 422);
  }

  return text;
};

const normaliseStatus = (value) => {
  const status = String(value || '').trim().toUpperCase();

  if (!status) {
    return null;
  }

  if (!STATUSES.has(status)) {
    throw httpError(`status must be one of ${[...STATUSES].join(', ')}`, 422);
  }

  return status;
};

const normaliseSeverity = (value) => {
  const severity = String(value || '').trim().toUpperCase();

  if (!severity) {
    return null;
  }

  if (!SEVERITIES.has(severity)) {
    throw httpError(`severity must be one of ${[...SEVERITIES].join(', ')}`, 422);
  }

  return severity;
};

const toPage = (value) => Math.max(1, Number.parseInt(value, 10) || 1);
const toPageSize = (value, fallback) =>
  Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(value, 10) || fallback));

/**
 * Cek keberadaan kode member (`members.id` VARCHAR(50)) untuk menandai baris
 * dengan member yang belum dikenal sebagai WARNING, bukan ERROR.
 */
const resolveMemberIds = async (candidates) => {
  const unique = [...new Set(candidates.map((value) => String(value || '').trim()).filter(Boolean))];
  const known = new Set();

  for (let offset = 0; offset < unique.length; offset += CHUNK_SIZE) {
    const chunk = unique.slice(offset, offset + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    // eslint-disable-next-line no-await-in-loop
    const rows = await query(`SELECT id FROM members WHERE id IN (${placeholders})`, chunk);
    rows.forEach((row) => known.add(String(row.id)));
  }

  return known;
};

const buildFingerprint = ({ source, outletCode, windowStart, windowEnd, bills }) =>
  crypto
    .createHash('sha256')
    .update(
      [source, outletCode, windowStart || '', windowEnd || '', bills.join(',')].join('|'),
      'utf8'
    )
    .digest('hex');

/**
 * Mapping outlet -> merchantId opsional lewat env, contoh:
 * EPICPOS_MERCHANT_MAP={"GTL_GADING_SERPONG":3}
 */
const resolveMerchantId = (outletCode) => {
  const raw = String(process.env.EPICPOS_MERCHANT_MAP || '').trim();

  if (!raw) {
    return 0;
  }

  try {
    const map = JSON.parse(raw);
    const value = Number(map[outletCode]);
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch (error) {
    return 0;
  }
};

module.exports = {
  MAX_ROWS_PER_REQUEST,
  CHUNK_SIZE,
  DEFAULT_PAGE_SIZE,
  DEFAULT_ROW_PAGE_SIZE,
  MAX_PAGE_SIZE,
  STATUSES,
  SEVERITIES,
  httpError,
  clip,
  formatDateOnly,
  formatDateTime,
  parseDateTime,
  parseJsonColumn,
  normaliseOutletCode,
  normaliseWindowDate,
  normaliseStatus,
  normaliseSeverity,
  toPage,
  toPageSize,
  resolveMemberIds,
  buildFingerprint,
  resolveMerchantId
};
