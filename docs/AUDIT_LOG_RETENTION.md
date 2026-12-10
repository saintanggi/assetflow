# Kebijakan Retensi & Arsip Audit Log (T-11)

> Temuan audit 10 Des 2026 (T-11): `audit_logs` tumbuh ~260 baris/hari
> (4.951 baris di backup 7 Des → 5.737 di backup 10 Des; ~40% seluruh baris
> database) tanpa kebijakan retensi/arsip. Migrasi pelaksana:
> `supabase/migrations/20261210000007_audit_log_archive.sql`.

## Aturan retensi

| Tempat | Isi | Retensi |
|---|---|---|
| `audit_logs` (tabel aktif) | Audit 1 tahun terakhir | Baris dengan `created_at` lebih tua dari 1 tahun dipindah ke arsip |
| `audit_logs_archive` (tabel arsip) | Semua audit yang sudah dipindah | **Selamanya** — tidak pernah dihapus |

- **Arsip bersifat append-only sama seperti tabel aktif**: `REVOKE UPDATE,
  DELETE, TRUNCATE` untuk `anon`/`authenticated` + trigger
  `trg_audit_logs_archive_immutable` yang menolak `UPDATE`/`DELETE`.
  Tidak ada kebijakan RLS tulis pada tabel arsip — baris arsip hanya
  ditulis oleh RPC `archive_audit_logs()`.
- **Tidak ada baris audit yang hilang tanpa jejak**: RPC memasukkan baris ke
  arsip **dulu**, baru menghapus dari tabel aktif, dalam satu transaksi.
  Bila jumlah yang terhapus ≠ jumlah yang diarsipkan, transaksi dibatalkan.
- **Satu-satunya jalan keluar dari kekekalan tabel aktif** adalah RPC ini:
  trigger `trg_audit_logs_immutable` (Fase 3) diizinkan melewatkan `DELETE`
  hanya bila flag transaksi lokal `app.audit_archive_active = 'on'` —
  flag yang hanya dinyalakan oleh RPC arsip (`SET LOCAL`, berlaku di
  transaksi itu saja). `UPDATE` pada `audit_logs` tetap selalu ditolak.
  Flag ini tidak membuka celah bagi pengguna aplikasi: hapus langsung
  tetap mustahil karena `REVOKE DELETE` + tidak ada kebijakan RLS `DELETE`.
- Setiap pengarsipan nyata (memindahkan ≥ 1 baris) meninggalkan **satu
  baris jejak** di `audit_logs` (`action = 'ARCHIVE'`, `entity_type =
  'audit_logs'`, `new_data` berisi `archived_rows`, `cutoff`, dan
  `archived_at`) supaya pengarsipan itu sendiri tercatat.
- Trigger `log_audit()` **tidak diubah** — pencatatan audit berjalan sama
  seperti sebelumnya. Tabel arsip tidak punya trigger `log_audit()`: baris
  arsip hanya ditulis oleh RPC arsip, bukan oleh aktivitas aplikasi.

## Cara menjalankan pengarsipan

Hanya **super admin** yang boleh — RPC memeriksa `is_super_admin()` dan
menolak selain super admin. Panggil lewat SQL Editor Supabase (login
sebagai super admin) atau lewat PostgREST sebagai super admin:

```sql
-- Kebijakan default: arsipkan audit yang berumur > 1 tahun.
SELECT public.archive_audit_logs();
-- Sama dengan: SELECT public.archive_audit_logs(CURRENT_DATE - INTERVAL '1 year');

-- Atau dengan cutoff eksplisit (tanggal; baris dengan created_at sebelum
-- 00:00 UTC tanggal itu yang dipindah).
SELECT public.archive_audit_logs('2026-10-09');
```

Fungsi mengembalikan `bigint`: jumlah baris yang dipindahkan. Menjalankan
dengan cutoff yang sama dua kali bersifat idempoten — run kedua
mengembalikan `0`.

**Cutoff di masa depan ditolak** (tidak ada alasan sah mengarsipkan baris
yang belum berumur 1 tahun).

**Jangan menjalankan pengarsipan nyata tanpa persetujuan Anggi.**
Pengarsipan memindahkan baris dari tabel aktif — walau arsip menyimpan
salinannya, ini tetap perubahan data produksi.

### Uji aman (tidak memindahkan apa pun)

```sql
SELECT public.archive_audit_logs('2000-01-01');
-- Harus mengembalikan 0, dan jumlah baris audit_logs tidak berubah.
SELECT count(*) FROM public.audit_logs;
```

Uji ini dijalankan saat migrasi diterapkan (10 Des 2026): mengembalikan
`0`, jumlah baris `audit_logs` tetap. Pengarsipan nyata belum dijalankan
dan menunggu persetujuan.

## Cara membaca arsip

Arsip hanya bisa dibaca super admin (kebijakan RLS `SELECT`):

```sql
-- Semua audit (aktif + arsip) untuk satu entitas, terurut terbaru dulu:
SELECT * FROM public.audit_logs WHERE entity_type = 'requests' AND entity_id = '...'
UNION ALL
SELECT id, actor_id, action, entity_type, entity_id, old_data, new_data, created_at
  FROM public.audit_logs_archive WHERE entity_type = 'requests' AND entity_id = '...'
ORDER BY created_at DESC;

-- Statistik arsip:
SELECT count(*) AS baris_arsip,
       min(created_at) AS audit_tertua,
       max(created_at) AS audit_terbaru,
       max(archived_at) AS terakhir_diarsipkan
  FROM public.audit_logs_archive;

-- Riwayat run pengarsipan (jejak di log aktif):
SELECT created_at, new_data FROM public.audit_logs
 WHERE action = 'ARCHIVE' ORDER BY created_at DESC;
```

Kolom arsip sama seperti `audit_logs` (`id, actor_id, action,
entity_type, entity_id, old_data, new_data, created_at`) ditambah
`archived_at` (kapan baris dipindah ke arsip). Halaman Audit Log di
aplikasi saat ini hanya membaca tabel aktif — membaca arsip dilakukan
lewat SQL seperti di atas.

## Status saat ini — jujur: kebijakan ini antisipatif

Proyek baru berjalan sejak **Oktober 2026**, jadi saat kebijakan ini dibuat
hampir tidak ada baris yang berumur > 1 tahun:

| Angka (diukur 10 Des 2026, produksi) | Nilai |
|---|---|
| Baris `audit_logs` | **5.866** |
| Audit tertua | **9 Okt 2026 10:52 UTC** |
| Audit terbaru | 10 Des 2026 09:20 UTC |
| Baris berumur > 1 tahun | **0** |
| Ukuran `audit_logs` | ~6,7 MB (total database ~30 MB; batas free tier 500 MB) |
| Laju tumbuh | ~260 baris/hari (audit: +786 baris 7–10 Des 2026) |

**Proyeksi arsip pertama:** baris tertua (9 Okt 2026) baru berumur 1 tahun
pada **9 Okt 2027**. Pengarsipan pertama yang memindahkan baris baru
berarti pada **~10 Okt 2027**, dan hanya memindahkan audit tanggal
9 Okt 2026 — **79 baris** (jumlah baris pada tanggal itu). Pada laju
sekarang, total `audit_logs` saat itu diperkirakan ~85.000 baris
(5.866 + ~303 hari × ~260/hari); ukuran diperkirakan ~95 MB — masih jauh
dari batas 500 MB free tier, tetapi tanpa kebijakan ini tabel akan terus
tumbuh dan memperlambat backup (temuan T-10/T-11). Setelah Okt 2027,
pengarsipan tahunan (atau lebih sering) memindahkan kira-kira satu hari
audit per hari berjalan — sekitar 260 baris per run harian bila dijalankan
tiap hari, atau ~7.800 baris bila dijalankan bulanan.

**Pemantauan:** cek berkala (mis. tiap bulan, bersamaan dengan backup)
jumlah baris dan ukuran tabel:

```sql
SELECT count(*) AS baris,
       pg_size_pretty(pg_total_relation_size('public.audit_logs')) AS ukuran_aktif,
       pg_size_pretty(pg_total_relation_size('public.audit_logs_archive')) AS ukuran_arsip,
       min(created_at) AS audit_tertua
  FROM public.audit_logs;
```

## Yang tertunda

- Pengarsipan nyata pertama (Okt 2027) — menunggu persetujuan Anggi
  saat waktunya tiba; sampai saat itu tidak ada baris yang dipindah.
- Bila suatu saat halaman Audit Log perlu menampilkan arsip, tambahkan
  pilihan sumber (aktif/arsip) di halaman itu — di luar cakupan T-11.
