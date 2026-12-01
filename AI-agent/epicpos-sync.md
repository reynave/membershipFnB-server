# EpixPOS Check Sync — Kontrak Staging → `transaction`

Sinkronisasi data check `OP_MonthlyCheck` dari app **epicExport** (SQL Server,
di belakang NAT) ke server membership **mitralink.com** (Express + MariaDB).

Pola yang dipakai sama dengan import DBF iGourmete: data masuk ke **tabel
staging**, admin review, lalu **commit manual** ke tabel `transaction`
(`INSERT ... ON DUPLICATE KEY UPDATE` pada `transaction.bill`). Jalur ini
**tidak** menulis `points`, jadi saldo point member tidak berubah.

```
epicExport (SQL Server lokal)                 server membership (mitralink.com)
──────────────────────────                    ─────────────────────────────────
GET OP_MonthlyCheck  ──push (HTTPS)──▶  POST /api/v1/pos/checks  ─▶ epicpos_sync_batch
  (bill = OUTLET.YYYYMMDD.CHECKID)                                 epicpos_check_daily (STAGED)
                                                                         │
                                          Admin App / curl:              │
                                          POST /api/admin/imports/epicpos/:id/commit
                                                                         ▼
                                                                  transaction (syncType = 'EpixPOS')
```

Arah **push** dipilih karena mesin POS berada di jaringan lokal (NAT) sehingga
server membership tidak mungkin menghubungi POS.

---

## 1. Autentikasi

| Sisi | Header / konfigurasi |
|---|---|
| epicExport → server | `x-api-key: <SYNC_API_KEY>` (middleware `src/middleware/authSyncKey.js`) |
| Admin review / commit | `Authorization: Bearer <JWT admin>` (middleware `auth.js`) |

- `SYNC_API_KEY` **wajib** di-set di `server/.env`. Kalau kosong, endpoint push
  membalas `503 { success:false, message:'SYNC_API_KEY belum dikonfigurasi di server' }`.
- Perbandingan key memakai `crypto.timingSafeEqual` (bukan `===`).
- Kunci ini **bukan** pengganti JWT POS; route lain di `/api/v1/pos/*` tetap
  memakai `authPosV1` sesuai `POS_V1_JWT_REQUIRED`.

---

## 2. `POST /api/v1/pos/checks` (push, API key)

Body:

```json
{
  "source": "EpixPOS",
  "outletCode": "GTL_GADING_SERPONG",
  "actor": "epicExport:GTL_GADING_SERPONG",
  "window": { "startDate": "2026-09-15", "endDate": "2026-09-15" },
  "rows": [
    {
      "checkId": "10018",
      "checkUid": "GTL_GADING_SERPONG:20260915:10018",
      "bill": "GTL_GADING_SERPONG.20260915.10018",
      "memberId": "00002024000000001498",
      "totalAmount": 3480965,
      "billDate": "2026-09-15 19:27:45",
      "note": "EpixPOS 3rd party",
      "syncType": "EpixPOS"
    }
  ],
  "override": false,
  "autoCommit": false
}
```

| Field | Wajib | Aturan |
|---|---|---|
| `outletCode` | ya | `[A-Za-z0-9_- ]{1,50}`. Fallback: header `x-outlet-code` → `EPICPOS_DEFAULT_OUTLET`. |
| `rows` | ya | 1–500 baris per request (`MAX_ROWS_PER_REQUEST`). Lebih dari itu → `422`. |
| `rows[].bill` | ya | Maks 50 karakter. **Format `OUTLET.YYYYMMDD.CHECKID`** supaya tidak bentrok antar outlet pada `transaction.bill` (UNIQUE). |
| `rows[].billDate` | ya | String waktu lokal POS `YYYY-MM-DD HH:MM:SS`. Disimpan apa adanya (tanpa konversi timezone). Format salah → baris `ERROR`. |
| `rows[].totalAmount` | ya | Angka ≥ 0, dibulatkan ke `BIGINT`. |
| `rows[].memberId` | tidak | Dikirim apa adanya. Kalau tidak ada di `members.id` → baris `WARNING` (tetap boleh commit). |
| `window.startDate`/`endDate` | tidak | `YYYY-MM-DD`, hanya untuk jejak audit batch. |
| `override` | tidak | `true` → tetap buat batch baru walau fingerprint (bill + window + outlet) sudah ada. |
| `autoCommit` | tidak | `true` → setelah staging langsung commit (hanya kalau `errorCount = 0`). |

### Severity per baris

| Severity | Kapan | Efek commit |
|---|---|---|
| `OK` | valid | ikut di-commit |
| `WARNING` | `memberId` tidak terdaftar, atau `bill` duplikat di payload yang sama | ikut di-commit (`memberId` apa adanya) |
| `ERROR` | `bill` kosong, `totalAmount` bukan angka/negatif, `billDate` tidak valid | **memblokir commit** batch tersebut |

### Balasan `201`

```json
{
  "success": true,
  "message": "Batch #12 staged (17 OK, 0 WARNING, 0 ERROR)",
  "data": {
    "batchId": 12,
    "source": "EpixPOS",
    "outletCode": "GTL_GADING_SERPONG",
    "window": { "startDate": "2026-09-15", "endDate": "2026-09-15" },
    "rowCount": 17,
    "okCount": 17,
    "warningCount": 0,
    "errorCount": 0,
    "status": "STAGED",
    "canCommit": true,
    "duplicateBills": [],
    "unknownMembers": [],
    "commit": null
  }
}
```

Kode status lain: `401` (key salah / tidak ada), `409` (fingerprint duplikat —
`errors.existingBatchId` berisi batch lama), `422` (payload/outlet tidak valid),
`503` (`SYNC_API_KEY` belum diset).

---

## 3. Endpoint Admin (review & commit)

Semua butuh JWT admin.

| Method | URL | Keterangan |
|---|---|---|
| GET | `/api/admin/imports/epicpos` | List batch. Query: `page`, `pageSize` (maks 200), `status` (`STAGED`/`COMMITTED`/`REJECTED`), `outletCode`, `search` (outlet/created_by/id) |
| GET | `/api/admin/imports/epicpos/:batchId` | Detail batch + `canCommit` + `commitResult` |
| GET | `/api/admin/imports/epicpos/:batchId/rows` | Baris staging. Query: `page`, `pageSize`, `severity`, `search` (bill/checkUid/checkId/memberId/message) |
| POST | `/api/admin/imports/epicpos/:batchId/commit` | Upsert baris valid ke `transaction` |
| DELETE | `/api/admin/imports/epicpos/:batchId` | Hapus batch **STAGED** (COMMITTED → `409`) |

Aturan commit:

1. Batch harus `STAGED` (`COMMITTED`/`REJECTED` → `409`).
2. `error_count > 0` → `409` (perbaiki data di POS, push ulang).
3. Baris `severity <> 'ERROR'` di-upsert ke `transaction` dengan mapping:

   | Staging | `transaction` |
   |---|---|
   | `checkUid` | `checkUid` |
   | `memberId` | `memberId` |
   | `epicpos_sync_batch.outletCode` | `outletCode` (dari header batch) |
   | `bill` | `bill` (UNIQUE → kunci idempotensi) |
   | `totalAmount` | `totalAmount` |
   | `billDate` | `billDate` |
   | `note` | `note` |
   | `syncType` | `syncType` (`EpixPOS`) |
   | — | `merchantId` = 0 (default; override lewat `EPICPOS_MERCHANT_MAP`) |
   | — | `totalRedeem` = 0, `redeemCode`/`approvalCode` = `''` |

4. Batch ditandai `COMMITTED` + `committed_by`, `committed_at`, `commit_result`
   (JSON berisi `inserted`/`updated`/`skipped`).
5. Commit ulang batch **baru** dengan bill yang sama → `updated`, **bukan**
   duplikat (`transaction.bill` UNIQUE).

Balasan commit:

```json
{
  "success": true,
  "message": "EpixPOS sync batch committed",
  "data": {
    "batchId": 12,
    "status": "COMMITTED",
    "outletCode": "GTL_GADING_SERPONG",
    "inserted": 17,
    "updated": 0,
    "skipped": 0,
    "transactions": { "inserted": 17, "updated": 0, "skipped": 0, "syncType": "EpixPOS", "merchantId": 0 }
  }
}
```

---

## 4. Tabel staging

DDL: `server/AI-agent/epicpos-sync-staging.sql`. Terapkan dengan:

```powershell
cd c:\nodejs\membership\server
node scripts/apply-epicpos-staging.js
```

Script membaca file SQL, membuang komentar `--`, memecah per `;`, lalu
mengeksekusi berurutan. Semua statement `CREATE TABLE IF NOT EXISTS` → aman
dijalankan berulang. **Untuk production**, jalankan DDL yang sama (misalnya via
HeidiSQL/phpMyAdmin) sebelum deploy kode — salin isi
`AI-agent/epicpos-sync-staging.sql`.

`epicpos_check_daily.batchId` punya FK `ON DELETE CASCADE` ke
`epicpos_sync_batch` (menghapus header ikut menghapus baris staging).

---

## 5. Environment server

```ini
# server/.env
SYNC_API_KEY=epicpos_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
# Opsional
EPICPOS_DEFAULT_OUTLET=
EPICPOS_MERCHANT_MAP={}
```

- `SYNC_API_KEY` harus sama dengan `MEMBERSHIP_SYNC_API_KEY` di epicExport.
- `EPICPOS_MERCHANT_MAP` contoh: `{"GTL_GADING_SERPONG":3}` — outlet yang tidak
  terdaftar memakai `merchantId = 0` (sama seperti import DBF).
- Restart server setelah mengubah `.env` (nodemon tidak memantau `.env`).

---

## 6. Sisi epicExport (pengirim)

| Env | Fungsi |
|---|---|
| `MEMBERSHIP_BASE_URL` | Default `https://mitralink.com` |
| `MEMBERSHIP_SYNC_API_KEY` | Sama dengan `SYNC_API_KEY` server |
| `SYNC_OUTLET_CODE` | Opsional; kalau kosong dipakai nama database EpicPOS |
| `SYNC_BATCH_SIZE` | Baris per request (default 200 — aman di bawah limit body 1MB) |
| `SYNC_TIMEOUT_MS` | Timeout per request (default 20000) |
| `SYNC_RETRY_COUNT` | Jumlah percobaan (default 3) |
| `SYNC_RETRY_DELAY_MS` | Jeda dasar retry (default 1000, dikali nomor percobaan) |

Retry hanya untuk gangguan jaringan/timeout/HTTP 5xx/429. `409` (duplikat)
dilaporkan sebagai `duplicate: true` pada batch terkait dan push lanjut ke batch
berikutnya.

Cara menjalankan:

```powershell
# cek payload tanpa mengirim apa pun
node scripts/push-check.js --db=GTL_GADING_SERPONG --start=2026-09-15 --end=2026-09-15 --dry-run

# push ke staging (commit menyusul dari admin)
node scripts/push-check.js --db=GTL_GADING_SERPONG --start=2026-09-15 --end=2026-09-15

# atau lewat HTTP API epicExport
# POST http://localhost:5000/api/GTL_GADING_SERPONG/check/push?startDate=2026-09-15&endDate=2026-09-15&dryRun=1
```

Tanggal & jam diformat di SQL Server (`CONVERT(..., 23)` untuk `checkDate` dan
`CONVERT(..., 120)` untuk `billDate`) supaya jam `TimeOpen` tidak bergeser
karena konversi timezone saat JSON serialisasi.

---

## 7. Test

```powershell
# server: API key, staging, severity, commit, idempotensi, delete, validasi (21 assertion)
cd c:\nodejs\membership\server
node scripts/test-epicpos-sync-http.js

# epicExport: bill prefix, batching, retry, duplicate, API key (12 assertion, tanpa SQL Server)
cd c:\nodejs\membership\epicExport
node scripts/test-push-check.js
```

End-to-end manual (SQL Server + MySQL lokal):

```powershell
# 1. push check tanggal 2026-11-25 ke server lokal
cd c:\nodejs\membership\epicExport
$env:MEMBERSHIP_BASE_URL='http://127.0.0.1:3200'
node scripts/push-check.js --db=GTL_GADING_SERPONG --start=2026-11-25 --end=2026-11-25

# 2. commit dari admin
#    POST /api/admin/imports/epicpos/{batchId}/commit (Bearer JWT admin)

# 3. verifikasi
#    SELECT bill, memberId, totalAmount, billDate, syncType
#      FROM transaction WHERE syncType = 'EpixPOS' AND bill LIKE 'GTL_GADING_SERPONG.%';
```

---

## 8. Keputusan & batasan yang disepakati

1. **`bill` selalu ber-prefix outlet** (`OUTLET.YYYYMMDD.CHECKID`) agar dua
   outlet dengan `CheckID` sama tidak saling menimpa di `transaction.bill`
   (UNIQUE). Bill > 50 karakter dibuang di epicExport (bukan dipotong diam-diam)
   dan dilaporkan di `skipped`.
2. **`memberId` dikirim apa adanya** dari `OP_MonthlyItemDiscount.Remark`. Kode
   yang tidak ada di `members.id` menjadi `WARNING` (tidak memblokir commit) dan
   dicatat di `unknownMembers`. Mapping `Remark` ke member yang benar masih
   perlu konfirmasi bisnis.
3. `transaction.merchantId` default `0`; isi `EPICPOS_MERCHANT_MAP` kalau outlet
   perlu dikaitkan ke merchant tertentu.
4. Tidak ada penulisan `points` — akumulasi point dari data historis adalah
   pekerjaan terpisah.
5. `admin.transactions.controller.js` me-join `CAST(t.memberId AS UNSIGNED) = m.id`,
   sehingga `memberId` non-numerik tidak menampilkan nama member di UI admin.
   Ini batasan lama, bukan regresi dari sinkronisasi ini.
6. Baris staging **tidak** dihapus setelah commit (audit). Batch `COMMITTED`
   tidak bisa dihapus lewat API.
7. Duplikasi dijaga dua lapis: `fingerprint` batch (outlet + window + daftar
   bill) menolak push ulang identik dengan `409`, dan `transaction.bill` UNIQUE
   membuat commit ulang bersifat update.
8. `transaction.outletCode` diisi dari `epicpos_sync_batch.outletCode` (header
   batch), bukan dari payload baris check, sehingga transaksi EpixPOS bisa
   difilter per outlet. Nilai ini ikut di-update saat commit ulang (`ON DUPLICATE
   KEY UPDATE`).
