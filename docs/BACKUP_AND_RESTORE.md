# Panduan Auto-Backup Mingguan & Restore AssetFlow

Sistem ini menyediakan template workflow GitHub Actions **`docs/weekly-backup.yml`** (untuk dipasang di **`.github/workflows/weekly-backup.yml`**) guna menjalankan backup penuh **seminggu sekali** secara otomatis setiap **Minggu pukul 02:00 WIB** (`0 19 * * 6` UTC), serta bisa dipicu manual kapan saja lewat tombol **Run workflow**.

---

## 1. Apa yang Di-backup?

Setiap eksekusi menghasilkan satu arsip terenkripsi **`assetflow-backup-YYYY-MM-DD_HHMMZ.tar.gz.enc`** berisi:

1. **Database PostgreSQL (`db/`)**
   - `db-all-app.dump` — dump lengkap schema `public`, `auth`, `storage` (metadata), dan `supabase_migrations`.
   - `db-public.dump` — dump khusus schema `public` (tabel aplikasi, fungsi RPC, trigger, RLS, counter).
   - `db-auth-storage-data.dump` — data `auth` & metadata `storage` (`--data-only`, aman untuk restore ke project Supabase baru).
   - `db-counts.txt` & `db-public.toc.txt` — jumlah baris tabel utama & daftar objek sebagai bukti integritas.
2. **Supabase Storage (`storage/`)**
   - Seluruh file di semua bucket (`surat-jalan`, `asset-photos`, `item-photos`) diunduh oleh `scripts/backup-storage.mjs`, disertai `storage-manifest.json`.
3. **Enkripsi & Penyimpanan**
   - Diarsipkan (`tar.gz`), lalu dienkripsi **AES-256-CBC (PBKDF2 600.000 iterasi)** memakai `BACKUP_ENCRYPTION_KEY` sebelum disimpan di **GitHub Actions Artifacts** selama **90 hari** (~12–13 snapshot mingguan terakhir).
   - **Penting:** Repository ini bersifat *public*, sehingga workflow **wajib** memakai `BACKUP_ENCRYPTION_KEY` agar data gudang, harga, dan akun pengguna tidak pernah tersimpan dalam bentuk terbuka.

---

## 2. Pengaturan Awal (Sekali Saja di GitHub)

### Langkah A — Pasang File Workflow di GitHub
*(Diperlukan langsung oleh pemilik repo di browser karena GitHub memblokir GitHub App untuk push ke folder `.github/workflows/`.)*
1. Buka `docs/weekly-backup.yml` di repo ini dan salin seluruh isinya.
2. Buka tautan berikut untuk membuat file baru langsung di `main`:
   `https://github.com/saintanggi/assetflow/new/main?filename=.github/workflows/weekly-backup.yml`
3. Tempel isi `docs/weekly-backup.yml`, lalu klik **Commit changes… → Commit directly to the `main` branch**.

### Langkah B — Isi 4 Secrets di GitHub
Buka **Settings → Secrets and variables → Actions → New repository secret** (atau langsung `https://github.com/saintanggi/assetflow/settings/secrets/actions/new`), lalu tambahkan **4 secret** berikut:

| Nama Secret | Cara Mendapatkan | Catatan Penting |
|---|---|---|
| `SUPABASE_DB_URL` | Supabase Dashboard → **Connect** (tombol atas) → **Method: Session pooler** (`port 5432`) | **Wajib pakai Session Pooler** (`aws-0-ap-southeast-1.pooler.supabase.com:5432`), **bukan** direct host `db.*.supabase.co` karena runner GitHub Actions tidak punya jalur IPv6. Jangan pakai Transaction pooler port `6543`. |
| `SUPABASE_URL` | Supabase Dashboard → **Project Settings → Data API → Project URL** | Contoh: `https://vzkvmbydnwcjdthdqcdi.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase Dashboard → **Project Settings → API Keys → `service_role`** | Diperlukan untuk mengunduh bucket privat (`surat-jalan`) dan membaca seluruh bucket Storage. |
| `BACKUP_ENCRYPTION_KEY` | Buat passphrase acak yang panjang (mis. 32+ karakter) dan simpan juga di password manager tim | **Jangan sampai hilang** — tanpa kunci ini arsip `.tar.gz.enc` tidak bisa dibuka. |

### Uji Jalankan Manual
1. Buka tab **Actions** di GitHub → pilih workflow **Weekly Backup**.
2. Klik **Run workflow** → pilih branch `main` → **Run workflow**.
3. Setelah status hijau (~1–2 menit), klik run tersebut → lihat tabel ringkasan di **Summary** dan unduh file di bagian **Artifacts**.

---

## 3. Cara Dekripsi & Restore Saat Dibutuhkan

### A. Unduh & Dekripsi Arsip
1. Unduh artifact `assetflow-backup-...` dari GitHub Actions dan ekstrak `.zip`-nya sehingga muncul file `.tar.gz.enc` (dan `.sha256`).
2. Jalankan:
   ```bash
   ./scripts/decrypt-backup.sh assetflow-backup-2026-11-29_1900Z.tar.gz.enc ./hasil-restore
   ```
   *(atau manual dengan OpenSSL)*:
   ```bash
   openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 \
     -in assetflow-backup-2026-11-29_1900Z.tar.gz.enc \
     -pass pass:"PASS_ANDA" | tar -C ./hasil-restore -xzf -
   ```

### B. Restore Database ke Project Supabase Baru
Gunakan **Session Pooler URL** (`port 5432`) milik project Supabase tujuan dan `pg_restore` versi 17:

```bash
TARGET_DB_URL="postgresql://postgres.<ref>:<password>@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require"

# 1) Restore seluruh tabel, fungsi RPC, trigger, dan RLS schema public
pg_restore --clean --if-exists --no-owner --no-privileges \
  -d "$TARGET_DB_URL" \
  ./hasil-restore/assetflow-backup-*/db/db-public.dump

# 2) Restore data user Auth & metadata Storage (ke schema auth/storage bawaan Supabase)
pg_restore --data-only --disable-triggers --no-owner --no-privileges \
  -d "$TARGET_DB_URL" \
  ./hasil-restore/assetflow-backup-*/db/db-auth-storage-data.dump
```

### C. Restore File Foto Storage
Isi seluruh bucket ada di `./hasil-restore/assetflow-backup-*/storage/<nama-bucket>/` (beserta `storage-manifest.json`). Unggah kembali ke bucket terkait via Supabase Dashboard → **Storage** atau Supabase CLI/API sesuai path folder aslinya.

---

## 4. Backup Lokal Mingguan (`backup-db.py`) — cron Senin 03:47 WIB

Backup lokal adalah jaring pengaman utama (project berjalan di free tier
tanpa backup otomatis Supabase). Skrip `backup-db.py` di root repo dibaca
kredensialnya dari `.secrets/db-backup.env`, tanpa argumen, dan setiap jalan
menghasilkan **sepasang** artefak di `backups/` dengan stamp yang sama:

| Artefak | Isi | Cara restore |
|---|---|---|
| `assetflow-<stamp>.dump` | Dump format custom dari `pg_dump` asli: skema lengkap `public` + `auth` + `storage` + `supabase_migrations` (PK/FK/UNIQUE/indeks/trigger/RLS/fungsi) + data. Artefak utama. | `pg_restore` (lihat §4.1) |
| `assetflow-<stamp>.sql.gz` | Dump SQL manual via psycopg2 (fallback yang selalu dihasilkan): skema `public` lengkap (sequence, PK/FK/UNIQUE/CHECK, indeks, fungsi, trigger, RLS) + data + isi `supabase_migrations.schema_migrations`. | `psql` (lihat §4.2) |

Retensi: **KEEP = 4 pasangan terakhir**; pasangan yang lebih lama dihapus
bersama (`.sql.gz` + `.dump` dengan stamp yang sama).

**Syarat `pg_dump`:** binary `pg_dump` harus tersedia dengan versi **>=
versi server** (server Supabase saat ini PostgreSQL 17; `pg_dump` 16
menolak server 17). Di VM ini dipasang dari repo PGDG:

```bash
# (sekali saja per VM — instalasi apt TIDAK selamat dari ganti VM)
curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  | gpg --batch --yes --dearmor -o /usr/share/keyrings/pgdg.gpg
chmod 644 /usr/share/keyrings/pgdg.gpg
echo 'deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt noble-pgdg main' \
  > /etc/apt/sources.list.d/pgdg.list
apt-get update -o Dir::Etc::sourcelist="sources.list.d/pgdg.list" \
  -o Dir::Etc::sourceparts="-" -o APT::Get::List-Cleanup="0"
apt-get install -y postgresql-client-17   # pg_dump/pg_restore/psql 17
```

Bila `pg_dump` tidak ditemukan atau versinya lebih tua dari server, skrip
**tetap jalan** dan hanya menghasilkan `.sql.gz` (dengan peringatan
WARNING di log) — artefak `.sql.gz` sendiri sudah berisi DDL lengkap dan
terbukti bisa di-restore (lihat §4.3). Pasang ulang `postgresql-client-17`
setelah ganti VM agar artefak `.dump` kembali dibuat.

### 4.1 Restore `.dump` (utama)

```bash
# Ke project Supabase baru: aktifkan dulu ekstensi pg_trgm, pgcrypto,
# uuid-ossp di Dashboard → Database → Extensions (pg_dump --schema tidak
# menyertakan CREATE EXTENSION; dua indeks gin_trgm butuh pg_trgm).
# TARGET_DB_URL = Session Pooler URL (port 5432) project tujuan.
pg_restore --no-owner --no-privileges -d "$TARGET_DB_URL" \
  backups/assetflow-<stamp>.dump
```

Peringatan `ERROR: schema "public" already exists` saat restore **jinak**
dan bisa diabaikan — skema `public` sudah ada di database tujuan; objek
lainnya tetap ter-restore. (Jangan pakai `--clean` bila ekstensi sudah
terpasang di skema `public`: `DROP SCHEMA public` akan gagal karena
ekstensi bergantung pada skema itu.)

### 4.2 Restore `.sql.gz` (fallback)

```bash
gunzip -c backups/assetflow-<stamp>.sql.gz \
  | psql "$TARGET_DB_URL" -v ON_ERROR_STOP=1
```

Catatan: dua FK di skema `public` merujuk `auth.users`
(`profiles.id`, `qr_label_batches.created_by`) dan fungsi
`resolve_login_email` membaca `auth.users.email` — di project Supabase
pengguna auth sudah ada sehingga restore jalan; jangan restore `.sql.gz`
ini ke database Postgres kosong yang belum punya skema `auth` beserta
penggunanya (pakai `.dump` untuk kasus itu).

### 4.3 Uji restore (wajib berkala)

Skrip `verify-backup.py` (di root repo) memulihkan **kedua** artefak ke
database scratch PostgreSQL 17 lokal (bukan database live), lalu
membandingkan jumlah baris per tabel dan jumlah objek skema dengan live
(read-only). Butuh server PostgreSQL 17 lokal + user OS `postgres`.

```bash
PYTHONPATH=/home/hatch/.local/lib/python3.12/site-packages python3 verify-backup.py
# tanpa argumen: memakai pasangan backup terbaru di backups/
# --sql-gz PATH / --dump PATH : periksa artefak tertentu
# --skip-sql / --skip-dump    : lewati satu artefak
```

Keluar 0 + `HASIL: PASS` bila kedua artefak terbukti bisa dipulihkan.

**Terakhir terverifikasi: 10 Des 2026** — pasangan `assetflow-20261210-1805`
(`.sql.gz` 1,2 MB + `.dump` 1,7 MB): kedua artefak PASS; **17.112 baris,
42 tabel public, objek skema identik semua** (PK 35, FK 59, UNIQUE 28,
CHECK 32, indeks 56, trigger 56, policy RLS 74, fungsi 68, migrasi 10,
baris jsonb audit 5.866); `pg_restore --list` 863 entri; parse
`json.loads` atas 8.130 literal jsonb di `.sql.gz` = 0 error.

**Batasan yang masih berlaku:** file foto di Supabase Storage (bucket
`surat-jalan`, `asset-photos`, `item-photos`) **tidak** ikut backup lokal —
hanya ada di lapisan GitHub Actions (§1–3) yang saat ini ditahan atas
keputusan pemilik. Jangan menganggap foto ikut ter-backup dari cron lokal.

