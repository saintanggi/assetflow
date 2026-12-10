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

**Tambahan T-8/T-9 (Des 2026):**
- **Cek integritas pasca-backup** — setiap jalan, `.sql.gz` dibuka dan
  INSERT per tabel dihitung lalu dibandingkan dengan laporan backup
  sebelumnya (`backups/last-backup-report.json`). Bila file tidak bisa
  dibuka / 0 tabel / 0 baris → backup dianggap GAGAL, alarm email ke
  Anggi, keluar 1 (artefak tetap disimpan, salinan kedua tidak dibuat,
  retensi tidak diprune). Penurunan baris >5% atau tabel yang mendadak
  0 baris hanya jadi peringatan di laporan (bisa sah, mis. purge).
- **Alarm kegagalan** — bila backup gagal di titik mana pun (kredensial
  tidak lengkap/tidak terbaca, database tidak terjangkau, dump error,
  integritas gagal, error tak terduga), email alarm dikirim ke Anggi
  via SMTP Gmail yang sama dengan email stok harian
  (`scripts/backup_alert.py`, kredensial
  `~/workspace/assetflow/.secrets/gmail-smtp.env`). Kegagalan pg_dump
  saja TIDAK mengirim alarm: `.sql.gz` fallback sudah terbukti bisa
  di-restore; statusnya tercatat di laporan + log.
- **Salinan kedua** — setiap pasangan yang lolos integritas disalin ke
  `~/workspace/assetflow-backups-second/` (di luar repo, retensi 4
  pasangan juga) beserta cermin folder `backups/storage/` (hanya file
  baru/berubah; tidak pernah menghapus). **Jujur: salinan kedua masih
  di VM yang sama — TIDAK melindungi dari kehilangan home dir.**
  Langkah unduh ke laptop tetap perlu, lihat §4.3.
- **Retensi bulanan** — 1 pasangan per bulan disimpan 12 bulan di
  `backups/monthly/` (dan di salinan kedua). Berlaku mulai Des 2026;
  bulan-bulan sebelumnya tidak punya snapshot bulanan (hanya file
  mingguan yang sudah ter-prune ke 4 terakhir).

**Syarat `pg_dump`:** binary `pg_dump` harus tersedia dengan versi **>=
versi server** (server Supabase saat ini PostgreSQL 17; `pg_dump` 16
menolak server 17). Diutamakan instalasi persisten di
`/home/hatch/.local/pg17` (tahan ganti VM) — lihat §4.4.

### 4.4 pg_dump persisten (tahan ganti VM) + instalasi ulang

Instalasi `postgresql-client-17` via apt HANYA hidup di VM ini dan
hilang saat VM diganti. Agar artefak `.dump` tetap dibuat setelah ganti
VM, client dipasang juga ke lokasi persisten `/home/hatch/.local/pg17`
(12 MB, dari `.deb` PGDG yang sama):

```bash
# Sekali saja per VM — JANGAN diulang bila folder sudah ada
mkdir -p /tmp/pg17deb && cd /tmp/pg17deb
apt-get download postgresql-client-17 libpq5
mkdir -p /home/hatch/.local/pg17
for d in *.deb; do dpkg-deb -x "$d" /home/hatch/.local/pg17; done
# Uji: /home/hatch/.local/pg17/usr/lib/postgresql/17/bin/pg_dump --version
```

`backup-db.py` mencari pg_dump dengan urutan: env `BACKUP_PG_DUMP` →
instalasi persisten `~/.local/pg17` → PATH → `/usr/lib/postgresql/*/bin`.
Bila memakai binary persisten, `LD_LIBRARY_PATH` diarahkan ke libpq
paket itu (satu-satunya dependensi non-sistem; sisanya — libc, libssl,
libzstd, dst. — pustaka dasar Ubuntu 24.04 yang ada di image VM mana
pun). Bila pg_dump tidak ditemukan sama sekali, skrip **tetap jalan**
dan hanya menghasilkan `.sql.gz` (dengan peringatan WARNING di log) —
artefak `.sql.gz` sendiri sudah berisi DDL lengkap dan terbukti bisa
di-restore (lihat §4.3).

**Pasang ulang satu baris setelah ganti VM** (server scratch untuk uji
restore ikut terpasang lagi):

```bash
apt-get install -y postgresql-17 postgresql-client-17 && pg_ctlcluster 17 main start
```

Catatan: server lokal (`postgresql-17`, cluster `17/main`) TIDAK ikut
instalasi persisten — ia hanya dibutuhkan `verify-backup.py` untuk
database scratch. Setelah ganti VM tanpa instalasi ini, uji restore
gagal dengan pesan `connection to server ... failed` (bukan karena
backup rusak). Jangan panik: instal dulu, lalu jalankan ulang
`verify-backup.py`.

### 4.5 Backup Storage lokal (foto Surat Jalan dll.)

Skrip `scripts/backup-storage-local.py` mengunduh isi bucket
`surat-jalan`, `asset-photos`, `item-photos` ke `backups/storage/`
(manifest `storage-manifest.json`), idempotent (hanya file baru/berubah
— banding nama + ukuran + `updated_at`; file lokal tidak pernah
dihapus). Daftar file dibaca dari `storage.objects` lewat kredensial DB
yang sama dengan `backup-db.py`, jadi tidak butuh kunci baru untuk
daftar isi bucket.

```bash
python3 scripts/backup-storage-local.py --list-only   # lihat isi + ukuran
python3 scripts/backup-storage-local.py --dry-run     # hitung tanpa unduh
python3 scripts/backup-storage-local.py               # unduh ke backups/storage
```

**Batasan yang masih berlaku — baca dengan jujur:** bucket
`surat-jalan` ternyata PRIVAT di live (`public=false`, walau migrasinya
menulis `true`) dan hanya bisa dibaca akun staf; unduhan privat butuh
`SUPABASE_SERVICE_ROLE_KEY`. Kunci itu TIDAK ADA di VM ini — isi
`.secrets/storage-backup.env` (mode 600) dengan `SUPABASE_URL` +
`SUPABASE_SERVICE_ROLE_KEY` (Dashboard → Project Settings → API Keys →
`service_role`). Selama kunci belum ada, skrip mengunduh bucket publik
saja dan keluar 2 (sebagian) dengan peringatan keras: **foto Surat
Jalan (43 file, ±84 MB per 10 Des 2026) BELUM ter-backup**. Jangan
menganggap foto sudah aman sebelum unduhan penuh tercatat di manifest.
Skrip ini TIDAK menyentuh `scripts/backup-storage.mjs` maupun workflow
GitHub Actions (lapisan itu tetap ditahan atas keputusan Anggi).

### 4.6 Definisi cron — untuk dibuat parent (JANGAN dibuat worker)

Cron backup mingguan yang sudah jalan TIDAK diubah (Senin 03:47 WIB,
`assetflow-backup-mingguan`, perintah `cd ~/workspace/assetflow &&
python3 backup-db.py`). Dua cron baru yang diusulkan:

**1. Backup Storage mingguan** — `assetflow-backup-storage-mingguan`
(jadwal usul: Senin 04:30 WIB, setelah backup DB selesai):

```text
cd ~/workspace/assetflow && PYTHONPATH=/home/hatch/.local/lib/python3.12/site-packages python3 scripts/backup-storage-local.py
```

**2. Uji restore bulanan** — `assetflow-restore-test-bulanan`
(jadwal usul: tanggal 1 tiap bulan 05:00 WIB; memulihkan pasangan
backup terbaru ke DB scratch lalu membandingkan baris + skema):

```text
cd ~/workspace/assetflow && PYTHONPATH=/home/hatch/.local/lib/python3.12/site-packages python3 verify-backup.py
```

Kedua cron di atas: bila sukses diam total; bila gagal (exit != 0)
kabari Anggi dengan isi errornya. Uji restore juga mengirim alarm
email sendiri bila FAIL. Uji restore butuh server PostgreSQL lokal
menyala (`pg_ctlcluster 17 main start` bila baru ganti VM — lihat
§4.4).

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
Bila FAIL, alarm email dikirim ke Anggi (`scripts/backup_alert.py`).
Jadwal yang diusulkan: bulanan, tanggal 1 pukul 05:00 WIB — lihat
definisi cron persis di §4.6.

**Terakhir terverifikasi: 10 Des 2026, 18:54 WIB** — pasangan
`assetflow-20261210-1854` (`.sql.gz` 1,2 MB + `.dump` 1,8 MB, dibuat
dengan `pg_dump` persisten `~/.local/pg17`): kedua artefak PASS;
**17.112 baris, 44 tabel public, objek skema identik semua** (PK 37,
FK 60, UNIQUE 28, CHECK 33, indeks 61, trigger 57, policy RLS 75,
fungsi 82, migrasi 10, baris jsonb audit 5.866);
`pg_restore --list` 893 entri. Perjalanan uji ini menemukan dan
memperbaiki satu bug urutan di dump SQL manual: fungsi kini ditulis
SEBELUM indeks (indeks ekspresi atas `normalized_item_name` — dibuat
pekerja T-3 hari yang sama — gagal restore bila fungsi belakangan);
sebelum perbaikan, uji restore `.sql.gz` FAIL dengan
`function normalized_item_name(text) does not exist`.

**Batasan yang masih berlaku:** file foto di Supabase Storage
**sebagian** ikut backup lokal — bucket publik (`asset-photos`,
`item-photos`) terunduh oleh `scripts/backup-storage-local.py`
(lihat §4.5); bucket privat `surat-jalan` BELUM ter-backup sampai
`SUPABASE_SERVICE_ROLE_KEY` diisi di `.secrets/storage-backup.env`.
Lapisan GitHub Actions (§1–3) tetap ditahan atas keputusan pemilik.

### 4.7 Salinan ke laptop (langkah manual — salinan kedua belum cukup)

Salinan kedua di `~/workspace/assetflow-backups-second/` masih di VM
yang sama: bila home dir hilang, kedua salinan hilang bersama. Sampai
ada object storage kedua, lakukan unduhan manual ini sebulan sekali
(atau setelah perubahan besar):

1. Dari laptop, unduh pasangan backup terbaru + snapshot bulanan dari
   `~/workspace/assetflow/backups/` dan
   `~/workspace/assetflow-backups-second/` (atau minta agent
   mengemasnya — file `.sql.gz` ±1,2 MB + `.dump` ±1,8 MB).
2. Unduh juga folder `backups/storage/` (foto, ±85 MB per Des 2026).
3. Simpan di folder `AssetFlow-backup/` di laptop dengan nama
   `YYYY-MM/`, dan periksa satu file `.sql.gz` bisa dibuka
   (`gzip -t`) sebelum menghapus unduhan bulan lalu.
4. Catat tanggal unduhan di sini: _(belum pernah dilakukan — isi
   setelah unduhan pertama)._

