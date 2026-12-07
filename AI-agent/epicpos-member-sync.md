# EPIXPOS — Push Member (`Member` → `members`)

Kontrak endpoint yang dipakai `epicExport` untuk memindahkan member EpixPOS
(SQL Server, tabel `Member`) ke MySQL `members`. **Tanpa staging**: baris baru
langsung di-`INSERT`, member yang sudah ada dilewati.

Kode:

| Layer | File |
| --- | --- |
| Route | `src/routes/admin/admin.epicpos-members.routes.js` (mount: `src/routes/admin/index.js`) |
| Controller | `src/controllers/admin/admin.epicpos-members.controller.js` |
| Service | `src/modules/sync/epicpos-members.service.js` (`syncMembers`, `MAX_ROWS_PER_REQUEST`) |
| Pengirim | `epicExport/src/services/memberSync.service.js` + CLI `epicExport/member.js` |

---

## 1. Endpoint

```
POST /api/admin/sync/epicPos/members
```

- Middleware: `authSyncKey` → wajib header `x-api-key: <SYNC_API_KEY>`.
- Body JSON, maksimal **500 baris** per request (`MAX_ROWS_PER_REQUEST`).
- Status sukses: **201**.

```powershell
$key = (Select-String -Path server\.env -Pattern '^SYNC_API_KEY=').Line -replace '^SYNC_API_KEY=', ''
Invoke-RestMethod -Method Post -Uri "http://localhost:3200/api/admin/sync/epicPos/members" `
  -Headers @{ 'x-api-key' = $key; 'x-source' = 'EpixPOS' } `
  -ContentType 'application/json' `
  -Body (@{
    source   = 'EpixPOS'
    database = 'GTL_GADING_SERPONG'
    actor    = 'epicExport:GTL_GADING_SERPONG'
    rows     = @(@{ id = '00002023000000000001'; phone = '081288938579'; email = 'a@b.com'; birthdate = '1975-07-03'; name = 'VERONICA00' })
  } | ConvertTo-Json -Depth 5)
```

## 2. Body

| Field | Wajib | Keterangan |
| --- | --- | --- |
| `rows` | ya | Array 1–500 baris. Kosong / bukan array / >500 → `422`. |
| `source` | tidak | Default `EpixPOS`; fallback header `x-source`. |
| `database` | tidak | Nama database SQL Server asal (maks 128), dipakai untuk jejak/log. Fallback `outletCode` / header `x-outlet-code`. |
| `actor` | tidak | Pengirim, default `epicExport`. |

Baris:

| Field | Keterangan |
| --- | --- |
| `id` | Kode member POS (`Member.Member_ID`), maks 50. Wajib; menentukan skip/insert. |
| `phone` | Maks 50. Kosong → diisi `id`. |
| `email` | Maks 190. Kosong → diisi `id`. |
| `birthdate` | `YYYY-MM-DD` atau ISO datetime; tidak valid/kosong → `1990-01-01`. |
| `name` | Maks 120; kosong → diisi `id`. |
| `address` | Teks alamat (maks 500). Sumber: DBF `FDELIADDR1` → SQL Server `Member.Street`. Kosong → `''`. |
| `sex` | Gender `Male`/`Female`. Sumber: DBF `FSEX` → SQL Server `Member.Gender` (`'Male'/'FEMALE'` diseragamkan). Kosong → `''`. |
| `jointDate` | Tanggal join `YYYY-MM-DD`. Sumber: DBF `FJOINDATE` → SQL Server `Member.RegDate`. Tidak valid → `''`. |
| `tierId` | Angka kelas member (`TINYINT UNSIGNED`). Sumber: DBF `FMCLASS` → SQL Server `Member.MemberType` (teks `'0001'` → `1`). Kosong/non-numerik → `0`. |

### Peta field DBF EpixPOS → `members`

Empat field DBF yang sebelumnya tertinggal sekarang dipetakan lewat SQL Server
`Member` (karena `member.js` membaca SQL Server, bukan file DBF langsung):

| Field DBF | Kolom SQL Server | Kolom `members` | Catatan |
| --- | --- | --- | --- |
| `FDELIADDR1` | `Street` | `address` | Teks, di-trim. |
| `FSEX` | `Gender` | `sex` | `Male`/`FEMALE` → `Male`/`Female`. |
| `FJOINDATE` | `RegDate` | `jointDate` | Diambil bagian tanggal `YYYY-MM-DD`. |
| `FMCLASS` | `MemberType` | `tierId` | Teks `'0001'` → angka `1`. |

`initDatabase` menambahkan/memperbaiki kolom ini otomatis (idempoten) untuk
database lama: `address` TEXT (nullable), `sex` VARCHAR(10), `jointDate`
VARCHAR(10). `jointDate` sengaja disimpan sebagai string `YYYY-MM-DD` agar
perluasan kolom lama `VARCHAR(3)` tidak mengubah data kosong menjadi tanggal nol.


epicExport sudah merapikan baris sebelum request (`memberSync.service.js`):
teks di-trim, placeholder `' 0 '` dikirim sebagai string kosong, dan `name`
diubah ke Title Case (`AGNES  CHOU` → `Agnes Chou`). Nilai kosong itu lalu
diisi `id` oleh server.

## 3. Aturan penyimpanan

1. Normalisasi dulu (`normaliseMemberRow`), lalu tolak baris yang tidak layak
   (id kosong, panjang melebihi kolom) → dihitung `invalid`.
2. `id` ganda **di dalam satu payload** dibuang sekali → dihitung `duplicate`.
3. Cek `members` sekaligus untuk `id`/`phone`/`email`:
   - `id` sudah ada → `existing` (tidak di-update, tidak di-insert ulang).
   - `phone`/`email` milik member lain → `conflicted` (tidak menggagalkan request).
4. Sisanya di-`INSERT IGNORE` dengan `verified = 0`, `activated = 0`,
   `password_hash` = bcrypt dari 32 hex acak (dibuang, member tidak bisa login
   sampai reset password — sama seperti import DBF Igourmate).
5. `INSERT IGNORE` menangani bentrok yang lolos pra-cek (race condition);
   selisihnya tetap dilaporkan sebagai `conflicted`.
6. `birthdate` default `1990-01-01` mengikuti skema `members` (NOT NULL).

SQL inti (parameterized):

```sql
INSERT IGNORE INTO members
  (id, phone, email, name, birthdate, address, sex, jointDate, tierId,
   password_hash, verified, activated)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0), ...
```

## 4. Response

```json
{
  "success": true,
  "message": "Members synced — 2 inserted, 1 existing, 1 skipped (conflict/invalid/duplicate).",
  "data": {
    "source": "EpixPOS",
    "database": "GTL_GADING_SERPONG",
    "received": 5,
    "candidates": 3,
    "inserted": 2,
    "existing": 1,
    "conflicted": 1,
    "invalid": 1,
    "duplicate": 1,
    "skipped": 4,
    "skippedDetails": [
      { "rowNo": 4, "id": null, "name": null, "phone": null, "email": null, "reason": "id wajib diisi" },
      { "rowNo": 5, "id": "00002023000000000001", "name": "Duplikat", "phone": "0812...", "email": "a@b.com", "reason": "id duplikat di payload (sama dengan baris 1)" },
      { "rowNo": 6, "id": "TESTSYNC", "name": "Bentrok", "phone": "0812...", "email": "x@y.com", "reason": "phone sudah dipakai member 0000..." }
    ],
    "durationMs": 42
  }
}
```

- `skipped = existing + conflicted + invalid + duplicate`.
- `skippedDetails` maksimal 50 baris (agregat bentrok INSERT tanpa `rowNo`).

## 5. Status error

| Status | Kapan |
| --- | --- |
| `401` | `x-api-key` tidak ada / salah |
| `422` | `rows` kosong / bukan array / > 500 baris |
| `500` | Error MySQL tak terduga |
| `503` | `SYNC_API_KEY` belum diset di server |

`epicExport` menerjemahkan `404` dari endpoint ini menjadi pesan
"Endpoint … belum tersedia" (server lama belum punya route-nya).

## 6. Cara menjalankan dari epicExport

```powershell
cd epicExport

# lihat rencana + sample, tanpa request HTTP
node member.js --db=GTL_GADING_SERPONG --dry-run

# kirim (default 200 baris/request -> 10 batch untuk 1.849 member)
npm run push:member -- --db=GTL_GADING_SERPONG

# tanpa argumen: ditanya nama database
node member.js
```

Opsi: `--db=<NAMA>`, `--batch-size=<1..500>`, `--dry-run`, `--base-url=<url>`
(lihat README epicExport). Ringkasan balasan berisi `totals` + `batches`, jadi
jumlah `inserted`/`existing`/`conflicted` bisa langsung dilaporkan ke operator.

## 7. Test

```powershell
# server (MySQL harus jalan; butuh SYNC_API_KEY di server/.env)
cd server
node scripts/test-epicpos-members-http.js

# epicExport (offline, tanpa SQL Server / server membership)
cd epicExport
node scripts/test-push-member.js
```

Test server memakai prefix `TESTSYNC` dan menghapus barisnya di `finally`.
