# Kontrak REST API: Member DBF Import (langsung ke `members`)

Status: **implemented** (server + admin UI).
Konsumen: halaman admin Angular `/members`, tombol **Upload DBF**
(`admin/src/app/features/members/list/`).

Sumber: `Member.dbf` (master member EpixPOS). DBF reader: `dbffile`
(via `src/modules/import/igourmete-dbf.parser.js`).

---

## 1. Kenapa TANPA staging?

Import member berbeda dari import Igourmate/check/transaksi:

- `members.id` adalah **PRIMARY KEY** kode member EpixPOS → import bersifat
  **idempotent**: file yang sama boleh di-upload berulang tanpa menggandakan data.
- DBF Member hanya berisi **profil** (nama, telepon, email, DOB, alamat, gender,
  join date, tier). Tidak ada transaksi/poin yang perlu direview per baris.
- Member yang sudah ada **tidak di-insert ulang**; profilnya di-update (backfill
  field kosong). Ledger poin/transaksi tidak disentuh.
- Kebutuhan "lihat dulu sebelum simpan" dipenuhi `dryRun`, jadi tidak perlu tabel
  staging (`dbf_import_batch` + baris staging) dan langkah commit terpisah.
- Staging yang ada tetap dipakai untuk data yang memang butuh review/dedup per
  `bill` (Igourmate, member sales, check EpixPOS).

---

## 2. Implementasi server

| File | Isi |
|---|---|
| `src/modules/import/member-dbf.service.js` | Parse DBF, mapping kolom, normalisasi, klasifikasi insert/update/unchanged/conflict, transaksi INSERT+UPDATE |
| `src/controllers/admin/admin.members-dbf.controller.js` | Multer memory upload (20 MB, `.dbf`), `dryRun`, response envelope |
| `src/routes/admin/admin.members.routes.js` | `POST /api/admin/members/import-dbf` |
| `scripts/test-member-dbf-import-http.js` | HTTP/route smoke test (58 assertion, termasuk konversi tanggal `YYYYMMDD`, `FPHONE1` -> `phone`, dan detail member) |

---

## 3. POST `/api/admin/members/import-dbf`

Header: `Authorization: Bearer <JWT admin>` (middleware `auth`).
`Content-Type: multipart/form-data`.

| Field | Wajib | Isi |
|---|---|---|
| `file` | ya | File `.dbf` asli, maks 20 MB (ekstensi `.dbf` divalidasi; MIME `text/plain` ditoleransi karena asosiasi OS) |
| `encoding` | tidak | `auto` (default, pakai language driver byte 29) atau mis. `windows-1252` |
| `dryRun` | tidak | `1`/`true` → hanya preview + rencana aksi, **tidak menulis** DB |

Balasan memakai envelope standar:

```json
{ "success": true, "message": "Member DBF imported", "data": { } }
```

Status: `201` untuk import nyata, `200` untuk `dryRun`, `422` untuk file/kolom
tidak valid, `401` tanpa token.

### Field `data`

| Field | Isi |
|---|---|
| `fileName`, `encoding`, `actor`, `dryRun` | konteks file |
| `recordCount`, `rowCount`, `columns` | info DBF |
| `mapping` | `{ id: 'FMEMBERID', address: 'FDELIADDR1', ... }` (null bila tidak ketemu) |
| `deleted`, `invalid`, `candidates`, `skipped` | jumlah baris |
| `planned` | `{ insert, update, unchanged, conflict }` (hasil klasifikasi) |
| `inserted`, `updated`, `unchanged`, `conflicted` | hasil nyata (dry run: 0) |
| `phoneFallback` | baris insert yang nomor DBF-nya sudah dipakai member lain sehingga disimpan memakai kode member |
| `preview` | maks 20 baris pertama + `action` |
| `issues` | maks 50 masalah per baris (`rowNo`, `id`, `message`) |

---

## 4. Mapping kolom DBF (kandidat, case-insensitive)

Nama field yang benar-benar ada dipakai; kandidat pertama yang cocok menang.
Kolom asli `Member.dbf` EpixPOS sudah dikonfirmasi lewat `dryRun=1`:
`FMEMBER`, `FNAME`, `FPHONE1`, `FDELIADDR1`, `FDOB`, `FSEX`, `FJOINDATE`,
`FMCLASS` (lihat bagian 8 untuk catatan `FPHONE1..3`).

| Field logis | Kandidat |
|---|---|
| `id` | `FMEMBER`, `FMEMBERID`, `FMEMBER_ID`, `MEMBERID`, `MEMBER_ID`, `FKODE`, `FCODE`, `CODE` |
| `name` | `FNAME`, `FNAMA`, `FNAMALENGKAP`, `FDISPLAYNAME`, `FULLNAME`, `DISPLAYNAME`, `NAME` |
| `firstName`/`lastName` | `FIRSTNAME`/`LASTNAME`, `FNAMADEPAN`/`FNAMABELAKANG` (dipakai bila `name` tidak ada) |
| `phone` | `FPHONE1`, `FPHONE2`, `FPHONE3`, `FPHONE`, `FMOBILE`, `FMOBILENO`, `FHANDPHONE`, `FTELP`, `FTELEPON`, `FNOTELP`, `FTEL`, `MOBILE`, `PHONE` |
| `email` | `FEMAIL`, `FEMAILADDRESS`, `EMAIL` |
| `birthdate` | `FDOB`, `FBIRTHDATE`, `FBIRTHDAY`, `FTGLLAHIR`, `FTANGGALLAHIR`, `DOB` |
| `address` | `FDELIADDR1`, `FADDRESS`, `FADDR`, `FALAMAT`, `FALAMAT1`, `ADDRESS` |
| `sex` | `FSEX`, `FGENDER`, `SEX`, `GENDER` |
| `jointDate` | `FJOINDATE`, `FJOINTDATE`, `FJOIN`, `FTGLJOIN`, `FTANGGALJOIN`, `JOINDATE`, `REGDATE` |
| `tierId` | `FMCLASS`, `FMEMBERCLASS`, `FCLASS`, `FMEMBERTYPE`, `MEMBERTYPE` |

Bila kolom `id` tidak ditemukan → `422` berisi `columns` yang ada + daftar
kandidat `id`, supaya nama kolom asli bisa dikonfirmasi tanpa menebak.

## 5. Normalisasi

| Kolom | Aturan |
|---|---|
| `id` | trim; `''`/`'0'` = invalid; maks 50 |
| `name` | `FNAME` → `firstName + lastName` → fallback `id`; maks 120 |
| `phone` | `FPHONE1` (cadangan `FPHONE2`/`FPHONE3`); `'0'`/kosong → `id`; maks 50 (UNIQUE) |
| `email` | lowercase; kosong → `id.toLowerCase()`; maks 190 (UNIQUE) |
| `birthdate` | `FDOB` → `YYYY-MM-DD` valid (tahun ≥ 1900), selain itu `null` |
| `address` | `'0'`/kosong → `''`; maks 500; INSERT menyimpan `NULL` bila kosong |
| `sex` | `M`/`L`/`laki*` → `Male`, `F`/`perempuan*` → `Female`, lainnya Title Case |
| `jointDate` | `FJOINDATE`/`FJOINTDATE` → `YYYY-MM-DD` valid, selain itu `''` |
| `tierId` | digit dari `FMCLASS` (`'0002'` → `2`), kosong → `0`, maks 255 |

`FDOB` dan `FJOINDATE`/`FJOINTDATE` di `Member.dbf` EpixPOS bertipe **Character**
berisi `YYYYMMDD` (mis. `19851231`), bukan tipe `D`. Keduanya dikonversi lewat
`parseDateValue` (`src/modules/import/igourmete-dbf.parser.js`) sehingga tersimpan
sebagai `YYYY-MM-DD` di kolom DATE MySQL. Kolom DBF bertipe `D` (Date) juga
diterima, jadi file dari POS lain tetap aman.

`members.birthdate` NOT NULL: INSERT memakai `DEFAULT_BIRTHDATE`
(`1990-01-01`) bila DBF kosong. UPDATE tidak menimpa birthdate dengan kosong.

`GET /api/admin/members/:id` (halaman detail member) mengembalikan `address`,
`sex`, `birthdate`, dan `jointDate`. Kedua tanggal dinormalisasi ke
`YYYY-MM-DD` (atau `null` untuk `0000-00-00`/kosong) supaya UI tidak menampilkan
`Invalid Date`.

---

## 6. Aksi per baris

| Kondisi | Aksi |
|---|---|
| ditandai deleted di DBF | `deleted` → dilewati |
| `id` kosong / `'0'` / > 50 karakter | `invalid` → dilewati |
| `id` duplikat di dalam file | baris kedua dst. `invalid` |
| `id` sudah ada di `members` | **UPDATE** hanya `name`/`phone`/`birthdate`/`address`/`sex`/`jointDate`/`tierId` yang berbeda & tidak kosong di DBF; tanpa perubahan → `unchanged` |
| `id` baru, tapi `email` sudah dipakai member lain (atau baris lain di file) | `conflict` → tidak di-insert |
| `id` baru, tapi `phone` sudah dipakai member lain / baris lain di file | tetap **INSERT** memakai kode member sebagai `phone` (dihitung `phoneFallback`), dicatat di `issues` |
| selain itu | **INSERT** (`INSERT IGNORE`, `password_hash` bcrypt acak, `verified`/`activated` = 0) |

`id`/`email` tidak pernah di-update karena menjadi unique key; baris lama
dicocokkan lewat `id`. `phone` di-update dari `FPHONE1`, kecuali nomornya sudah
dipakai member lain (`phone` UNIQUE) — nomor seperti itu dibiarkan apa adanya dan
dicatat di `issues`. Semua INSERT + UPDATE berjalan dalam satu transaksi
(rollback bila error).

---

## 7. Contoh

```bash
curl -X POST "http://localhost:3200/api/admin/members/import-dbf" \
  -H "Authorization: Bearer <JWT admin>" \
  -F "file=@Member.dbf" \
  -F "encoding=auto"
```

Preview tanpa menyimpan:

```bash
curl -X POST "http://localhost:3200/api/admin/members/import-dbf" \
  -H "Authorization: Bearer <JWT admin>" \
  -F "file=@Member.dbf" \
  -F "dryRun=1"
```

---

## 8. Batasan

- File yang sedang dibuka FoxPro/EpixPOS terkunci (`EBUSY`); copy dulu lalu upload
  copy-nya.
- `Member.dbf` punya `FPHONE1`/`FPHONE2`/`FPHONE3`. `FPHONE1` dipakai sebagai
  `members.phone` (cadangan `FPHONE2`/`FPHONE3` bila `FPHONE1` kosong/`'0'`).
  Karena `members.phone` UNIQUE sedangkan nomor di POS sering dipakai bersama
  (satu keluarga), baris yang nomornya sudah dipakai member lain **tidak**
  dilewatkan: member tetap di-insert memakai kode member sebagai `phone`
  (`phoneFallback`), dan untuk member lama `phone`-nya tidak ditimpa. Bedanya,
  `phone` hasil import DBF **bisa** menimpa `phone` lama yang masih berisi kode
  member (backfill) — `email` tetap tidak pernah di-update.
- Kode member bertipe Numeric di DBF kehilangan leading zero; gunakan kolom
  Character untuk kode member.
- Import tidak menghapus member yang tidak ada di DBF (hanya insert/update).

---

## 9. Test

```bash
cd server
node scripts/test-member-dbf-import-http.js
```

Menguji (47 assertion): 401 tanpa token, 422 non-`.dbf`, dry run tidak menulis,
insert baru, mapping `FDELIADDR1`/`FSEX`/`FJOINDATE`/`FJOINTDATE`/`FMCLASS`,
konversi `FDOB`/`FJOINTDATE` bertipe Character `YYYYMMDD` → `YYYY-MM-DD`,
respons `GET /api/admin/members/:id` (`address`/`sex`/`birthdate`/`jointDate`),
normalisasi placeholder `0`, baris deleted/invalid/duplikat/conflict, re-import
idempotent, dan backfill profil member lama yang kosong.
