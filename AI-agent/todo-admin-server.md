# TODO ADMIN SERVER

Task board khusus backend REST API Admin - Membership System.

## Status Legend
| Simbol | Status |
|---|---|
| ✅ | DONE |
| 🟨 | IN_PROGRESS |
| ⬜ | TODO |
| 🔴 | BLOCKED |

---

## Scope

File ini hanya untuk endpoint dan logic backend admin:
- route `/api/admin/*`
- auth admin JWT
- admin users + POS token management
- dukungan POS V1 yang terkait token admin

---

## Task Board

| Status | ID | Judul | Deskripsi | Owner | Priority | Depends | Notes |
|---|---|---|---|---|---|---|---|
| ✅ | S-001 | Admin Auth Login | Endpoint login admin + JWT payload `sub,email,name` | AI | High | - | Fix kolom `users.inputDate` sudah dilakukan |
| ✅ | S-002 | Admin Members List | GET `/api/admin/members` + search/filter/pagination | AI | High | - | Sudah dipakai frontend |
| ✅ | S-003 | Admin Member Detail | GET `/api/admin/members/:id` + balance + history | AI | High | S-002 | Sudah dipakai frontend |
| ✅ | S-004 | Admin Redemptions List | GET `/api/admin/redemptions` | AI | Medium | - | Sudah dipakai frontend |
| ✅ | S-005 | Admin Redemption Detail | GET `/api/admin/redemptions/:id` | AI | Medium | S-004 | Sudah dipakai frontend |
| ✅ | S-006 | Admin Tiers List | GET `/api/admin/tiers` | AI | Medium | - | Sudah dipakai frontend |
| ✅ | S-007 | Admin Transactions List | GET `/api/admin/transactions` | AI | Medium | - | Sudah dipakai frontend |
| ✅ | S-008 | Admin Transaction Detail | GET `/api/admin/transactions/:id` | AI | Medium | S-007 | Sudah dipakai frontend |
| ✅ | S-009 | Admin Users List | GET `/api/admin/users` + token summary | AI | Medium | - | Sudah dipakai frontend |
| ✅ | S-010 | Admin User Detail | GET `/api/admin/users/:id` + tokens + merchants aktif | AI | Medium | S-009 | Sudah dipakai frontend |
| ✅ | S-011 | Create POS Token | POST `/api/admin/users/:id/tokens` buat opaque token `pos_live_*` | AI | High | S-010 | Token disimpan di `users_token` |
| ✅ | S-012 | Revoke POS Token | DELETE `/api/admin/users/:id/tokens/:tokenId` revoke langsung | AI | High | S-011 | Immediate revoke teruji |
| ✅ | S-013 | POS Auth by Opaque Token | `authPosV1` validasi Bearer token via DB lookup `users_token` | AI | High | S-011 | Bukan JWT lagi |
| ✅ | S-014 | Merchant Binding Fix | Ikat transaksi POS ke `merchantId` dari token yang dipakai | AI | High | S-013 | Cegah merchant mismatch |
| ✅ | S-015 | POS Integration Doc | Dokumen sample endpoint POS untuk tim eksternal | AI | Medium | S-013 | `server/POS-INTEGRATION.md` |
| ✅ | S-017 | Admin Vouchers CRUD | API admin voucher header: list, detail, create, update, soft delete (`presence=0`) | AI | High | - | Route `/api/admin/vouchers` aktif |
| ✅ | S-018 | Admin Voucher Merchant Scope | API admin untuk simpan/ubah relasi merchant per voucher di `voucher_merchant`; kosong = global | AI | High | S-017 | PUT `/api/admin/vouchers/:id/merchants` |
| ✅ | S-019 | Member Detail Voucher History API | Perluas GET `/api/admin/members/:id` agar include list redeem voucher dari `members_voucher` | AI | Medium | S-003, S-017 | Field response: `voucherHistory` |
| ✅ | S-020 | Admin Promos CRUD | API admin promo header: list, detail, create, update, soft delete (`presence=0`) | AI | High | - | Route `/api/admin/promos` aktif |
| ✅ | S-021 | Admin Promo Merchant Scope | API admin untuk simpan/ubah relasi merchant per promo di `promo_merchant`; kosong = global | AI | High | S-020 | PUT `/api/admin/promos/:id/merchants` |
| ✅ | S-023 | Igourmate DBF Import API | Endpoint `/api/admin/imports/igourmete`: POST upload `.dbf` (parser `dbffile`), GET list batch, GET detail + schema kolom, GET rows, POST commit (kirim baris ke `transaction`, `syncType = 'dbf_igourmate'`), DELETE batch. Staging: `dbf_import_batch` + `dbf_igourmete_daily` (termasuk kolom `member` dari `FMEMBER`) | AI | Medium | - | Smoke test service 34 + HTTP 19 assertion. DDL: `AI-agent/igourmete-dbf-staging.sql` |
| ✅ | S-024 | Admin Points List/Detail | GET `/api/admin/points` (paginasi + filter search/type/archived/`inputDateFrom`..`inputDateTo`, plus `summary` total point in/out/net) dan GET `/api/admin/points/:id` (join `transaction`, `members`, `merchant`, `tier`) | AI | Medium | S-003 | Dipakai halaman `/point` + `/point/:id`; HTTP smoke test sukses (list, filter, detail, 404, 422) |
| ✅ | S-025 | Arsip stack import CSV | Endpoint `/api/admin/imports/member-sales` dihapus dari router; route, controller, parser/validator/service, script test/migrasi, dan dokumen CSV dipindah ke `server/ARCHIVED/` | AI | Low | - | Tabel `import_batch`/`import_line`/`import_member` tidak di-drop. Pengganti: DBF import (`S-023`) |
| ⬜ | S-016 | Admin API Test Collection | Siapkan collection test regresi `/api/admin/*` | PAIR | Medium | S-002..S-012 | Next hardening |

---

## Change Log

| Tanggal | ID Task | Perubahan | Oleh |
|---|---|---|---|
| 2026-04-21 | S-001 | Fix query login admin (`users.inputDate AS created_at`) | AI |
| 2026-04-21 | S-002..S-010 | Selesaikan endpoint list/detail untuk members, redemptions, tiers, transactions, users | AI |
| 2026-04-21 | S-011..S-012 | Implement create/delete opaque POS token dari admin | AI |
| 2026-04-21 | S-013..S-014 | Rewrite auth POS V1 ke DB token lookup + merchant binding fix | AI |
| 2026-04-21 | S-015 | Tambah dokumentasi integrasi POS untuk external team | AI |
| 2026-04-22 | S-017..S-019 | Tambah planning API admin modul Voucher + relasi merchant + history voucher di member detail | AI |
| 2026-04-22 | S-017..S-019 | Implementasi API admin Voucher selesai + server boot sukses | AI |
| 2026-04-22 | S-020..S-021 | Tambah planning API admin modul Promo + relasi merchant | AI |
| 2026-04-22 | S-020..S-021 | Implementasi API admin Promo selesai + smoke test CRUD/scope sukses | AI |
| 2026-04-22 | QA Visual | Validasi report filter, error handling, datepicker, build fix Angular sukses (frontend) | AI |
| 2026-04-27 | S-022 | Reports & Logs | Tambah endpoints report `members-logs` & `users-logs`, template EJS, tambahkan kolom `userName` pada template, verifikasi HTML output, dan tambah logging login sukses ke `members_logs`. | AI |
| 2026-11-26 | S-023 | Igourmate DBF import API: parser `dbffile`, staging `dbf_import_batch`/`dbf_igourmete_daily`, endpoint upload/list/detail/rows/commit/delete, smoke test service + HTTP | AI |
| 2026-11-26 | S-023 | Commit Igourmate mengirim baris `dbf_igourmete_daily` ke `transaction`: `checkUid`→`checkUid`, `member`→`memberId`, `checkDate.checkNo`→`bill`, `timeOpen`→`billDate`, `syncType='dbf_igourmate'`; upsert via unique `bill` | AI |
| 2026-11-26 | S-024 | Admin points API: `GET /api/admin/points` (paginasi, filter search/type/archived/tanggal, `summary`) + `GET /api/admin/points/:id` (join bill/member/merchant/tier); smoke test lokal 43 baris, filter, 404 & 422 lolos | AI |
| 2026-11-26 | S-007, S-008 | Refactor API transactions: tabel utama `transaction` (sebelumnya `points`), point diagregasi per `transactionId` (`SUM` pointIn/pointOut + baris point terakhir untuk tier/archived), filter `type`/`inputDateFrom`..`inputDateTo` memakai kolom `transaction`, detail & list by `transaction.id`; `memberId` kosong dikembalikan `null` | AI |
| 2026-11-26 | S-025 | Arsip stack import CSV "Member Sales Listing Report": route `/api/admin/imports/member-sales` (8 endpoint), controller, `modules/import/member-sales.{parser,validator,service}.js`, 4 script (migrate + 3 test) dan 4 dokumen dipindah ke `server/ARCHIVED/`; mount di `routes/admin/index.js` dihapus. Tidak ada pemanggil di frontend (halaman `/csv-upload` sudah tidak ada), `import_batch` kosong, `transaction.import_batch_id` tidak pernah dibuat. Import DBF Igourmate (S-023) tetap aktif. | AI |
| 2026-11-26 | S-023 follow-up | Seragamkan tipe id member: `points.memberId` + `members_logs.userId` di-ALTER ke `VARCHAR(50)` (mengikuti `members.id`). `members.id` tidak lagi AUTO_INCREMENT → helper `helpers/memberId.js` (`0000`+tahun+12 digit) dipakai register, auto-create by phone (point & redeem), `insertId` diganti ID hasil helper; admin member detail tidak lagi `parseInt`. Smoke test baru `scripts/test-member-id.js` (15 assertions). | AI |

| 2026-12-01 | S-026 | `GET /api/admin/transactions` menyembunyikan transaksi tanpa member (`COALESCE(CAST(t.memberId AS UNSIGNED), 0) > 0`); join agregat `p` dikembalikan ke `buildCountSql()` agar filter `type=point_in|redeem` tidak 500. SQL list/count/detail dikonsolidasi ke `buildListSql()`/`buildCountSql()` + debug lewat `DEBUG_SQL=1` atau `?debugSql=1`. Smoke HTTP 9 assertion lulus. | AI |
| 2026-12-01 | S-027 | `GET /api/admin/transactions` + `/:id` berhenti membaca tabel `points`: join agregat `p`, `points pl`, `tier tr` dihapus dari `buildListSql()`/`buildCountSql()`; kolom `pointIn`/`pointOut`/`pointRows`/`pointId`/`pointNote`/`tierName`/`archived`/`transactionDate` hilang dari response (tanggal pakai `billDate`); `type=point_in` kini 422, `type=redeem` pakai `t.totalRedeem`. Smoke HTTP 20 assertion lulus. | AI |
| 2026-12-01 | S-028 | Endpoint baru `GET /api/admin/transactions/outlets` (JWT): daftar outlet unik dari `transaction.outletCode` (`presence = 1`, tanpa nilai kosong, urut A-Z) → `{ total, rows: [...] }`; didaftarkan **sebelum** `/:id` agar tidak tertangkap sebagai id. `GET /api/admin/transactions` menerima filter `?outletCode=` (exact match `t.outletCode = ?`, kosong = semua outlet) di `buildFilter()`. Smoke HTTP sementara 13 assertion lulus. | AI |

| 2026-12-01 | S-029 | `GET /api/admin/members/:id` menambah `transactionHistory` (maks 50 transaksi terbaru member: `t.memberId = members.id`, `presence = 1`, `LEFT JOIN merchant`) berisi `id, bill, billDate, totalAmount, totalRedeem, redeemCode, approvalCode, status, syncType, outletCode, note, merchantName` untuk tabel riwayat transaksi di halaman detail member. Field lama (`member`, `balance`, `history`, `voucherHistory`) tidak berubah. Smoke HTTP sementara 14 assertion lulus. | AI |

| 2026-12-01 | S-030 | `GET /api/admin/users/:id` menambah `loginHistory` dari tabel `users_logs` (`WHERE userId = ?`, `ORDER BY id DESC LIMIT 30`) berisi `id, userId, note, success, inputDate` untuk kartu Login History di halaman detail user admin. Field lama (`user`, `tokens`, `merchants`) tidak berubah. Smoke HTTP sementara 15 assertion lulus. | AI |
| 2026-12-01 | S-031 | Perbaikan `Incorrect arguments to mysqld_stmt_execute` (MySQL `ER_WRONG_ARGUMENTS` 1210) pada `/api/admin/imports/epicpos`: `LIMIT/OFFSET` di `epicpos.service.js` & `igourmete.service.js` di-inline dari nilai integer, `config/db.js` retry via text protocol + `console.warn`, `errorHandler.js` selalu log `code/errno/sqlMessage/sql`. Test staging 21+20+11 assertion lulus. | AI |
| 2026-12-01 | S-032 | Konfirmasi production **MySQL 8.0.33** (lokal MariaDB 10.4) → aturan `LIMIT`/`OFFSET` dipertegas, `config/db.js` menambah warning mismatch placeholder, `GET /api/health` menambah `version/env/node/startedAt` (verifikasi deploy) + swagger, script diagnosa baru `scripts/check-stmt-arguments.js` (8 kasus argumen prepared statement). Hasil lokal: param kurang & param object = 1210. Probe 10 assertion lulus, suite staging 21+20+11 tetap hijau. | AI |
| 2026-12-01 | S-033 | Query jalur `epicpos` disamakan untuk MySQL 8.0.33: `BATCH_COLUMNS`/`BATCH_SELECT` (tanpa `SELECT *`), helper `limitClause()` (LIMIT/OFFSET inline + `Math.trunc`), upsert `transaction` `epicpos`/`igourmete` tanpa `VALUES(col)` & tanpa `AS new` (16/13 placeholder lewat `TRANSACTION_UPSERT_SQL` + `buildTransactionUpsertParams`), guard baru `assertPlaceholderCount()` di `config/db.js`, dan `fetchExistingBills()` supaya `inserted`/`updated` deterministik (bukan dari `affectedRows`). Test baru `scripts/test-epicpos-commit-upsert.js` (11 assertion) + suite staging 21+20+11 lulus. | AI |
| 2026-12-02 | S-034 | `GET /api/admin/transactions`: filter rentang `?inputDateFrom=&inputDateTo=` sekarang memakai `DATE(t.billDate)` (tanggal nota POS, sama dengan kolom DATE di admin) menggantikan `DATE(t.inputDate)`; nama query param tidak berubah sehingga kontrak API & klien admin tetap kompatibel, `t.inputDate` hanya untuk audit. SQL final diverifikasi lewat `?debugSql=1` (`DATE(t.billDate) >= ?` / `<= ?`). | AI |
