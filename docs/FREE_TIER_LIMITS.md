# Batas Free Tier Supabase & Opsi Naik Tier — AssetFlow

> **Status: TERTUNDA — menunggu keputusan Anggi.** Dokumen ini HANYA
> mendokumentasikan batasan, opsi, dan biaya. TIDAK ADA pembelian atau
> upgrade yang dilakukan. Jangan upgrade tanpa perintah eksplisit Anggi.

Riset harga: 10 Des 2026. Sumber: halaman harga Supabase
(`supabase.com/pricing`, via `supabase.com/llms-full.txt`) dan tiga
panduan independen yang memverifikasi angka yang sama
(bytebase.com, makerkit.dev, fastero.com — dicek 12 Nov & 5 Des 2026).
Harga dalam USD, sebelum pajak, per bulan. Harga dapat berubah —
cek ulang di `https://supabase.com/pricing` sebelum memutuskan.

## 1. Batas free tier yang berlaku untuk project AssetFlow

| Batas | Free (saat ini) | Yang terjadi bila tercapai |
|---|---|---|
| Database | 500 MB | Project read-only / wajib arsipkan atau upgrade |
| File Storage | 1 GB | Upload baru ditolak |
| Egress (bandwidth keluar) | 5 GB/bulan (+5 GB cached) | Overage tidak ada di Free — layanan dibatasi |
| Auth MAU | 50.000/bulan | — (AssetFlow: belasan user, jauh dari batas) |
| Project aktif | 2 | — (AssetFlow: 1 project) |
| Backup otomatis Supabase | TIDAK ADA | — |
| Point-in-time recovery (PITR) | TIDAK ADA | — |
| Retensi log (API/database) | 1 hari | Log lama hilang |
| Project tidak aktif | Pause setelah ~7 hari | Harus di-unpause manual di dashboard |
| Project yang pause | Dihapus setelah 90 hari | **Kehilangan total project** bila tidak di-unpause |

Ukuran saat ini (per audit 10 Des 2026): database ±17.000 baris
(±12–13 ribu baris log transaksi + ±5.700 baris audit log) — jauh di
bawah 500 MB; Storage ±85 MB foto (43 file Surat Jalan + 1 foto item)
— jauh di bawah 1 GB. **Tidak ada yang mendesak hari ini.** Yang
paling berisiko dari daftar di atas bukan ukuran, melainkan dua hal:
tidak ada backup otomatis dari Supabase, dan project bisa pause lalu
dihapus bila 90 hari tidak disentuh.

## 2. Apa yang sudah ditanggung backup lokal (tanpa biaya)

Semua ini sudah jalan di VM dan TIDAK bergantung pada paket berbayar:

| Risiko free tier | Penanggung lokal |
|---|---|
| Tanpa backup otomatis Supabase | Backup mingguan `backup-db.py` (Senin 03:47 WIB): artefak `.dump` pg_dump asli (skema lengkap) + `.sql.gz` fallback; uji restore berkala `verify-backup.py` ke DB scratch; alarm email ke Anggi bila backup/integritas/uji restore gagal |
| Tanpa PITR (tidak bisa kembali ke titik waktu tertentu) | Retensi: 4 pasangan mingguan + 1 pasangan per bulan selama 12 bulan + salinan kedua di luar repo — titik pulih terdekat maksimal 1 minggu ke belakang (bukan per detik seperti PITR) |
| Foto Storage hanya 1 salinan di Supabase | Backup Storage lokal `scripts/backup-storage-local.py` (bucket publik sudah terunduh; bucket privat `surat-jalan` menunggu `SUPABASE_SERVICE_ROLE_KEY` — lihat `docs/BACKUP_AND_RESTORE.md` §4.5) |
| Project pause setelah 7 hari tidak aktif | Project dipakai harian (app + cron), jadi praktis tidak pernah idle 7 hari; tetap pantau |
| Project pause dihapus setelah 90 hari | Sama seperti di atas — selama dipakai harian, risiko ini tidak aktif. Bila app akan ditinggal >2 minggu, unpause manual dari dashboard sebelum 90 hari |

Yang TIDAK ditanggung backup lokal: pemulihan ke titik waktu sembarang
(PITR), backup yang dikelola Supabase sendiri bila VM ikut hilang
(salinan kedua masih di VM yang sama — unduh ke laptop tetap perlu,
lihat `docs/BACKUP_AND_RESTORE.md` §4.3), dan log API/database lebih
dari 1 hari.

## 3. Opsi naik tier + biaya

### Opsi A — Pro: $25/bulan (per organisasi, termasuk 1 project)

| Yang didapat | Nilai |
|---|---|
| Database | 8 GB (lalu $0,125/GB) |
| File Storage | 100 GB (lalu $0,0213/GB) |
| Egress | 250 GB (lalu $0,09/GB) |
| Auth MAU | 100.000 (lalu $0,00325/MAU) |
| Backup otomatis | Harian, disimpan 7 hari (database saja — TIDAK termasuk file Storage) |
| Retensi log | 7 hari |
| Project pause | Tidak pernah pause |
| Compute | Kredit $10/bulan (mencukupi 1 instance Micro; Small $15, Medium $60, Large $110) |
| Project tambahan | Dari $10/bulan per project |

Perkiraan tagihan AssetFlow bila pindah ke Pro hari ini: **$25/bulan
flat** (pemakaian jauh di bawah semua kuota; 1 project Micro).

### Opsi B — Pro + PITR 7 hari: ±$130/bulan

PITR adalah add-on: **+$100/bulan per 7 hari retensi** (14 hari +$200,
28 hari +$400). PITR butuh minimal compute Small ($15, kredit $10
menutup $10 → tambah ±$5), sehingga total ±$25 + $100 + ±$5 = **±$130/
bulan**. Yang didapat: restore ke detik mana pun dalam 7 hari terakhir
— bukan hanya snapshot harian.

### Opsi C — Team: $599/bulan

Tidak relevan untuk AssetFlow saat ini (backup harian 14 hari, log
28 hari, SSO/SAML, dukungan prioritas). Dicatat hanya agar lengkap.

## 4. Rekomendasi (untuk keputusan Anggi)

1. **Tetap di Free untuk sekarang.** Pemakaian (±17 ribu baris,
   ±85 MB foto) sangat jauh dari batas 500 MB / 1 GB; backup lokal
   sudah menanggung risiko terbesar (tidak ada backup otomatis).
2. **Pindah ke Pro ($25/bulan) bila salah satu terjadi:**
   - database mendekati 400 MB, atau Storage mendekati 800 MB
     (pantau tiap backup mingguan — ukuran artefak `.dump` adalah
     perkiraan kasar ukuran database);
   - butuh jaminan project tidak pernah pause (mis. app ditinggal
     >1 minggu tanpa aktivitas);
   - butuh backup harian yang dikelola Supabase sebagai lapis kedua.
3. **PITR (±$130/bulan) hanya bila** kehilangan data sampai 1 hari
   terakhir tidak bisa diterima — untuk gudang ini, snapshot mingguan
   + bulanan lokal sudah cukup; PITR adalah kemewahan, bukan kebutuhan.
4. **Yang tetap harus dilakukan di Free:** unduh berkala backup ke
   laptop (salinan kedua masih di VM yang sama), dan isi
   `SUPABASE_SERVICE_ROLE_KEY` agar foto Surat Jalan ikut ter-backup.

## 5. Cara upgrade (bila Anggi memutuskan — JANGAN dilakukan sendiri)

1. Buka Supabase Dashboard → project AssetFlow → Settings → Billing.
2. Pilih Pro ($25/bulan), isi kartu. Spend cap aktif default di Pro.
3. Setelah upgrade: verifikasi backup harian Supabase muncul di
   Database → Backups, lalu catat tanggal upgrade di dokumen ini.
4. Backup lokal mingguan TETAP jalan (lapis kedua, bukan diganti).
