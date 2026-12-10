# Migrasi database — penomoran, urutan penerapan & pengaman (S-18)

> Status: diverifikasi terhadap **produksi** (project Supabase
> `vzkvmbydnwcjdthdqcdi`) pada **10 Des 2026** — hanya `SELECT` (baca
> `supabase_migrations.schema_migrations` + `pg_proc` + `information_schema`).
> Tidak ada file migrasi yang di-rename, tidak ada migrasi baru, tidak ada
> perubahan data. Temuan audit S-18 (duplikat nomor versi + satu nomor hilang)
> diselesaikan dengan **verifikasi + dokumentasi**, sesuai rekomendasi audit.

## Ringkasan temuan

| # | Temuan audit | Hasil verifikasi 10 Des 2026 |
|---|--------------|------------------------------|
| 1 | Versi `20261016000034` dipakai 2 file | Benar. Keduanya **sudah diterapkan** di produksi (fungsi `sync_ship_request_items` dan `quick_ship_request` ada). Urutan aktual: `fix_sync_ship_asset_condition` dulu (16 Okt 2026), `quick_ship_request` kemudian (2 Nov 2026) — sama dengan urutan alfabet. |
| 2 | Versi `20261126000004` dipakai 2 file | Benar. Keduanya **sudah diterapkan**, tercatat di `supabase_migrations` dengan versi berbeda (lihat di bawah). Urutan aktual **berlawanan** dengan urutan alfabet — ini bukti nyata kerapuhan yang diperingatkan audit. |
| 3 | Nomor `20261014000023` tidak ada file-nya | **Tidak pernah ada migrasi yang hilang.** Nomor 00023 hanya muncul di komentar header file `20261014000024_fix_reverse_txn.sql` ("`-- 20261014000023 — Perbaiki reverse_inventory_transaction.`"). Tidak ada file `*20261014000023*` di riwayat git mana pun; fungsi `reverse_inventory_transaction` ada di produksi. Jadi isinya diterapkan, namanya saja loncat satu angka. |
| 4 | Renumber fase Tinggi (`00004`–`00007`) | Terverifikasi bersih: `20261210000004`–`20261210000007` masing-masing dipakai tepat 1 file (lihat § Renumber). Satu sisa: komentar header `20261210000006_ship_upload_groups.sql` masih menyebut nomor lama `00004` (komentar saja, bukan SQL). |

## Cara migrasi diterapkan — kenapa `supabase_migrations` hanya berisi 10 baris

Tabel `supabase_migrations.schema_migrations` di produksi **hanya berisi
10 baris** (25 Nov–4 Des 2026). 61 dari 71 file di `supabase/migrations/`
tidak tercatat di sana: migrasi-migrasi lama diterapkan lewat SQL Editor /
tempel manual (COPAS), bukan lewat Supabase CLI, sehingga tidak ada jejak
versi di tabel itu. Yang tercatat hanyalah migrasi yang diterapkan lewat CLI
atau dengan pencatatan versi eksplisit sejak 25 Nov 2026.

Konsekuensinya: **tabel itu bukan daftar lengkap migrasi yang diterapkan.**
Untuk migrasi lama, bukti penerapan adalah keberadaan objeknya di database
(fungsi/tabel/kolom), bukan baris di tabel itu.

Dua baris di `supabase_migrations` **tidak punya file di repo** (diterapkan
langsung di produksi, file-nya tidak pernah disimpan ke repo):

| Versi tercatat | Nama | Keterangan |
|---|---|---|
| `20261125111457` | `make_surat_jalan_bucket_private` | Bucket `surat-jalan` dijadikan privat. |
| `20261201081701` | `fix_get_empty_stock_ambiguous_columns` | Perbaiki kolom ambigu di `get_empty_stock`. |

Ini di luar lingkup S-18 (tidak diperbaiki di sini) — tapi file-file itu
sebaiknya ditambahkan ke `supabase/migrations/` agar repo lengkap; serahkan
ke koordinator.

## Pasangan duplikat 1 — `20261016000034` (Okt 2026)

| File | Isi | Bukti diterapkan |
|---|---|---|
| `20261016000034_fix_sync_ship_asset_condition.sql` | `sync_ship_request_items` — kirim sinkron per status aset | Fungsi ada di produksi |
| `20261016000034_quick_ship_request.sql` | `quick_ship_request` — kirim cepat 1 pintu (super admin) | Fungsi ada di produksi |

**Urutan aktual di produksi** (tidak tercatat di `supabase_migrations`,
disimpulkan dari riwayat git + tidak ada dependensi antar keduanya):

1. `fix_sync_ship_asset_condition` — commit `5126d98`, 16 Okt 2026.
2. `quick_ship_request` — commit `7cb1b3a`, 2 Nov 2026.

`quick_ship_request` mendelegasikan ke `ship_request_items` (migrasi
`20261016000032`), **bukan** ke `sync_ship_request_items` — jadi tidak ada
dependensi fungsional antar kedua file ini; urutan penerapan tidak memengaruhi
hasil. Urutan alfabet nama file (`fix_…` < `quick_…`) kebetulan sama dengan
urutan aktual.

## Pasangan duplikat 2 — `20261126000004` (Nov–Des 2026)

Kedua file **tercatat** di `supabase_migrations` — dengan versi yang berbeda,
karena diterapkan pada tanggal berbeda:

| Urutan diterapkan | Versi tercatat | Nama tercatat | File repo |
|---|---|---|---|
| **1 (dulu)** | `20261126035134` (26 Nov 2026) | `inventory_items_min_stock_default` | `20261126000004_inventory_items_min_stock_default.sql` |
| **2 (kemudian)** | `20261201073536` (1 Des 2026) | `empty_stock_report_rpc` | `20261126000004_empty_stock_report_rpc.sql` |

Isi `statements` di `supabase_migrations` cocok dengan isi file repo
(`inventory_items_before_insert()` + trigger `min_stock` default 0, dan
`get_empty_stock(p_days)`). Kedua fungsi ada di produksi.

**Perhatian:** urutan alfabet nama file adalah `empty_stock_report_rpc`
dulu, baru `inventory_items_min_stock_default` — **kebalikan** dari urutan
penerapan sebenarnya. Inilah yang diperingatkan audit: siapa pun yang
menjalankan ulang folder ini lewat `supabase db push` dari nol akan
mendapatkan urutan yang berbeda dari produksi. Untungnya kedua migrasi ini
tidak saling bergantung (yang satu trigger `min_stock`, yang satu RPC
laporan), jadi urutan mana pun menghasilkan skema akhir yang sama.
**Jangan me-rename kedua file ini** — rename akan mengacaukan pencocokan
versi di `supabase_migrations` pada penerapan ulang.

## Nomor `20261014000023` yang "hilang"

Urutan file 14 Okt 2026 di repo:

```
20261014000020_user_accounts_anon_read.sql
20261014000021_has_permission_operasional.sql
20261014000022_split_request_items.sql
20261014000024_fix_reverse_txn.sql      <- loncat 00023
20261014000025_fix_ship_aggregate.sql
20261014000026_pending_stock_status.sql
20261014000027_requests_delete_policy.sql
```

Pemeriksaan riwayat git (`git log --all`, termasuk file yang pernah dihapus):
**tidak pernah ada** file bernama `*20261014000023*` di commit mana pun.
Satu-satunya kemunculan string `20261014000023` di seluruh riwayat adalah
baris pertama `20261014000024_fix_reverse_txn.sql` (masuk lewat merge
`6adc59f`, 15 Okt 2026):

```
-- 20261014000023 — Perbaiki reverse_inventory_transaction.
```

File-file tetangganya (`00022`, `00025`, `00026`) punya header yang sama
dengan nama file-nya — hanya file ini yang selisih satu angka. Fungsinya
(`reverse_inventory_transaction`) ada di produksi, jadi **isi migrasi 00023
sudah diterapkan; yang hilang hanya angka di nama file**, kemungkinan
kesalahan salin saat file dibuat (nomor urut ditulis 00023 di komentar, lalu
file disimpan sebagai 00024).

Kesimpulan: **tidak ada migrasi yang terhapus atau terlewat.** Nomor 00023
tidak perlu "dikembalikan" — menambah file `20261014000023_*.sql` sekarang
justru berbahaya (akan dijalankan sebelum `00024` pada penerapan ulang dan
mengacaukan urutan). File `00024` dibiarkan apa adanya, termasuk komentar
header-nya, dan pengaman di bawah mengecualikan kasus ini secara eksplisit.

(Catatan: loncat nomor antar tanggal — mis. `20261009000005` →
`20261012000006` — itu normal: counter direset tiap hari. Hanya loncat
`00022 → 00024` dalam hari yang sama yang perlu penjelasan, dan itu sudah
dijelaskan di atas.)

## Renumber fase Tinggi — terverifikasi bersih (10 Des 2026)

Fase Tinggi sempat menabrak nomor lalu merapikannya kembali; hasil akhirnya
unik semua:

| File | Temuan | Riwayat renumber |
|---|---|---|
| `20261210000004_normalized_name_unique.sql` | T-3 | — |
| `20261210000005_chat_rate_limit.sql` | T-6 | — |
| `20261210000006_ship_upload_groups.sql` | T-1/T-2 | `00004` → `00006` (commit `e9b8d42`, karena `00004` sudah dipakai T-3) |
| `20261210000007_audit_log_archive.sql` | T-11 | `00005` → `00007` (commit `9850ea4`, karena `00005` sudah dipakai T-6) |

Pindai penuh 71 file di `supabase/migrations/` (10 Des 2026): **hanya dua
duplikat yang tersisa** — `20261016000034` dan `20261126000004` di atas.
Tidak ada duplikat baru.

Satu sisa renumber: baris pertama `20261210000006_ship_upload_groups.sql`
masih berkomentar `-- 20261210000004 — T-1: …` (nomor lama sebelum renumber).
Itu komentar saja — isi SQL tidak menyebut nomor versi — jadi file dibiarkan
apa adanya dan dikecualikan di pengaman.

## Aturan penomoran migrasi baru

1. **Satu nomor, satu file.** Nomor = `YYYYMMDDHHMMSS` + counter 6 digit
   dalam hari itu (`000001`, `000002`, …). Sebelum membuat file, cek nomor
   belum dipakai: `ls supabase/migrations/ | grep <nomor>` atau jalankan
   pengaman di bawah.
2. **Jangan pernah rename file migrasi yang sudah diterapkan di produksi.**
   Rename mengubah urutan eksekusi dan memutus pencocokan versi di
   `supabase_migrations`.
3. **Jangan pakai ulang nomor** yang sudah ada — termasuk nomor dari file
   yang sudah dihapus. Ambil nomor baru yang lebih besar.
4. **Header komentar harus sama dengan nama file.** Baris pertama file
   sebaiknya `-- <nomor versi yang sama> — <deskripsi singkat>.`
5. **Simpan file setiap migrasi yang diterapkan langsung di produksi.**
   Dua migrasi live-only di atas adalah contoh yang tidak boleh terulang:
   diterapkan tapi tidak ada file-nya di repo.
6. **Migrasi baru yang bentrok nomor akan ditolak CI** (lihat di bawah) —
   perbaiki nomornya sebelum merge.

## Pengaman otomatis

Skrip `scripts/check-migration-versions.mjs` (Node, tanpa dependensi):

- **Gagal** bila ada nomor versi duplikat, nama file tidak cocok pola
  `YYYYMMDDHHMMSS_nama.sql`, atau header versi beda dengan nama file.
- **Peringatan** (tidak menggagalkan) untuk file tanpa header versi dan
  loncat nomor urut dalam hari yang sama.
- Dua ketidakcocokan header lama dikecualikan secara eksplisit di skrip
  (dengan alasan): `20261014000024_fix_reverse_txn.sql` (header 00023) dan
  `20261210000006_ship_upload_groups.sql` (header 00004). Jangan tambah
  pengecualian baru tanpa mencatat alasannya di sini.

Menjalankan:

```bash
npm run check:migrations        # atau: node scripts/check-migration-versions.mjs
node --test scripts/check-migration-versions.test.mjs   # test skripnya
```

CI (`.github/workflows/ci.yml`, job `verify`) menjalankan skrip ini di setiap
push/PR ke `main`, sebelum typecheck — jadi nomor duplikat baru tidak bisa
lolos merge.
