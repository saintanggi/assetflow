# Ringkasan Audit & Remediasi Menyeluruh AssetFlow (Fase 1–4)

**Tanggal:** 26 November 2026  
**Prinsip Utama:** 100% Non-Breaking, Idempoten, Zero-Downtime — tidak menghapus atau mengubah struktur data produksi yang sedang berjalan, tidak mengubah file migrasi historis.

---

## Ringkasan 4 Fase

### Fase 1 — Perbaikan Bug P0 & Celah Keamanan Kritis
- **Purchase Order (`receive_purchase_order` & `create_purchase_order`)**: Tambah `GRANT EXECUTE TO authenticated`, validasi `inventory.receive`, blokir `draft` PO, posting `status = 'posted'` + `posted_at`, idempotency key anti-dobel, validasi `allow_decimal`, nomor urut PO atomik server-side, dan perbaikan aman transaksi `PO/%` historis berstatus `draft` tanpa mengubah saldo.
- **Penegakan MFA (AAL1 → AAL2)**: `AuthContext`, `LoginPage`, dan route guards (`RequireAuth`, `RequirePermission`, `RequireSuperAdmin`) kini wajib memverifikasi TOTP sebelum mengizinkan akses rute internal.
- **Penyambungan Fitur Terputus**:
  - `itemCorrection.ts` (`admin_change_request_item`) & `deleteItem.ts` (`admin_delete_request_item`) disambungkan ke `RequestDetailPage.tsx` dan `PendingPartialPage.tsx`.
  - `SerialLabelPanel.tsx` (`allocate_qr_labels`) disambungkan ke `LabelPrintPage.tsx` sebagai tab **"Label QR Serial Unik"**.
- **Anti-Korupsi Stok Partial (`cancel_pending_request_item`)**: Menutup sisa belum terkirim tanpa menghapus baris `qty_shipped > 0` (mencegah purge stok yang sudah terkirim) dan menghitung ulang `requests.status`.
- **Bebas Tabrakan Idempotency (`admin_move_stock_between_items` & `admin_change_request_item`)**: Kunci revisi kini unik per `request_item_id`.
- **Perlindungan Void (`void_inventory_transaction`)**: Tambah `FOR UPDATE` row locking terurut, blokir void transaksi sistem (`REQ-KIRIM/%`, `HAPUS-ITEM/%`, `PO/%`), dan simpan snapshot lengkap ke `audit_logs`.
- **Maker-Checker DB Triggers**: Mencegah `helper`/non-reviewer mengubah `qty_approved`, `qty_shipped`, atau status approval langsung lewat PostgREST.

### Fase 2 — Stabilisasi, Skala, Edge Functions, Audit Trail & CI/CD
- **Timezone WIB (`today_wib()` & `todayLocalDate()`)** di seluruh RPC & ekspor frontend.
- **RPC Server-Side Anti-Truncate**: `get_nav_queue_counts()`, `get_dead_stock(p_days)`, `split_request_item()`, dan advisory lock `try_lock_sheet_sync()` / `unlock_sheet_sync()`.
- **Signed URL Surat Jalan (`ProofImage.tsx`)**: Mendukung bucket privat secara otomatis dengan fallback mulus ke URL lama.
- **Hardening Edge Functions**:
  - `manage-users`: proteksi `super_admin` & diri sendiri, cek error `profiles.upsert`, rekam `audit_logs`, dukung `ALLOWED_ORIGIN`.
  - `sync-sheets`: chunked fingerprint lookup >200 tiket & tiket kosong, paginasi master barang, advisory lock, pembatasan `spreadsheet_id` kustom, SheetJS `0.20.3`.
- **Perluasan Audit Trail**: Trigger `log_audit()` aktif pada 11 tabel operasional tambahan.
- **CI/CD**: `.github/workflows/ci.yml` (Node 22: `tsc`, `oxlint`, `vitest`, `vite build`).

### Fase 3 — Upgrade Keamanan Menyeluruh & Hardening DB
- **0 Production Vulnerabilities (`npm audit --omit=dev`)**: Upgrade `xlsx@0.20.3`, `zod@4.6.7`, `react-router-dom@7.18.7`.
- **HTTP Security Headers & CSP (`vercel.json`)**: HSTS, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy` (kamera diizinkan untuk `self`), dan `Content-Security-Policy`.
- **Proteksi CSV Formula Injection (`src/lib/csv.ts`)** + batas upload Excel 15 MB + kebijakan password baru minimal 8 karakter (akun lama tetap login normal).
- **Paginasi Anti-Truncate (`src/lib/supabasePagination.ts`)** pada `sku.ts`, `StockAlertsPage`, `TransactionLogPage`, `TransactionHistoryPage`, `StockOpnamePage`.
- **DB Hardening (`20261126000002_phase3_security_hardening.sql`)**: Tutup celah akun nonaktif di `is_super_admin()` & `is_staff()`, `audit_logs` permanen (*append-only*), auto-pin `search_path` pada semua fungsi `SECURITY DEFINER`, dan 7 indeks performa.

### Fase 4 — Standar Gudang Profesional & Modularisasi
- **Sentralisasi Helper Lokasi (`src/lib/stockLocations.ts`)**: Sumber kebenaran tunggal pemetaan kondisi stok (`ASSET BARU`/`ASSET RETUR`/`UNREADY` ↔ `*-BARU`/`*-RETUR`/`*-UNREADY` & `STOK-*`) tanpa fallback acak `locations[0]`.
- **Live Stock Indicator (`TransactionForm.tsx`)**: Menampilkan stok tersedia secara langsung saat memilih barang pada transaksi Keluar / Transfer dan mencegah upload foto surat jalan bila stok kurang.
- **Scan Barcode (+1) Langsung**: Tersedia di **Terima PO (`PurchaseOrderDetailPage.tsx`)** dan **Stock Opname (`StockOpnamePage.tsx`)** baik lewat scanner genggam (Enter) maupun kamera HP (`BarcodeScanner`).
- **Modularisasi `RequestDetailPage.tsx`**: Ekstraksi `RequestPrintSheet.tsx`, `RequestAddItemDialog.tsx`, dan `RequestItemEditDialog.tsx`.

### Fase 5 — Live Infrastructure Lockdown (Sudah Aktif di Produksi `vzkvmbydnwcjdthdqcdi`)
- **Migrasi `20261125103347_phase5_live_infra_lockdown`**: Mengaktifkan RLS pada `public.hist_staging` (`tables_without_rls = 0` di seluruh 41 tabel) dan membatasi 3 bucket Storage (`asset-photos`, `item-photos`, `surat-jalan`) ke maks. **10 MB** + MIME aman (`image/jpeg`, `image/png`, `image/webp`, plus `application/pdf` untuk `surat-jalan`).
- **Supabase Auth**: `disable_signup = true` (mencegah pendaftaran publik; pembuatan akun via Super Admin `manage-users` tetap berjalan normal).
- **Supabase Secret**: `ALLOWED_ORIGIN = https://assetflow-opal.vercel.app`.
- **Edge Function `manage-users`**: Deployed & ACTIVE (`v6`).

---

## Catatan Migrasi Historis (Jangan Diubah)
- Dua file migrasi lama `20261016000034_fix_shipping_locations.sql` dan `20261016000034_item_deletion_and_correction.sql` berbagi nomor versi historis. **Jangan di-rename** jika sudah tercatat di `supabase_migrations.schema_migrations` produksi agar tidak memicu konflik riwayat migrasi CLI.

## Urutan Deploy Produksi (Zero-Downtime)
1. Jalankan `docs/sql/audit_p0_security_and_data_fixes.sql` di Supabase SQL Editor (atau `supabase db push`).
2. Jalankan `docs/sql/phase3_security_hardening.sql` di Supabase SQL Editor.
3. Deploy Edge Functions:
   ```bash
   supabase functions deploy manage-users
   supabase functions deploy sync-sheets
   ```
   *(Opsional)* Set secret `ALLOWED_ORIGIN=https://assetflow-opal.vercel.app`.
4. Commit & push ke GitHub (otomatis menjalankan CI & deploy Vercel).
5. *(Opsional, setelah semua pengguna memakai build frontend terbaru)* Privatkan bucket surat jalan:
   ```sql
   UPDATE storage.buckets SET public = false WHERE id = 'surat-jalan';
   ```

---

## Perbaikan Audit 10 Des 2026 — Fase 3 (Sedang+Rendah), kelompok F

Migrasi `20261210000011_storage_policies_sr_f.sql` (S-11, S-19) + perubahan
kode R-7, R-10, R-11. R-12 didokumentasikan di sini sebagai trade-off yang
diterima (bukan diperbaiki).

- **S-11 — Policy Storage samakan dengan peran gudang.** Policy INSERT/UPDATE
  bucket `surat-jalan` kini juga menerima `inventory.receive` dan
  `inventory.issue` (sebelumnya hanya `inventory.manage` / `inventory.adjust` /
  `settings.manage` / super admin), dan INSERT bucket `item-photos` kini juga
  menerima `inventory.receive`. Tidak dilonggarkan lebih dari itu.
- **S-19 — Hapus foto Surat Jalan dipersempit + tercatat.** Policy DELETE
  bucket `surat-jalan` kini hanya super admin. Dipilih super-admin-only karena
  aplikasi tidak punya alur hapus foto surat jalan sama sekali, jadi tidak ada
  alur gudang yang sah yang rusak. Setiap penghapusan file di bucket
  `surat-jalan`/`item-photos` dicatat trigger `trg_log_storage_delete` ke
  `audit_logs` (action `storage.delete`). Batasan: trigger hanya mencatat
  penghapusan lewat API Storage Supabase; file yang terhapus tidak bisa
  dipulihkan dari audit log (hanya jejak).
- **R-7 — CSP: `'unsafe-inline'` dihapus dari `script-src`, dipertahankan di
  `style-src` (dengan alasan terdokumentasi).** Skrip tema inline di
  `index.html` dipindah ke file eksternal `public/theme-init.js`, dan
  `script-src` kini hanya `'self'` — diverifikasi headless: halaman utama
  ter-render, tema diterapkan, tanpa pelanggaran `script-src`. Penghapusan
  dari `style-src` DICOBA dan DIBATALKAN karena terverifikasi merusak:
  library `@lucasmarkes/hairline` (figur Vault di landing page) menyuntik
  elemen `<style>` saat runtime (`dist/index.js:54-57`), dan
  `printSerialLabels.tsx:24` memakai `frame.style.cssText` — keduanya
  diblokir CSP tanpa `'unsafe-inline'` (2 pelanggaran tercatat di konsol
  Chromium headless). Tailwind v3 sendiri di-build lewat PostCSS (CSS
  diekstrak ke file) dan `style={{...}}` React memakai CSSOM, jadi keduanya
  tidak butuh `'unsafe-inline'` — yang butuh adalah dua pemakaian di atas.
  `vercel.json` adalah JSON murni (tidak bisa berkomentar), jadi alasan ini
  didokumentasikan di sini, bukan di file tersebut.
- **R-10 — Error `/api/chat` generik.** `api/chat.ts` kini mengembalikan
  `"Terjadi kesalahan di server."` ke client; detail error hanya ke log server
  (`console.error`).
- **R-11 — CORS `manage-users` gagal keras bila env kosong.** Fallback `"*"`
  dihapus; `supabase/functions/manage-users/index.ts` melempar error saat
  startup bila `ALLOWED_ORIGIN` tidak di-set. Nilai produksi
  `ALLOWED_ORIGIN=https://assetflow-opal.vercel.app` sudah di-set sebagai
  Supabase Secret — **pastikan secret ini tetap ada sebelum deploy ulang
  edge function ini** (Supabase Dashboard → Edge Functions → Secrets), karena
  tanpa secret tersebut function gagal start. Perubahan kode ini saja TIDAK
  men-deploy ulang function; deploy dilakukan terpisah oleh koordinator.
- **R-12 — User enumeration via `resolve_login_email`: DITERIMA SEBAGAI
  TRADE-OFF (bukan diperbaiki, bukan tertunda).** Fungsi `SECURITY DEFINER`
  `resolve_login_email` mengembalikan email asli untuk username aktif dan
  alamat hasil konstruksi `<username>@inventory.internal` untuk username yang
  tidak aktif/tidak ada, sehingga penyerang anonim bisa memastikan username
  mana yang aktif dengan menebak-nebak. Ini trade-off yang disengaja dan
  diketahui: login username butuh resolusi email tanpa membuka tabel
  `user_accounts` ke anon (policy anon SELECT penuh sudah dicabut di migrasi
  `20261015000028`). Menutup celah berarti fungsi selalu mengembalikan alamat
  konstruksi — login tetap gagal untuk username salah, tapi pesan error
  menjadi kurang jelas dan alur login berubah. Risiko dinilai rendah
  (enumeration saja, tanpa kebocoran data; brute-force tetap dibatasi rate
  limit bawaan Supabase Auth). Keputusan: diterima apa adanya; bila nanti
  ingin ditutup, ubah fungsi agar selalu mengembalikan alamat konstruksi
  dan/atau tambah rate limit di jalur ini. Juga didokumentasikan sebagai
  komentar di migrasi `20261210000011`.
