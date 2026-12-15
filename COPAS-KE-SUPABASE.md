# 📋 COPAS KE SUPABASE — 3 SCRIPT SIAP PAKAI

> File ini dibuat supaya Anda **tidak perlu mencari-cari lagi**. Isinya **3 script**:
> **BLOK A** (Langkah 1), **BLOK B** (Langkah 2), dan **BLOK C** (Langkah 4).
> Cara pakai: pilih script yang sesuai langkah → **Ctrl+A lalu Ctrl+C di dalam kotak itu saja**
> (dari kata `COPAS MULAI` sampai `COPAS SELESAI`) → paste ke Supabase → klik Run/Deploy.
>
> Panduan klik-per-klik lengkapnya: **`PANDUAN-SETUP-SINKRON.md`**.
> Cara memastikan sinkron benar-benar jalan: **`CEK-SINKRON.md`**.

| Blok | Dipakai di langkah | Ditempel di | Ukuran |
|---|---|---|---|
| **BLOK A** — tabel & fungsi database | Langkah 1 | Supabase → **SQL Editor** → New query → Run | 307 baris |
| **BLOK B** — mesin sinkron (Edge Function) | Langkah 2 | Supabase → **Edge Functions** → Create function `sync-sheets` → Deploy | 2319 baris |
| **BLOK C** — jadwal otomatis tiap 15 menit | Langkah 4 | Supabase → **SQL Editor** → New query → Run (ganti 2 tulisan dulu) | 46 baris |

**Alur singkat:** A dulu → B → (buka aplikasi: Tes koneksi, Simpan, Pratinjau, Sinkron sekarang) → C → Merge PR #4 → cek di `CEK-SINKRON.md`.

---
---

# 🟦 BLOK A — untuk LANGKAH 1 (Supabase → SQL Editor)

**Cara:** Supabase Dashboard → pilih project → menu kiri **`</>` SQL Editor** → **`+ New query`** → copas semua di bawah ini → klik **`Run`**.
**Harus muncul:** `Success. No rows returned`. (Aman diulang, tidak merusak data.)

<!-- COPAS MULAI (BLOK A) -->
```sql
-- =============================================================================
-- SETUP SINKRONISASI GOOGLE SHEET — 1x copas (untuk Supabase SQL Editor)
-- =============================================================================
-- Cara pakai:
--   1. Buka https://supabase.com/dashboard → pilih project kamu
--   2. Menu kiri: SQL Editor → New query
--   3. Copas SELURUH isi file ini → klik RUN (kanan bawah)
--   4. Harus muncul "Success. No rows returned"
--
-- Isi file ini = gabungan dua migrasi repo:
--   • supabase/migrations/20261015000029_sheet_sync.sql
--   • supabase/migrations/20261015000030_sheet_sync_functions.sql
-- Aman dijalankan berulang kali (idempoten).
-- =============================================================================

-- =============================================================
-- 20261015000029 — Sinkronisasi otomatis dari Google Sheet
-- =============================================================
-- Tujuan: dokumen pengiriman yang diisi tim di Google Sheet
-- ("DOKUMEN PENGIRIMAN 2026" — satu sheet per tanggal) masuk ke sistem
-- TANPA upload manual. Sistem selalu membaca **sheet terbaru**.
--
-- Alur: Edge Function `sync-sheets` (dijadwalkan pg_cron / scheduler Supabase)
--  1. unduh file sebagai XLSX (link "Anyone with the link → Viewer"),
--  2. pilih sheet terbaru berdasarkan nama sheet bertanggal ("14 OKT"),
--  3. cocokkan nama barang dengan master + buang baris yang sudah pernah masuk,
--  4. buat permintaan + potong stok sesuai STATUS ASSET:
--     ASSET BARU → STOK-BARU, ASSET RETUR/RETURN → STOK-RETUR,
--     ASSET UNREADY → STOK-UNREADY (persis template dokumen pengiriman).
--
-- Tabel di bawah menyimpan konfigurasi sumber + riwayat jalan (audit).
-- =============================================================

CREATE TABLE IF NOT EXISTS public.sheet_sync_sources (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text        NOT NULL DEFAULT 'Dokumen Pengiriman',
  -- ID file Google Sheet (bagian di antara /d/ dan /edit pada URL).
  spreadsheet_id      text        NOT NULL,
  -- 'newest' = selalu sheet terbaru (default), 'named' = pakai kolom sheet_name.
  sheet_mode          text        NOT NULL DEFAULT 'newest'
                      CHECK (sheet_mode IN ('newest', 'named')),
  sheet_name          text,
  -- Opsi import (samakan dengan halaman Upload Dokumen).
  deduct_stock        boolean     NOT NULL DEFAULT true,
  allow_negative      boolean     NOT NULL DEFAULT true,
  auto_create_items   boolean     NOT NULL DEFAULT false,
  is_active           boolean     NOT NULL DEFAULT true,
  -- Status terakhir (diisi oleh Edge Function).
  last_sheet          text,
  last_run_at         timestamptz,
  last_status         text        CHECK (last_status IN ('sukses', 'gagal', 'sebagian')),
  last_message        text,
  last_requests       integer,
  last_items          integer,
  last_qty            numeric(18,3),
  created_by          uuid        REFERENCES public.profiles(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Satu file hanya boleh punya satu sumber aktif.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sheet_sync_source_file
  ON public.sheet_sync_sources(spreadsheet_id);

CREATE TABLE IF NOT EXISTS public.sheet_sync_runs (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id         uuid        NOT NULL REFERENCES public.sheet_sync_sources(id) ON DELETE CASCADE,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  sheet_name        text,
  status            text        NOT NULL DEFAULT 'jalan'
                    CHECK (status IN ('jalan', 'sukses', 'gagal', 'sebagian')),
  requests_created  integer     NOT NULL DEFAULT 0,
  items_created     integer     NOT NULL DEFAULT 0,
  qty_imported      numeric(18,3) NOT NULL DEFAULT 0,
  rows_skipped_dup  integer     NOT NULL DEFAULT 0,
  message           text,
  detail            jsonb,
  triggered_by      text        NOT NULL DEFAULT 'cron'
                    CHECK (triggered_by IN ('cron', 'manual'))
);

CREATE INDEX IF NOT EXISTS idx_sheet_sync_runs_source
  ON public.sheet_sync_runs(source_id, started_at DESC);

-- ---------- RLS: hanya Super Admin / settings.manage ----------
ALTER TABLE public.sheet_sync_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sheet_sync_runs    ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS sheet_sync_sources_all ON public.sheet_sync_sources;
CREATE POLICY sheet_sync_sources_all ON public.sheet_sync_sources
  FOR ALL TO authenticated
  USING (public.is_super_admin() OR public.has_permission('settings.manage'))
  WITH CHECK (public.is_super_admin() OR public.has_permission('settings.manage'));

DROP POLICY IF EXISTS sheet_sync_runs_select ON public.sheet_sync_runs;
CREATE POLICY sheet_sync_runs_select ON public.sheet_sync_runs
  FOR SELECT TO authenticated
  USING (public.is_super_admin() OR public.has_permission('settings.manage'));

-- Trigger updated_at.
CREATE OR REPLACE FUNCTION public.sheet_sync_sources_touch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_sheet_sync_sources_touch ON public.sheet_sync_sources;
CREATE TRIGGER trg_sheet_sync_sources_touch
  BEFORE UPDATE ON public.sheet_sync_sources
  FOR EACH ROW EXECUTE FUNCTION public.sheet_sync_sources_touch();

-- ---------- Bantu: daftar permintaan yang dibuat dari sinkronisasi ----------
-- Kolom notes request sudah memuat sumber; view ini memudahkan audit.
CREATE OR REPLACE VIEW public.v_sheet_sync_recent AS
SELECT r.id,
       r.ticket_no,
       r.request_date,
       r.branch_name,
       r.status,
       SUM(ri.qty_approved) AS qty,
       COUNT(ri.id)         AS items,
       MIN(r.created_at)    AS created_at
FROM public.requests r
JOIN public.request_items ri ON ri.request_id = r.id
WHERE r.notes LIKE 'Sinkron Google Sheet%'
GROUP BY r.id, r.ticket_no, r.request_date, r.branch_name, r.status;

GRANT SELECT ON public.v_sheet_sync_recent TO authenticated;


-- =============================================================
-- Bagian 2 — fungsi khusus sinkronisasi Google Sheet
-- =============================================================
-- Edge Function `sync-sheets` berjalan dengan service_role (auth.uid() = NULL),
-- sehingga RPC ship_request_items() yang memakai has_permission() tidak bisa
-- dipakai. Fungsi ini isinya identik dengan ship_request_items versi terakhir
-- (20261015000028), hanya pengecekan izinnya ditambah is_service_role().

CREATE OR REPLACE FUNCTION public.is_service_role()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), auth.role()) = 'service_role'
$$;

GRANT EXECUTE ON FUNCTION public.is_service_role() TO authenticated, anon;

CREATE OR REPLACE FUNCTION public.sync_ship_request_items(
  p_request_id     uuid,
  p_location_id    uuid,
  p_lines          jsonb,
  p_notes          text    DEFAULT NULL,
  p_allow_negative boolean DEFAULT false
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_req_status  text;
  v_req_number  text;
  v_req_date    date;
  v_branch_name text;
  v_txn_id      uuid;
  v_line        jsonb;
  v_ri_id       uuid;
  v_qty         numeric;
  v_resi        text;
  v_item_id     uuid;
  v_approved    numeric;
  v_shipped     numeric;
  v_item_status text;
  v_status_aset text;
  v_norm_aset   text;
BEGIN
  -- Dipakai Edge Function sinkronisasi (service_role) dan tetap aman untuk
  -- pengguna biasa karena hak aksesnya sama seperti ship_request_items.
  IF NOT (
    public.is_super_admin()
    OR public.is_service_role()
    OR public.has_permission('requests.review')
    OR public.has_permission('requests.approve')
  ) THEN
    RAISE EXCEPTION 'Tidak punya izin mengirim permintaan';
  END IF;

  SELECT status, request_number, request_date, branch_name
    INTO v_req_status, v_req_number, v_req_date, v_branch_name
    FROM public.requests
   WHERE id = p_request_id
   FOR UPDATE;

  IF v_req_status IS NULL THEN
    RAISE EXCEPTION 'Permintaan tidak ditemukan';
  END IF;
  IF v_req_status NOT IN ('disetujui', 'disetujui_sebagian', 'diproses', 'selesai') THEN
    RAISE EXCEPTION 'Permintaan belum disetujui (status: %)', v_req_status;
  END IF;

  INSERT INTO public.inventory_transactions (
    type, status, transaction_date, source_location_id, notes, reference, created_by, posted_at
  )
  VALUES (
    'out', 'posted', COALESCE(v_req_date, CURRENT_DATE), p_location_id, p_notes,
    'REQ-KIRIM/' || v_req_number, auth.uid(), now()
  )
  RETURNING id INTO v_txn_id;

  CREATE TEMP TABLE tmp_ship_lines (
    item_id     uuid,
    qty         numeric,
    resi        text,
    status_aset text
  ) ON COMMIT DROP;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_ri_id := (v_line->>'request_item_id')::uuid;
    v_qty   := (v_line->>'qty')::numeric;
    v_resi  := NULLIF(btrim(COALESCE(v_line->>'resi', '')), '');

    SELECT item_id, qty_approved, qty_shipped, item_status, status_aset
      INTO v_item_id, v_approved, v_shipped, v_item_status, v_status_aset
      FROM public.request_items
     WHERE id = v_ri_id AND request_id = p_request_id
     FOR UPDATE;

    IF v_item_id IS NULL THEN
      RAISE EXCEPTION 'Item permintaan tidak valid';
    END IF;
    IF v_approved IS NULL THEN
      RAISE EXCEPTION 'Item belum di-approve (id %)', v_ri_id;
    END IF;
    IF v_item_status NOT IN ('disetujui', 'diproses', 'siap', 'pending_sebagian') THEN
      RAISE EXCEPTION 'Item belum siap dikirim (status: %)', v_item_status;
    END IF;
    IF v_qty <= 0 OR v_qty > (v_approved - v_shipped) THEN
      RAISE EXCEPTION 'Qty kirim % melebihi sisa %', v_qty, (v_approved - v_shipped);
    END IF;

    v_norm_aset := CASE
      WHEN upper(COALESCE(v_status_aset, '')) LIKE '%UNREADY%' THEN 'UNREADY'
      WHEN upper(COALESCE(v_status_aset, '')) LIKE '%RETUR%'   THEN 'ASSET RETUR'
      ELSE 'ASSET BARU'
    END;

    UPDATE public.request_items
       SET qty_shipped = qty_shipped + v_qty,
           resi        = COALESCE(v_resi, resi),
           item_status = CASE
             WHEN qty_shipped + v_qty >= qty_approved THEN 'terkirim'
             ELSE 'pending_sebagian'
           END,
           updated_at  = now()
     WHERE id = v_ri_id;

    INSERT INTO tmp_ship_lines VALUES (v_item_id, v_qty, v_resi, v_norm_aset);
  END LOOP;

  -- Agregasi per item_id (hindari pelanggaran uq_txn_item).
  INSERT INTO public.inventory_transaction_items
    (transaction_id, item_id, qty, notes, resi, gerai, status_aset)
  SELECT
    v_txn_id,
    item_id,
    SUM(qty),
    'Kirim permintaan ' || v_req_number,
    NULLIF(STRING_AGG(DISTINCT resi, ', ' ORDER BY resi), ''),
    v_branch_name,
    MAX(status_aset)
  FROM tmp_ship_lines
  GROUP BY item_id;

  DROP TABLE tmp_ship_lines;

  PERFORM public._apply_posted_effects(v_txn_id, p_allow_negative);

  -- Update status header request secara akurat:
  -- 'selesai' hanya jika seluruh baris item sudah 'terkirim' atau 'ditolak'.
  UPDATE public.requests
     SET status = CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM public.request_items
              WHERE request_id = p_request_id
                AND item_status NOT IN ('terkirim', 'ditolak')
           ) THEN 'selesai'
           WHEN EXISTS (
             SELECT 1 FROM public.request_items
              WHERE request_id = p_request_id
                AND item_status IN ('pending_sebagian', 'menunggu_stok')
           ) THEN 'disetujui_sebagian'
           ELSE 'diproses'
         END,
         updated_at = now()
   WHERE id = p_request_id;

  RETURN v_txn_id;
END;
$$;
GRANT EXECUTE ON FUNCTION public.sync_ship_request_items(uuid, uuid, jsonb, text, boolean)
  TO service_role;
REVOKE ALL ON FUNCTION public.sync_ship_request_items(uuid, uuid, jsonb, text, boolean) FROM PUBLIC, anon, authenticated;
```
<!-- COPAS SELESAI (BLOK A) -->

---
---

# 🟩 BLOK B — untuk LANGKAH 2 (Supabase → Edge Functions)

**Cara:** Supabase Dashboard → menu kiri **`Edge Functions`** → **`Create a new function`** → Name: **`sync-sheets`** → hapus semua contoh kode yang muncul → copas semua di bawah ini → biarkan **Enforce JWT Verification tetap ON** → klik **`Deploy`** → tunggu status **Deployed**.
**Catatan:** kalau di editor muncul garis merah/kuning, **abaikan saja** — itu normal untuk file besar; yang penting Deploy berhasil.
**Kalau Langkah 2 sudah pernah Anda kerjakan sebelumnya:** klik fungsi `sync-sheets` → **Edit** → hapus semua → paste ulang isi terbaru di bawah → **Deploy** (supaya perbaikan tanggal baris tanpa tanggal ikut terpakai).

<!-- COPAS MULAI (BLOK B) -->
```ts
// =============================================================================
// SINCRONISASI GOOGLE SHEET → SISTEM (versi SATU FILE)
// =============================================================================
// File ini dihasilkan otomatis oleh: npm run bundle:sync-fn
// JANGAN edit di sini — edit supabase/functions/sync-sheets/*.ts lalu jalankan ulang.
//
// Cara pakai (tanpa install apa pun):
//   Supabase Dashboard → Edge Functions → Create a new function
//   → Name: sync-sheets → Copas SELURUH isi file ini → Deploy
//
// Isi: helper unduh Google Sheet + parser dokumen pengiriman + handler HTTP.
// =============================================================================
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.117.3";
import * as XLSX from "npm:xlsx@0.18.5";

// ============================== googleSheet.ts ==============================
// Unduh Google Sheet sebagai XLSX tanpa API key.
// Syarat: file di-share "Anyone with the link → Viewer" (atau dipublikasikan).
// Catatan: file gabungan (satu sheet per tanggal) HARUS diunduh sebagai XLSX
// supaya semua sheet bisa dibaca; endpoint CSV/gviz hanya memberi satu sheet.


/** Ambil ID spreadsheet dari URL lengkap atau ID mentah. */
export function extractSpreadsheetId(input: string): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return null;
  const url = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/);
  if (url) return url[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(raw)) return raw;
  return null;
}

export async function downloadWorkbook(spreadsheetId: string): Promise<XLSX.WorkBook> {
  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=xlsx`;
  const res = await fetch(url, { redirect: "follow" });
  const contentType = res.headers.get("content-type") ?? "";
  const body = new Uint8Array(await res.arrayBuffer());

  if (!res.ok || contentType.includes("text/html")) {
    throw new Error(
      "File Google Sheet tidak bisa diunduh. Pastikan sharing diatur " +
        '"Anyone with the link → Viewer" (Bagikan → Siapa saja yang memiliki link → Pelihat), ' +
        "lalu coba lagi."
    );
  }
  try {
    return XLSX.read(body, { cellDates: true });
  } catch {
    throw new Error("Isi file bukan Excel yang valid (mungkin link salah atau file diproteksi).");
  }
}


// ============================ shippingUpload.ts =============================
// =============================================================================
// Logika baca & agregasi file "Dokumen Pengiriman" (menu Upload Dokumen).
//
// Dipisah dari komponen halaman supaya bisa diuji (src/lib/shippingUpload.test.ts).
//
// Perbaikan bug penting yang ditangani di sini:
// 1. QTY membengkak (contoh nyata: 23 jadi 45).
//    File pengiriman sering hanya mengisi kolom QTY pada baris pertama sebuah
//    blok (satu sel QTY di-merge untuk beberapa baris / beberapa resi), baris
//    lanjutannya kosong. Kode lama mengubah setiap baris tanpa QTY menjadi 1
//    sehingga total = QTY eksplisit + jumlah baris kosong (23 + 22 = 45).
//    Aturan baru:
//      - QTY berisi angka > 0            -> dipakai apa adanya (otoritatif),
//      - QTY kosong + ada BARCODE        -> 1 unit (satu fisik barang),
//      - QTY kosong + tanpa BARCODE      -> 0, baris hanya membawa RESI/KETERANGAN,
//      - satu grup tidak punya QTY sama sekali -> qty = jumlah baris (perilaku lama,
//        ditandai `qtyFromRowCount` supaya bisa diperingatkan ke pengguna).
// 2. Tanggal bergeser 1 hari di zona WIB/UTC+7 (Excel mengembalikan tengah malam
//    waktu lokal, kode lama memakai toISOString() yang mengonversi ke UTC).
// 3. Tanggal teks seperti "14-Oct-26" / "14/10/2026" dulu jatuh ke tanggal hari ini.
// 4. Deteksi duplikat: baris tanpa BARCODE (mis. baris resi) dulu tidak pernah
//    dianggap duplikat sehingga upload ulang file yang sama menggandakan qty.
// =============================================================================
/**
 * Potongan SheetJS yang dipakai parser ini. Modul xlsx dioper sebagai
 * parameter oleh pemanggil (web: dimuat dinamis via loadXlsx();
 * Edge Function Deno: ./xlsx.ts) supaya file ini tidak mengimpor xlsx
 * secara statis — dan salinan Edge Function-nya tetap jalan tanpa
 * dependensi baru.
 */
export interface XlsxLike {
  SSF: {
    parse_date_code(v: number): { y: number; m: number; d: number } | null;
  };
  utils: {
    sheet_to_json<T>(ws: unknown, opts: { header: 1; defval: string }): T[];
  };
}

export const SHIPPING_HEADERS = [
  "In Progress Date",
  "NO TICKET",
  "CABANG/GERAI",
  "KODE GERAI",
  "NAMA BARANG",
  "QTY",
  "KETERANGAN",
  "RESI",
  "BARCODE",
  "TYPE BARANG",
  "STATUS REQUEST",
  "STATUS ASSET",
  "STATUS TERKIRIM",
] as const;

/** Lokasi stok kanonis per kondisi aset. */
export type KodeKondisi = "STOK-BARU" | "STOK-RETUR" | "STOK-UNREADY";

export interface ParsedShippingRow {
  /** Nomor baris asli di Excel (1-based) — dipakai untuk pesan peringatan. */
  rowNo: number;
  date: string;
  /** false bila kolom In Progress Date kosong (dipakai tanggal hari ini). */
  dateExplicit: boolean;
  ticket: string;
  branch: string;
  branchCode: string;
  itemName: string;
  /** Qty efektif baris ini (0 = baris lanjutan yang hanya membawa resi/keterangan). */
  qty: number;
  /** true bila kolom QTY memang diisi angka > 0 di file. */
  qtyExplicit: boolean;
  /** true bila kolom QTY diisi tapi tidak terbaca sebagai angka. */
  qtyUnreadable: boolean;
  hasBarcode: boolean;
  ket: string;
  resi: string;
  barcode: string;
  typeBarang: string;
  statusRequest: string;
  statusAset: string;
  terkirim: string;
  /** true bila NAMA BARANG kosong di file dan diwarisi dari baris atas
   * (merge vertikal Excel) karena baris ini membawa resi/barcode. */
  inheritedItemName?: boolean;
  /** Isi sel tanggal yang tidak bisa dibaca / tanggal mustahil (pratinjau). */
  dateInvalid?: string;
}

/** Baris file yang tidak bisa diproses, beserta alasannya (pratinjau). */
export interface DroppedShippingRow {
  rowNo: number;
  reason: string;
  resi: string;
  barcode: string;
}

export interface AggLine {
  /** Kunci barang yang dipakai pengelompokan (nama barang atau id barang). */
  itemKey: string;
  itemName: string;
  kodeKondisi: KodeKondisi;
  isPending: boolean;
  /** Jumlah unit final yang dipakai sistem. */
  qty: number;
  /** Sumber angka qty — ditampilkan di pratinjau supaya bisa dicek. */
  qtySource: "qty-kolom" | "barcode" | "jumlah-baris" | "alokasi";
  /** Bagian angka QTY file yang jatuh ke baris-baris ini (0 bila kolom QTY kosong). */
  qtyFile: number;
  /** Jumlah barcode/unit unik pada baris-baris ini (tiap barcode = 1 unit). */
  qtyBarcode: number;
  /** Jumlah baris data pada blok ini. */
  rowCount: number;
  /** Jumlah baris tanpa QTY & tanpa BARCODE (baris lanjutan blok ber-QTY). */
  blankQtyRows: number;
  rows: ParsedShippingRow[];
}

export interface ParsedSheet {
  headerIndex: number;
  rows: ParsedShippingRow[];
  /** Baris berisi data tapi tidak bisa diproses (nama barang kosong dsb). */
  droppedRows: DroppedShippingRow[];
  /** Kolom penting yang tidak ditemukan di header sheet. */
  missingColumns: string[];
}

// ---------------------------------------------------------------- util dasar

/**
 * Pecah sel yang menyimpan beberapa nilai (hasil agregasi upload, atau
 * file lapangan yang menulis banyak resi/barcode dalam satu sel dipisah
 * koma/titik koma — kode resi/barcode lapangan tidak mengandung koma).
 */
export const splitText = (v: string | null | undefined): string[] =>
  (v ?? "").split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);

/**
 * Gabungkan SEMUA resi unik dari beberapa baris file menjadi satu teks
 * multi-baris (format simpan yang sama seperti barcode). Satu blok barang
 * bisa punya banyak resi (tiap unit resi sendiri) — semuanya harus ikut
 * tersimpan, bukan hanya resi pertama (kasus tiket A2612020162, 15 Des 2026:
 * resi kedua hilang karena jalur kirim hanya mengambil resi pertama lalu
 * RPC menimpa kolom resi baris permintaan dengannya).
 */
export function joinResiText(values: (string | null | undefined)[]): string {
  const out: string[] = [];
  for (const v of values) {
    for (const r of splitText(v)) {
      if (!out.includes(r)) out.push(r);
    }
  }
  return out.join("\n");
}

export const toText = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  return String(v).trim();
};

/**
 * Normalisasi nama barang untuk pencocokan toleran — aturan yang sama dengan
 * pencarian di aplikasi: huruf besar/kecil, spasi, underscore, dan strip
 * dianggap sama. "MONITOR_PC_LG 19M38A" == "Monitor PC LG 19M38A".
 * Dipakai saat mencocokkan NAMA BARANG file upload dengan master barang.
 */
export function normalizeItemName(name: string): string {
  return name.toUpperCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Kode/nomor (resi, barcode, kode gerai) — angka besar tidak boleh jadi notasi ilmiah. */
export const toCode = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number") return Number.isInteger(v) ? v.toFixed(0) : String(v);
  return String(v).trim();
};

const pad2 = (n: number): string => String(n).padStart(2, "0");
const round3 = (n: number): number => Math.round(n * 1000) / 1000;
export const todayIso = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7, agu: 8, aug: 8,
  sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, des: 12,
};

const isoOf = (y: number, m: number, d: number): string | null => {
  if (!(y > 1900 && y < 2200) || !(m >= 1 && m <= 12) || !(d >= 1)) return null;
  // Tanggal mustahil (31/02, 29/02 tahun non-kabisat) ditolak di sini —
  // dulu lolos jadi "2026-02-31" dan menggagalkan satu grup penuh di
  // database (audit 15 Des 2026).
  const daysInMonth = new Date(y, m, 0).getDate();
  if (d > daysInMonth) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
};

const fullYear = (y: number): number => (y < 100 ? 2000 + y : y);

/** "14-Oct-26", "14/10/2026", "2026-10-14", "20261014" -> "YYYY-MM-DD". */
export function parseDateText(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return isoOf(Number(m[1]), Number(m[2]), Number(m[3]));
  m = t.match(/^(\d{8})$/);
  if (m) return isoOf(Number(t.slice(0, 4)), Number(t.slice(4, 6)), Number(t.slice(6, 8)));
  m = t.match(/^(\d{1,2})[-/.\s]+([A-Za-z]{3,})[-/.\s]+(\d{2,4})/);
  if (m) {
    const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mo) return isoOf(fullYear(Number(m[3])), mo, Number(m[1]));
  }
  m = t.match(/^([A-Za-z]{3,})\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) {
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mo) return isoOf(Number(m[3]), mo, Number(m[2]));
  }
  // Format Indonesia dd/mm/yyyy (hari dulu).
  m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (m) return isoOf(fullYear(Number(m[3])), Number(m[2]), Number(m[1]));
  return null;
}

/**
 * Tanggal dari sel Excel. PENTING: jangan pakai toISOString() — untuk pengguna
 * WIB (UTC+7) tanggal 14-10 lokal jadi 13-10 UTC sehingga request_date bergeser.
 */
/** Sama seperti parseSheetDate, tetapi null bila sel tanggalnya kosong/tidak valid. */
export function parseSheetDateOrNull(v: unknown, xlsx: XlsxLike): string | null {
  if (v instanceof Date && !isNaN(v.getTime())) {
    // BUG 6 Nov 2026: SheetJS (cellDates) mengubah serial tanggal tengah malam
    // menjadi Date beberapa detik SEBELUM tengah malam lokal — 23:59:56 hari
    // sebelumnya — karena acuan konversinya memakai offset zona waktu
    // historis 1899 (untuk WIB +06:42:04, bukan +07:00; selisih 4 detiknya
    // lolos karena getTimezoneOffset() dibulatkan ke menit). Tanpa koreksi,
    // tanggal pengiriman tercatat mundur 1 hari (file 6 Nov -> 5 Nov).
    // Sel tanggal pengiriman tidak punya jam, jadi geser +10 menit dulu:
    // 23:59:56 jadi 00:09:56 di hari yang benar, tanggal siang tidak berubah.
    const d = new Date(v.getTime() + 10 * 60 * 1000);
    return isoOf(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  if (typeof v === "number" && v > 20000 && v < 80000) {
    const d = xlsx.SSF.parse_date_code(v);
    if (d) return isoOf(d.y, d.m, d.d);
  }
  return parseDateText(toText(v));
}

export function parseSheetDate(v: unknown, fallback: string = todayIso(), xlsx: XlsxLike): string {
  return parseSheetDateOrNull(v, xlsx) ?? fallback;
}

/** Angka dari sel: 23 / "23" / "23 unit" / "1.234" (ribuan) / "23,5". */
export function parseNumberLike(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.replace(/[\s\u00a0]/g, "");
  if (!s) return null;
  // "1.234" (pemisah ribuan gaya Indonesia) harus dicek sebelum desimal.
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ""));
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (/^-?\d+(,\d+)?$/.test(s)) return Number(s.replace(",", "."));
  const m = s.match(/^-?\d+(?:[.,]\d+)?/);
  return m ? Number(m[0].replace(",", ".")) : null;
}

/**
 * Qty satu baris.
 * - angka > 0        -> dipakai (otoritatif)
 * - kosong + barcode -> 1
 * - kosong tanpa barcode -> 0 (baris lanjutan: hanya resi/keterangan)
 */
export function parseQtyCell(v: unknown, hasBarcode: boolean): { qty: number; explicit: boolean; unreadable: boolean } {
  const num = parseNumberLike(v);
  if (num !== null && num > 0) return { qty: round3(num), explicit: true, unreadable: false };
  // Angka 0 atau sel kosong diperlakukan sama: baris lanjutan (0) atau
  // 1 unit bila baris itu membawa BARCODE sendiri.
  if (num !== null) return { qty: hasBarcode ? 1 : 0, explicit: false, unreadable: false };
  const raw = toText(v);
  if (!raw) return { qty: hasBarcode ? 1 : 0, explicit: false, unreadable: false };
  return { qty: hasBarcode ? 1 : 0, explicit: false, unreadable: true };
}

// ---------------------------------------------------------------- baca sheet

export function findHeaderRow(aoa: unknown[][]): number {
  const idx = aoa.findIndex((r) => Array.isArray(r) && r.some((c) => toText(c).toUpperCase() === "NAMA BARANG"));
  return idx >= 0 ? idx : 0;
}

/** Apakah sheet ini berisi tabel dokumen pengiriman (punya kolom NAMA BARANG)? */
export function hasShippingHeader(aoa: unknown[][]): boolean {
  return aoa.some((r) => Array.isArray(r) && r.some((c) => toText(c).toUpperCase() === "NAMA BARANG"));
}

export interface SheetCandidate {
  name: string;
  rows: ParsedShippingRow[];
  droppedRows: DroppedShippingRow[];
  missingColumns: string[];
}

export interface WorkbookParse {
  /** Sheet yang berisi tabel pengiriman + minimal 1 baris data. */
  sheets: SheetCandidate[];
  /** Sheet lain (kosong / bukan tabel pengiriman). */
  skipped: { name: string; reason: string }[];
}

/**
 * Baca semua sheet di workbook dan kembalikan yang berisi data pengiriman.
 * Penting untuk file gabungan (mis. "DOKUMEN PENGIRIMAN 2026" yang punya satu
 * sheet per tanggal): sheet pertama belum tentu berisi data yang mau di-upload.
 */
export function parseWorkbook(wb: {
  SheetNames: string[];
  Sheets: Record<string, unknown>;
}, xlsx: XlsxLike): WorkbookParse {
  const sheets: SheetCandidate[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets?.[name];
    if (!ws) {
      skipped.push({ name, reason: "sheet kosong" });
      continue;
    }
    let aoa: unknown[][];
    try {
      aoa = xlsx.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "" });
    } catch {
      skipped.push({ name, reason: "gagal dibaca" });
      continue;
    }
    if (aoa.length < 2 || !hasShippingHeader(aoa)) {
      skipped.push({ name, reason: "bukan tabel pengiriman" });
      continue;
    }
    const parsedSheet = parseShippingSheet(aoa, xlsx);
    if (parsedSheet.rows.length === 0) {
      skipped.push({ name, reason: "tidak ada baris data" });
      continue;
    }
    sheets.push({ name, rows: parsedSheet.rows, droppedRows: parsedSheet.droppedRows, missingColumns: parsedSheet.missingColumns });
  }
  return { sheets, skipped };
}

export function parseShippingSheet(aoa: unknown[][], xlsx: XlsxLike): ParsedSheet {
  const headerIndex = findHeaderRow(aoa);
  // Header dinormalisasi (huruf besar, tanda baca dibuang, spasi dirapikan)
  // supaya varian lapangan dikenali: "STATUS ASET", "NO. TIKET", "TIKET",
  // "STATUS KIRIM", "JUMLAH", "NO RESI", dst. Dulu varian seperti itu
  // membuat kolomnya diam-diam tidak terbaca (audit 15 Des 2026).
  const normHeader = (h: string): string =>
    h.toUpperCase().replace(/[^A-Z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  const headers = (aoa[headerIndex] ?? []).map((c) => normHeader(toText(c)));
  const col = (...names: string[]): number => {
    for (const n of names) {
      const i = headers.indexOf(normHeader(n));
      if (i >= 0) return i;
    }
    return -1;
  };
  const cDate =
    col("IN PROGRESS DATE", "IN PROGRESS", "IN PROGRES", "TANGGAL", "TANGGAL KIRIM", "TANGGAL PENGIRIMAN", "TGL KIRIM", "TGL PENGIRIMAN") >= 0
      ? col("IN PROGRESS DATE", "IN PROGRESS", "IN PROGRES", "TANGGAL", "TANGGAL KIRIM", "TANGGAL PENGIRIMAN", "TGL KIRIM", "TGL PENGIRIMAN")
      : headers.findIndex((h) => h.startsWith("IN PROGRES"));
  const cTicket = col("NO TICKET", "NO TIKET", "TIKET", "TICKET", "NO TICKET REQUEST");
  const cBranch = col("CABANG/GERAI", "GERAI", "CABANG", "TUJUAN GERAI");
  const cBranchCode = col("KODE GERAI", "KODE CABANG");
  const cItem = col("NAMA BARANG", "BARANG", "ITEM");
  const cQty = col("QTY", "JUMLAH", "QTY KIRIM", "JUMLAH KIRIM");
  const cKet = col("KETERANGAN", "KET", "CATATAN", "SERIAL NUMBER", "SN");
  const cResi = col("RESI", "NO RESI", "NOMOR RESI");
  const cBarcode = col("BARCODE", "KODE BARCODE");
  const cType = col("TYPE BARANG", "TIPE BARANG", "JENIS BARANG", "TYPE REQUEST");
  const cStatusReq = col("STATUS REQUEST", "STATUS REQ");
  const cStatusAset = col("STATUS ASSET", "STATUS ASET", "KONDISI ASSET", "KONDISI ASET");
  const cTerkirim = col("STATUS TERKIRIM", "STATUS KIRIM", "STATUS PENGIRIMAN", "TERKIRIM");
  const missingColumns: string[] = [];
  if (cTicket < 0) missingColumns.push("NO TICKET");
  if (cBranch < 0) missingColumns.push("CABANG/GERAI");
  if (cQty < 0) missingColumns.push("QTY");
  if (cStatusAset < 0) missingColumns.push("STATUS ASSET");
  if (cTerkirim < 0) missingColumns.push("STATUS TERKIRIM");
  if (cDate < 0) missingColumns.push("TANGGAL");

  if (cItem < 0) {
    throw new Error("Kolom NAMA BARANG tidak ditemukan. Pakai template yang disediakan.");
  }

  const cell = (r: unknown[], c: number): unknown => (c >= 0 ? r[c] : "");
  const rows: ParsedShippingRow[] = [];
  const droppedRows: DroppedShippingRow[] = [];
  for (let i = headerIndex + 1; i < aoa.length; i++) {
    const r = aoa[i];
    if (!Array.isArray(r)) continue;
    let itemName = toText(cell(r, cItem));
    if (itemName.toUpperCase() === "NAMA BARANG") continue;
    const barcode = toCode(cell(r, cBarcode));
    const resi = toCode(cell(r, cResi));
    const prev = rows[rows.length - 1];
    let inheritedItemName = false;
    if (!itemName) {
      // Nama barang hasil merge vertikal Excel: hanya baris pertama blok
      // yang berisi, baris lanjutan kosong tapi membawa resi/barcode
      // sendiri. Dulu baris seperti ini dibuang diam-diam beserta
      // resi/barcode-nya (audit 15 Des 2026) — sekarang mewarisi nama
      // (dan tiket/gerai/status yang kosong) dari baris di atasnya.
      if (prev && (barcode || resi)) {
        itemName = prev.itemName;
        inheritedItemName = true;
      } else {
        const hasData = [cDate, cTicket, cBranch, cQty, cKet, cResi, cBarcode, cStatusReq, cStatusAset, cTerkirim]
          .some((c) => toText(cell(r, c)) !== "");
        if (hasData) {
          droppedRows.push({
            rowNo: i + 1,
            reason: "NAMA BARANG kosong dan baris tidak membawa resi/barcode untuk diwarisi dari baris atas",
            resi,
            barcode,
          });
        }
        continue;
      }
    }
    const qtyParsed = parseQtyCell(cell(r, cQty), Boolean(barcode));
    const tanggal = cDate >= 0 ? parseSheetDateOrNull(cell(r, cDate), xlsx) : null;
    const dateRaw = cDate >= 0 ? toText(cell(r, cDate)) : "";
    const ticket = toText(cell(r, cTicket)) || (inheritedItemName ? prev!.ticket : "");
    const branchRaw = toText(cell(r, cBranch));
    rows.push({
      rowNo: i + 1,
      date: tanggal ?? (inheritedItemName && prev!.dateExplicit ? prev!.date : todayIso()),
      dateExplicit: tanggal !== null || (inheritedItemName && prev!.dateExplicit),
      ticket,
      branch: branchRaw || (inheritedItemName ? prev!.branch : "TANPA GERAI"),
      branchCode: toCode(cell(r, cBranchCode)) || (inheritedItemName ? prev!.branchCode : ""),
      itemName,
      qty: qtyParsed.qty,
      qtyExplicit: qtyParsed.explicit,
      qtyUnreadable: qtyParsed.unreadable,
      hasBarcode: Boolean(barcode),
      ket: toText(cell(r, cKet)),
      resi,
      barcode,
      typeBarang: toText(cell(r, cType)) || (inheritedItemName ? prev!.typeBarang : ""),
      statusRequest: toText(cell(r, cStatusReq)) || (inheritedItemName ? prev!.statusRequest : ""),
      statusAset: toText(cell(r, cStatusAset)) || (inheritedItemName ? prev!.statusAset : ""),
      terkirim: toText(cell(r, cTerkirim)).toUpperCase() || (inheritedItemName ? prev!.terkirim : ""),
      ...(inheritedItemName ? { inheritedItemName: true } : {}),
      ...(dateRaw && tanggal === null ? { dateInvalid: dateRaw } : {}),
    });
  }
  return { headerIndex, rows, droppedRows, missingColumns };
}

// ---------------------------------------------------------------- agregasi

export function kondisiOf(statusAset: string | null | undefined): KodeKondisi {
  const s = toText(statusAset).toUpperCase();
  // Urutan sama dengan RPC kirim (UNREADY menang atas RETUR) supaya lokasi
  // yang dipilih klien tidak beda dengan lokasi yang dipotong RPC.
  // RUSAK/REPAIR = barang tidak siap pakai → UNREADY (dulu diam-diam BARU).
  if (s.includes("UNREADY") || s.includes("RUSAK") || s.includes("REPAIR")) return "STOK-UNREADY";
  if (s.includes("RETUR") || s.includes("RETURN")) return "STOK-RETUR";
  return "STOK-BARU";
}

/** Nilai STATUS ASSET yang dikenali sistem (kosong = dianggap ASSET BARU). */
export function isKnownStatusAset(statusAset: string | null | undefined): boolean {
  const s = toText(statusAset).toUpperCase();
  if (!s) return true;
  return ["BARU", "NEW", "RETUR", "RETURN", "UNREADY", "RUSAK", "REPAIR"].some((k) =>
    s.includes(k),
  );
}

const PENDING_TERKIRIM_MARKERS = [
  "PENDING",
  "BELUM",
  "MENUNGGU",
  "TUNDA",
  "PROSES",
  "ANTRE",
  "ANTRI",
  "WAITING",
  "HOLD",
];

const SHIPPED_TERKIRIM_MARKERS = [
  "TERKIRIM",
  "DIKIRIM",
  "SUDAH",
  "DONE",
  "SELESAI",
  "DELIVERED",
  "SHIPPED",
  "KIRIM",
];

/**
 * Apakah baris file berstatus belum terkirim (PENDING)?
 *
 * Dulu hanya nilai persis "PENDING" yang dianggap pending — "PENDING
 * SEBAGIAN" / "BELUM TERKIRIM" / "MENUNGGU" dianggap TERKIRIM sehingga
 * stok langsung terpotong (audit 15 Des 2026). Sekarang varian pending
 * dikenali, dan nilai tak dikenal yang tidak kosong diperlakukan PENDING
 * (aman: stok tidak terpotong) sambil diperingatkan di pratinjau lewat
 * collectStatusWarnings. Kosong tetap dianggap TERKIRIM (perilaku lama
 * file lapangan) tetapi juga diperingatkan.
 */
export function isPendingTerkirim(terkirim: string | null | undefined): boolean {
  const s = toText(terkirim).toUpperCase().replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return false;
  if (PENDING_TERKIRIM_MARKERS.some((k) => s.includes(k))) return true;
  if (SHIPPED_TERKIRIM_MARKERS.some((k) => s.includes(k))) return false;
  return true;
}

/** Nilai STATUS TERKIRIM yang dikenali sistem (kosong dikenali = TERKIRIM). */
export function isKnownTerkirimStatus(terkirim: string | null | undefined): boolean {
  const s = toText(terkirim).toUpperCase().replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return true;
  return (
    PENDING_TERKIRIM_MARKERS.some((k) => s.includes(k)) ||
    SHIPPED_TERKIRIM_MARKERS.some((k) => s.includes(k))
  );
}

export interface StatusWarnings {
  /** Nilai STATUS TERKIRIM tak dikenal (diperlakukan PENDING) + barisnya. */
  unknownTerkirim: { value: string; rowNos: number[] }[];
  /** Nilai STATUS ASSET tak dikenal (diperlakukan ASSET BARU) + barisnya. */
  unknownStatusAset: { value: string; rowNos: number[] }[];
  /** Baris STATUS TERKIRIM kosong (dianggap TERKIRIM). */
  emptyTerkirimRowNos: number[];
}

/** Kumpulkan nilai status file yang tidak dikenal supaya pratinjau bisa
 * menyebut nilai + barisnya — tidak ada lagi status yang diam-diam berubah. */
export function collectStatusWarnings(rows: ParsedShippingRow[]): StatusWarnings {
  const unknownTerkirim = new Map<string, number[]>();
  const unknownStatusAset = new Map<string, number[]>();
  const emptyTerkirimRowNos: number[] = [];
  for (const r of rows) {
    const t = toText(r.terkirim).toUpperCase();
    if (!t) emptyTerkirimRowNos.push(r.rowNo);
    else if (!isKnownTerkirimStatus(t)) {
      if (!unknownTerkirim.has(t)) unknownTerkirim.set(t, []);
      unknownTerkirim.get(t)!.push(r.rowNo);
    }
    const a = toText(r.statusAset).toUpperCase();
    if (a && !isKnownStatusAset(a)) {
      if (!unknownStatusAset.has(a)) unknownStatusAset.set(a, []);
      unknownStatusAset.get(a)!.push(r.rowNo);
    }
  }
  return {
    unknownTerkirim: [...unknownTerkirim.entries()].map(([value, rowNos]) => ({ value, rowNos })),
    unknownStatusAset: [...unknownStatusAset.entries()].map(([value, rowNos]) => ({ value, rowNos })),
    emptyTerkirimRowNos,
  };
}

/**
 * RPC ship_upload_groups menolak daftar grup kosong. Grup yang isinya
 * PENDING semua tidak punya grup kirim — RPC tidak boleh dipanggil,
 * baris pending-nya tetap harus masuk Sisa Belum Terkirim (audit 15 Des:
 * dulu grup seperti ini gagal total dan baris pending ikut ter-rollback).
 */
export function shouldCallShipRpc(deductStock: boolean, shipGroupCount: number): boolean {
  return deductStock && shipGroupCount > 0;
}

export interface ImportGroupOutcome {
  success: boolean;
  /** Ada baris yang benar-benar terkirim sebelum grup gagal. */
  shippedBeforeFail: boolean;
  merged: boolean;
  itemCount: number;
  totalQty: number;
  fulfilledRows: number;
  fulfilledQty: number;
  autoApprovedRows: number;
}

export interface ImportTotals {
  reqCount: number;
  mergedCount: number;
  itemCount: number;
  totalQty: number;
  fulfilledRows: number;
  fulfilledQty: number;
  autoApprovedRows: number;
}

/**
 * Total hasil impor yang jujur: grup gagal TIDAK dihitung sebagai berhasil
 * (dulu counter dinaikkan sebelum pengiriman dan tidak dikurangi saat
 * grup gagal/rollback). Pengecualian: pelunasan pending yang benar-benar
 * terkirim sebelum kegagalan tetap dihitung, karena barangnya memang
 * sudah dikirim dan tidak dibatalkan.
 */
export function summarizeImportGroups(groups: ImportGroupOutcome[]): ImportTotals {
  const totals: ImportTotals = {
    reqCount: 0, mergedCount: 0, itemCount: 0, totalQty: 0,
    fulfilledRows: 0, fulfilledQty: 0, autoApprovedRows: 0,
  };
  for (const g of groups) {
    if (g.success) {
      if (g.merged) totals.mergedCount++;
      else totals.reqCount++;
      totals.itemCount += g.itemCount;
      totals.totalQty = round3(totals.totalQty + g.totalQty);
      totals.fulfilledRows += g.fulfilledRows;
      totals.fulfilledQty = round3(totals.fulfilledQty + g.fulfilledQty);
      totals.autoApprovedRows += g.autoApprovedRows;
    } else if (g.shippedBeforeFail) {
      totals.fulfilledRows += g.fulfilledRows;
      totals.fulfilledQty = round3(totals.fulfilledQty + g.fulfilledQty);
    }
  }
  return totals;
}

export const asetLabelOf = (kode: KodeKondisi): string =>
  kode === "STOK-RETUR" ? "ASSET RETUR" : kode === "STOK-UNREADY" ? "ASSET UNREADY" : "ASSET BARU";

export function groupKeyOf(row: ParsedShippingRow): string {
  return row.ticket
    ? `${row.date}|${row.branch}|${row.ticket}`
    : `${row.date}|${row.branch}|ITEM:${row.itemName.toUpperCase()}`;
}

export interface ExistingRequestRef {
  id: string;
  ticket_no: string;
  branch_name: string;
  request_date: string;
  created_at: string;
}

/**
 * Pilih permintaan yang akan digabung saat upload: nomor tiket + gerai harus
 * sama (kapital/spasi tidak peduli). Bila tiket itu sudah ada beberapa kali
 * (hasil upload lama yang terpecah), yang terbaru — dibuat paling akhir —
 * yang dipakai, supaya barang baru menempel ke catatan tiket yang paling segar.
 */
export function pickMergeTarget(
  existing: ExistingRequestRef[],
  ticket: string,
  branch: string,
): ExistingRequestRef | null {
  const norm = (v: string): string => v.toUpperCase().replace(/\s+/g, " ").trim();
  const t = norm(ticket);
  const b = norm(branch);
  if (!t) return null;
  const matches = existing.filter(
    (r) => norm(r.ticket_no) === t && norm(r.branch_name) === b,
  );
  if (matches.length === 0) return null;
  matches.sort((a, b2) =>
    a.created_at < b2.created_at ? 1 : a.created_at > b2.created_at ? -1 : 0,
  );
  return matches[0];
}

/**
 * Gabungkan baris-baris satu permintaan (satu tiket/gerai/tanggal) menjadi baris item
 * (barang + kondisi aset + status terkirim).
 *
 * Cara file pengiriman diisi (terverifikasi pada file lapangan):
 *  - Satu blok barang = beberapa baris berurutan dengan nama barang sama.
 *  - Kolom QTY di-merge dan ditulis sekali di baris pertama blok = **total unit blok
 *    itu**, bukan qty baris tersebut (mis. QTY 23 untuk 23 baris KURSI TRAINING).
 *  - Umumnya 1 baris = 1 unit fisik (punya resi/SN sendiri), tetapi ada blok seperti
 *    "oSD Ezviz ... QTY 3" yang hanya ditulis 1 baris.
 *
 * Aturan qty: total blok = angka tertinggi antara QTY yang tertulis, jumlah
 * barcode/unit unik, dan jumlah baris; lalu dibagikan rata ke baris-baris blok
 * (tiap baris minimal 1 unit, sisanya ke baris awal). Hasil akhirnya dijumlahkan
 * per barang + kondisi aset + status terkirim.
 */
export interface RowAllocation {
  /** Unit yang dibebankan ke baris ini (hasil pembagian total blok). */
  qty: number;
  /** Bagian angka QTY file untuk baris ini (0 bila kolom QTY kosong). */
  fileShare: number;
}

/**
 * Tentukan unit per baris untuk seluruh baris satu permintaan.
 * Blok dimulai ketika nama barang berubah ATAU muncul angka QTY baru (satu angka
 * QTY hasil merge selalu memulai blok berikutnya, walau nama barangnya sama).
 */
export function allocateBlockUnits(
  rows: ParsedShippingRow[],
): Map<ParsedShippingRow, RowAllocation> {
  // Kondisi baris lanjutan harus sudah terpropagasi sebelum alokasi
  // (idempoten — aman dipanggil berulang).
  propagateBlockStatusAset(rows);
  const blocks: ParsedShippingRow[][] = [];
  for (const r of rows) {
    const last = blocks[blocks.length - 1];
    const continues =
      Boolean(last) &&
      !r.qtyExplicit &&
      normalizeItemName(last[0].itemName) === normalizeItemName(r.itemName);
    if (continues) last.push(r);
    else blocks.push([r]);
  }

  const alloc = new Map<ParsedShippingRow, RowAllocation>();
  for (const block of blocks) {
    const explicit = round3(block.reduce((s, r) => s + (r.qtyExplicit ? r.qty : 0), 0));
    const barcodes = new Set<string>();
    for (const r of block) for (const b of splitText(r.barcode)) barcodes.add(b);
    const n = block.length;
    // Total blok: angka QTY tertulis vs jumlah barcode vs jumlah baris
    // (tiap baris = 1 unit fisik, konvensi file lapangan). Pengecualian
    // qty desimal: angka tertulis dipercaya apa adanya — 2,5 dalam 2
    // baris tetap 2,5, bukan membengkak jadi 3 (audit 15 Des 2026).
    const explicitIsFractional = explicit > 0 && Math.abs(explicit - Math.round(explicit)) > 1e-9;
    const total = explicitIsFractional
      ? round3(Math.max(explicit, barcodes.size))
      : round3(Math.max(explicit, barcodes.size, n));

    // Basis per baris: 1 unit untuk baris yang membawa identitas fisik
    // (barcode/resi/keterangan SN) atau angka QTY. Baris lanjutan polos
    // tanpa identitas basisnya 0 — di blok campuran TERKIRIM/PENDING,
    // baris PENDING polos seperti itu tidak lagi mengarang qty pending
    // dan menyusutkan qty terkirim (audit 15 Des 2026).
    const hasIdentity = (r: ParsedShippingRow): boolean =>
      r.qtyExplicit || Boolean(r.barcode) || Boolean(r.resi) || Boolean(r.ket);
    const qtyOf = new Map<ParsedShippingRow, number>(
      block.map((r) => [r, hasIdentity(r) ? 1 : 0]),
    );
    let assigned = round3([...qtyOf.values()].reduce((s, q) => s + q, 0));
    if (assigned > total) {
      // Basis melebihi total (mis. qty desimal dengan banyak baris
      // beridentitas): kecilkan proporsional supaya jumlah = total.
      let acc = 0;
      block.forEach((r, i) => {
        const base = qtyOf.get(r) ?? 0;
        const q = i === n - 1 ? round3(total - acc) : round3((base / assigned) * total);
        qtyOf.set(r, q);
        acc = round3(acc + q);
      });
      assigned = total;
    }
    // Sisa total blok dibagikan ke baris ber-QTY eksplisit dulu (angka
    // QTY tertulis adalah total blok dan melekat pada status/kondisi
    // baris itu — blok campuran TERKIRIM/PENDING tidak menyusutkan qty
    // terkirim), lalu baris polos maks 1 per baris, terakhir rata.
    let remaining = round3(total - assigned);
    const give = (r: ParsedShippingRow, amount: number) => {
      const take = round3(Math.min(amount, remaining));
      if (take <= 0) return;
      qtyOf.set(r, round3((qtyOf.get(r) ?? 0) + take));
      remaining = round3(remaining - take);
    };
    for (const r of block) {
      if (remaining <= 0) break;
      if (r.qtyExplicit) give(r, remaining);
    }
    for (const r of block) {
      if (remaining <= 0) break;
      if (!hasIdentity(r)) give(r, 1);
    }
    if (remaining > 0) {
      let acc = 0;
      block.forEach((r, i) => {
        const share = i === n - 1 ? round3(remaining - acc) : round3(remaining / n);
        qtyOf.set(r, round3((qtyOf.get(r) ?? 0) + share));
        acc = round3(acc + share);
      });
    }

    // Bagian angka QTY file melekat pada baris yang membawanya.
    let assignedFile = 0;
    block.forEach((r, i) => {
      const fileShare =
        explicit <= 0
          ? 0
          : r.qtyExplicit
            ? round3(r.qty)
            : i === n - 1
              ? round3(explicit - assignedFile)
              : 0;
      if (r.qtyExplicit) assignedFile = round3(assignedFile + fileShare);
      alloc.set(r, { qty: qtyOf.get(r) ?? 0, fileShare });
    });
  }
  return alloc;
}

/**
 * Propagasi STATUS ASSET yang di-merge di sheet.
 *
 * Seperti kolom QTY, kolom STATUS ASSET umumnya ditulis sekali (sel merge) untuk
 * satu blok barang berurutan — baris-baris lanjutannya terbaca kosong ("").
 * Tanpa propagasi, baris lanjutan digolongkan `kondisiOf("")` = STOK-BARU
 * sehingga stok terpotong dari lokasi yang salah.
 *
 * Aturan: dalam satu blok berurutan (nama barang sama & tanpa angka QTY baru,
 * persis definisi blok di `allocateBlockUnits`), bila hanya ada SATU nilai
 * STATUS ASSET tak-kosong yang berbeda, baris kosong mewarisi nilai itu.
 * Blok yang memang berisi beberapa status eksplisit tidak diubah.
 */
export function propagateBlockStatusAset(rows: ParsedShippingRow[]): void {
  const sameItem = (a: ParsedShippingRow, b: ParsedShippingRow) =>
    normalizeItemName(a.itemName) === normalizeItemName(b.itemName);

  let start = 0;
  const flush = (end: number) => {
    const vals = new Set<string>();
    for (let i = start; i < end; i++) {
      const s = rows[i].statusAset;
      if (s !== "") vals.add(s);
    }
    if (vals.size === 1) {
      const v = [...vals][0];
      for (let i = start; i < end; i++) {
        if (rows[i].statusAset === "") rows[i].statusAset = v;
      }
    }
    start = end;
  };

  for (let i = 1; i <= rows.length; i++) {
    const cur = rows[i];
    const continues =
      cur !== undefined && !cur.qtyExplicit && sameItem(rows[i - 1], cur);
    if (!continues) flush(i);
  }
}

export function aggregateGroup(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string,
): AggLine[] {
  // STATUS ASSET yang di-merge per blok: baris lanjutan yang kosong mewarisi
  // nilai bloknya supaya tidak salah digolongkan sebagai STOK-BARU.
  propagateBlockStatusAset(rows);
  const alloc = allocateBlockUnits(rows);

  // Kumpulkan per barang + kondisi aset + status terkirim.
  const byKey = new Map<string, AggLine>();
  for (const r of rows) {
    const itemKey = itemKeyOf(r);
    const kodeKondisi = kondisiOf(r.statusAset);
    const isPending = isPendingTerkirim(r.terkirim);
    const key = `${itemKey}|${kodeKondisi}|${isPending ? "PENDING" : "TERKIRIM"}`;
    let line = byKey.get(key);
    if (!line) {
      line = {
        itemKey, itemName: r.itemName, kodeKondisi, isPending,
        qty: 0, qtySource: "qty-kolom", qtyFile: 0, qtyBarcode: 0, rowCount: 0,
        blankQtyRows: 0, rows: [],
      };
      byKey.set(key, line);
    }
    line.rows.push(r);
    const a = alloc.get(r);
    if (a) {
      line.qty += a.qty;
      line.qtyFile += a.fileShare;
    }
    if (!r.qtyExplicit && !r.hasBarcode) line.blankQtyRows++;
  }

  for (const line of byKey.values()) {
    line.qty = round3(line.qty);
    line.qtyFile = round3(line.qtyFile);
    const barcodes = new Set<string>();
    for (const r of line.rows) for (const b of splitText(r.barcode)) barcodes.add(b);
    line.rowCount = line.rows.length;
    line.qtyBarcode = barcodes.size;
    if (line.qtyFile === 0) {
      line.qtySource = "jumlah-baris";
    } else if (line.qty > line.qtyFile) {
      line.qtySource = line.qtyBarcode > line.qtyFile ? "barcode" : "alokasi";
    } else {
      line.qtySource = "qty-kolom";
    }
  }
  return [...byKey.values()];
}

/** Agregasi lintas grup (dipakai untuk pratinjau sebelum import). */
export function aggregateAll(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string = (r) => r.itemName.toUpperCase(),
): AggLine[] {
  return aggregateGroup(rows, itemKeyOf);
}

// ---------------------------------------------------------------- duplikat

export interface StoredItemRow {
  ticket_no: string;
  /**
   * Tanggal permintaan tersimpan. HANYA info — TIDAK dipakai sidik jari
   * duplikat (T-2): request_date bisa berubah saat merge upload berikutnya,
   * sehingga kunci yang memakai tanggal menjadi buta terhadap baris lama.
   */
  request_date: string;
  item_id: string;
  barcode: string | null;
  resi: string | null;
  qty_requested: number | string;
  /**
   * Status baris tersimpan. Opsional: pemanggil lama (mis. Edge Function
   * sync-sheets) tidak mengisinya — baris tanpa status dianggap SUDAH
   * terkirim (perilaku lama, aman).
   */
  item_status?: string | null;
  /**
   * Gerai pemilik baris tersimpan (requests.branch_name). Bila diisi,
   * sidik jari dedup sadar gerai: tiket+barang+resi sama di gerai lain
   * BUKAN duplikat. Pemanggil lama yang tidak mengisinya menghasilkan
   * kunci wildcard yang cocok dengan gerai apa pun (perilaku lama).
   */
  branch_name?: string | null;
  /**
   * Kondisi aset baris tersimpan. Bila diisi, dedup sadar kondisi
   * (BARU vs RETUR bukan duplikat). Kosong/null = wildcard.
   */
  status_aset?: string | null;
}

/** Status yang berarti baris masih menunggu kirim (belum terkirim). */
export const PENDING_STATUSES = ["pending_sebagian", "menunggu_stok"] as const;

export function isPendingStatus(status: string | null | undefined): boolean {
  return status != null && (PENDING_STATUSES as readonly string[]).includes(status);
}

export interface DupIndex {
  /** Sidik jari baris yang sudah terkirim. */
  counts: Map<string, number>;
  /** Sidik jari baris yang masih pending (belum terkirim). */
  pendingCounts: Map<string, number>;
}

/**
 * Sidik jari baris — SENGAJA tanpa tanggal (T-2, audit 10 Des 2026).
 *
 * Alasan: request_date permintaan lama DIUBAH ke tanggal file terbaru saat
 * merge (RequestUploadPage). Bila kunci memakai tanggal, urutan
 * "upload 5 Des → merge 7 Des → upload ulang file 5 Des" tidak menemukan
 * baris lama (tersimpan 7 Des, dicari 5 Des) → impor ganda, stok terpotong
 * 2x. Tiket + barang + barcode/resi sudah cukup spesifik: satu nomor tiket
 * = satu pengiriman, dan barcode/resi unik per unit.
 *
 * Audit 15 Des 2026: kunci kini juga sadar GERAI dan KONDISI aset bila
 * data tersimpan menyediakannya (tiket+barang+resi sama di gerai lain
 * atau kondisi BARU vs RETUR bukan duplikat). Segmen "*" = wildcard untuk
 * data lama/pemanggil lama yang tidak menyediakan gerai/kondisi, supaya
 * upload ulang file lama tetap terdeteksi duplikat (kompatibilitas).
 */
const normalizeBranch = (branch: string | null | undefined): string =>
  toText(branch).toUpperCase().replace(/\s+/g, " ").trim();

const dupKey = (
  ticket: string,
  itemKey: string,
  branchSeg: string,
  kondisiSeg: string,
  tag: string,
): string =>
  `${ticket.toUpperCase()}|${itemKey}|${branchSeg}|${kondisiSeg}|${tag}`;

const ANON = "ANON";
const WILDCARD = "*";

/** Kunci kandidat untuk baris file: persis dulu, lalu wildcard gerai/kondisi. */
function dupKeyCandidates(
  ticket: string,
  itemKey: string,
  branch: string,
  kondisi: KodeKondisi,
  tag: string,
): string[] {
  const b = normalizeBranch(branch) || WILDCARD;
  return [
    dupKey(ticket, itemKey, b, kondisi, tag),
    dupKey(ticket, itemKey, WILDCARD, kondisi, tag),
    dupKey(ticket, itemKey, b, WILDCARD, tag),
    dupKey(ticket, itemKey, WILDCARD, WILDCARD, tag),
  ];
}

/**
 * Kumpulkan "sidik jari" baris yang sudah pernah diimpor:
 * - BARCODE / RESI  -> slot per nilai sebesar qty baris dibagi jumlah
 *   nilai (satu resi untuk 2 unit = slot 2, bukan 1 — audit 15 Des:
 *   dulu upload ulang lolos sebagian). Baris lama bisa menyimpan banyak
 *   nilai dipisah baris baru karena hasil agregasi.
 * - tanpa keduanya  -> slot qty (baris anonim dibandingkan total qty).
 * - identitas tidak lengkap (qty lebih besar dari jumlah nilai barcode/
 *   resi, mis. data lama sebelum perbaikan resi 15 Des yang hanya
 *   menyimpan resi pertama dari 23 unit) -> slot ANON sisa qty sebagai
 *   cadangan, supaya upload ulang file yang sama tidak menggandakan
 *   unit yang resinya dulu hilang. Konsekuensi yang disadari: kiriman
 *   susulan sah pada tiket+barang+gerai+kondisi yang sama dengan resi
 *   baru bisa ikut terbuang sebesar sisa slot itu — barisnya tetap
 *   tampil di pratinjau sebagai dilewati beserta nama barangnya.
 * - barcode juga diindeks tanpa tiket (kunci tiket ""): barcode unit
 *   unik, jadi baris file tanpa NO TICKET yang barcode-nya sudah
 *   terkirim tetap terdeteksi duplikat.
 */
export function buildDupIndex(stored: StoredItemRow[]): DupIndex {
  const counts = new Map<string, number>();
  const pendingCounts = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, amount: number) =>
    map.set(key, round3((map.get(key) ?? 0) + amount));
  for (const s of stored) {
    // Baris pending dipisah: baris TERKIRIM yang melunasi pending BUKAN
    // duplikat (lihat filterDuplicateRows), sementara upload ulang file
    // PENDING yang sama tetap terbuang.
    const map = isPendingStatus(s.item_status) ? pendingCounts : counts;
    const ticket = toText(s.ticket_no);
    const branchSeg = normalizeBranch(s.branch_name) || WILDCARD;
    const kondisiSeg = toText(s.status_aset) ? kondisiOf(s.status_aset) : WILDCARD;
    const qtyRaw = parseNumberLike(s.qty_requested) ?? 1;
    const qty = qtyRaw > 0 ? qtyRaw : 1;
    const barcodes = splitText(s.barcode);
    const resis = splitText(s.resi);
    if (barcodes.length === 0 && resis.length === 0) {
      add(map, dupKey(ticket, s.item_id, branchSeg, kondisiSeg, ANON), qty);
      continue;
    }
    const bcSlot = barcodes.length > 0 ? Math.max(1, qty / barcodes.length) : 0;
    for (const b of barcodes) {
      add(map, dupKey(ticket, s.item_id, branchSeg, kondisiSeg, `BC:${b}`), bcSlot);
      // Indeks tanpa tiket khusus barcode (unit unik).
      if (ticket) add(map, dupKey("", s.item_id, branchSeg, kondisiSeg, `BC:${b}`), bcSlot);
    }
    const rsSlot = resis.length > 0 ? Math.max(1, qty / resis.length) : 0;
    for (const r of resis) add(map, dupKey(ticket, s.item_id, branchSeg, kondisiSeg, `RS:${r}`), rsSlot);
    const anonSisa = round3(qty - Math.max(barcodes.length, resis.length));
    if (anonSisa > 0) add(map, dupKey(ticket, s.item_id, branchSeg, kondisiSeg, ANON), anonSisa);
  }
  return { counts, pendingCounts };
}

export interface DupFilterResult {
  kept: ParsedShippingRow[];
  skipped: ParsedShippingRow[];
}

/** Buang baris yang identitasnya (tiket + barang + barcode/resi) sudah ada di sistem.
 *
 * Aturan per status (pelunasan pending, Nov 2026):
 * - Baris TERKIRIM hanya duplikat bila cocok dengan baris yang SUDAH terkirim.
 *   Cocok dengan baris PENDING berarti barang itu akhirnya dikirim — baris
 *   dipertahankan supaya import melunasi pending-nya (bukan dilewati).
 * - Baris PENDING duplikat bila cocok dengan baris terkirim ATAU pending
 *   (upload ulang file PENDING yang sama tetap terbuang).
 *
 * Amount tiap baris = alokasi bloknya (allocateBlockUnits), bukan qty
 * mentah: baris lanjutan blok QTY-merge anonim dulu dihitung 1 per baris
 * sehingga upload ulang blok 23 meloloskan 22 baris (audit 15 Des).
 * Tumpang tindih sebagian dipangkas: tersimpan 5, file 23 → yang masuk
 * hanya 18 (qty baris yang dipertahankan dikurangi sebesar slot yang
 * sudah ada; baris hasil pangkas ditandai qtyExplicit supaya agregasi
 * memakai angka pangkas itu).
 */
export function filterDuplicateRows(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string,
  index: DupIndex,
): DupFilterResult {
  // Alokasi per grup permintaan (tiket+gerai+tanggal) — blok tidak boleh
  // menyeberang batas grup, sama seperti import.
  const alloc = new Map<ParsedShippingRow, RowAllocation>();
  const byGroup = new Map<string, ParsedShippingRow[]>();
  for (const r of rows) {
    const k = groupKeyOf(r);
    if (!byGroup.has(k)) byGroup.set(k, []);
    byGroup.get(k)!.push(r);
  }
  for (const rs of byGroup.values()) {
    for (const [r, a] of allocateBlockUnits(rs)) alloc.set(r, a);
  }

  // Pemakaian slot dibedakan per status supaya baris TERKIRIM yang melunasi
  // pending tidak tertelan sebagai duplikat.
  const usedShipped = new Map<string, number>();
  const usedPending = new Map<string, number>();
  const EPS = 1e-9;
  /**
   * Coba konsumsi slot untuk kandidat kunci. Mengembalikan sisa amount
   * yang TIDAK tertutup slot (0 = duplikat penuh). Slot yang tersedia
   * selalu dikonsumsi sebesar yang ada (pangkas sebagian).
   */
  const consume = (
    candidates: string[],
    amount: number,
    newIsPending: boolean,
  ): number => {
    let remaining = amount;
    const pools: [Map<string, number>, Map<string, number>][] = newIsPending
      ? [[index.counts, usedShipped], [index.pendingCounts, usedPending]]
      : [[index.counts, usedShipped]];
    for (const [map, used] of pools) {
      for (const key of candidates) {
        if (remaining <= EPS) return 0;
        const have = map.get(key) ?? 0;
        const taken = used.get(key) ?? 0;
        const available = round3(have - taken);
        if (available <= EPS) continue;
        const take = Math.min(available, remaining);
        used.set(key, round3(taken + take));
        remaining = round3(remaining - take);
      }
    }
    return remaining;
  };

  const kept: ParsedShippingRow[] = [];
  const skipped: ParsedShippingRow[] = [];
  for (const r of rows) {
    const itemKey = itemKeyOf(r);
    if (!itemKey) {
      kept.push(r);
      continue;
    }
    const newIsPending = isPendingTerkirim(r.terkirim);
    const kondisi = kondisiOf(r.statusAset);
    const allocQty = alloc.get(r)?.qty ?? (r.qty > 0 ? r.qty : 0);
    const barcodes = splitText(r.barcode);
    const resis = splitText(r.resi);

    if (!r.ticket) {
      // Tanpa nomor tiket hanya barcode yang jadi identitas aman (unit
      // unik). Resi/anonim tanpa tiket tidak didedup — pratinjau
      // memperingatkan risiko dobelnya secara eksplisit.
      let duplicate = false;
      for (const b of barcodes) {
        const amount = allocQty > 0 ? Math.min(allocQty, 1) : 1;
        if (consume(dupKeyCandidates("", itemKey, r.branch, kondisi, `BC:${b}`), amount, newIsPending) <= EPS) {
          duplicate = true;
          break;
        }
      }
      (duplicate ? skipped : kept).push(r);
      continue;
    }

    // Amount identitas: baris lanjutan berqty alokasi 0 yang membawa
    // resi/barcode tetap mewakili 1 unit untuk pencocokan identitas.
    const identityAmount = allocQty > 0 ? allocQty : 1;
    let remaining: number | null = null;
    for (const b of barcodes) {
      remaining = consume(
        dupKeyCandidates(r.ticket, itemKey, r.branch, kondisi, `BC:${b}`),
        identityAmount,
        newIsPending,
      );
      if (remaining <= EPS) break;
    }
    if (remaining === null || remaining > EPS) {
      for (const s of resis) {
        remaining = consume(
          dupKeyCandidates(r.ticket, itemKey, r.branch, kondisi, `RS:${s}`),
          remaining ?? identityAmount,
          newIsPending,
        );
        if (remaining <= EPS) break;
      }
    }
    if (remaining === null) {
      // Baris anonim murni: amount = alokasi blok (bisa 0 untuk baris
      // lanjutan sub-blok yang qty-nya sudah diwakili baris lain).
      remaining = consume(
        dupKeyCandidates(r.ticket, itemKey, r.branch, kondisi, ANON),
        allocQty,
        newIsPending,
      );
    } else if (remaining > EPS && identityAmount - remaining <= EPS) {
      // Identitas sama sekali tidak dikenal: coba slot ANON cadangan
      // (identitas tersimpan tidak lengkap, mis. resi lama yang hilang)
      // sebelum menyatakan baris ini baru. Bila identitas sudah
      // mengonsumsi sebagian slot, ANON tidak ikut dipakai — slot
      // identitas itu sudah mewakili qty tersimpan, memakai ANON juga
      // akan memangkas qty baru secara dobel.
      remaining = consume(
        dupKeyCandidates(r.ticket, itemKey, r.branch, kondisi, ANON),
        remaining,
        newIsPending,
      );
    }

    if (remaining <= EPS) {
      skipped.push(r);
    } else {
      // Pangkas sebagian: qty yang masuk hanya sisa yang belum ada.
      if (remaining < allocQty - EPS) {
        r.qty = round3(remaining);
        r.qtyExplicit = true;
      }
      kept.push(r);
    }
  }
  return { kept, skipped };
}

// ---------------------------------------------------------------- rollback impor (T-1)

/**
 * Keputusan rollback bila satu grup tiket gagal di tengah impor dokumen.
 *
 * Aturan (T-1, audit 10 Des 2026): rollback HANYA boleh menghapus baris yang
 * BELUM dikirim. Baris yang sudah terkirim (transaksi OUT-nya sudah tercatat
 * dan stok sudah terpotong) TIDAK PERNAH dihapus — kalau dihapus, stok
 * berkurang tanpa baris permintaan yang menjelaskannya dan rekonsiliasi
 * Stok Awal + IN − OUT jadi tidak tertelusur.
 *
 * Dipakai halaman Upload Dokumen di catch per grup. Sejak RPC
 * ship_upload_groups (migrasi 20261210000004) bersifat atomik, satu grup
 * gagal berarti TIDAK ADA grup yang terkirim di pemanggilan itu
 * (shippedGroups = 0); tapi helper ini tetap jadi pengaman lapis kedua untuk
 * jalur tanpa potong stok dan untuk kegagalan SETELAH kirim berhasil
 * (mis. update status header gagal).
 */
export interface UploadRollbackInput {
  /** Grup ini gabung ke tiket lama (true) atau permintaan baru (false). */
  merged: boolean;
  /** Id permintaan grup ini (baru maupun gabungan). */
  requestId: string | null;
  /** Id baris request_items yang baru dimasukkan grup ini. */
  insertedItemIds: string[];
  /** Id baris (baru maupun pending lama) yang sudah terkirim di grup ini. */
  shippedItemIds: string[];
  /** Jumlah grup kirim yang sudah berhasil sebelum gagal. */
  shippedGroups: number;
}

export interface UploadRollbackDecision {
  /** Hapus header permintaan baru? Hanya bila TIDAK ADA yang terkirim. */
  deleteRequest: boolean;
  /** Id baris yang boleh dihapus: hanya yang belum terkirim. */
  deleteItemIds: string[];
  /** Catatan untuk hasil impor bila ada yang sudah terkirim (null bila tidak ada). */
  shippedNote: string | null;
}

export function decideUploadRollback(input: UploadRollbackInput): UploadRollbackDecision {
  const shipped = new Set(input.shippedItemIds);
  const anyShipped = input.shippedGroups > 0 || shipped.size > 0;
  if (anyShipped) {
    // Ada yang sudah terkirim: JANGAN hapus apa pun. Baris + permintaan
    // dipertahankan supaya transaksi OUT tetap tertelusur; operator
    // memeriksa tiket ini secara manual (pesan ada di shippedNote).
    return {
      deleteRequest: false,
      deleteItemIds: [],
      shippedNote:
        `${input.shippedGroups > 0 ? `${input.shippedGroups} grup sudah terkirim` : "sebagian baris sudah terkirim"}` +
        ` sebelum gagal — baris dipertahankan agar stok tetap tertelusur, cek tiket ini secara manual.`,
    };
  }
  if (!input.merged && input.requestId) {
    // Permintaan baru, belum ada yang terkirim: hapus header-nya saja
    // (baris ikut terhapus via cascade) seperti perilaku lama.
    return { deleteRequest: true, deleteItemIds: [], shippedNote: null };
  }
  if (input.merged && input.insertedItemIds.length > 0) {
    // Gabung ke tiket lama, belum ada yang terkirim: hanya baris baru
    // yang dihapus — permintaan lama beserta isinya tidak boleh hilang.
    return { deleteRequest: false, deleteItemIds: [...input.insertedItemIds], shippedNote: null };
  }
  return { deleteRequest: false, deleteItemIds: [], shippedNote: null };
}

// ---------------------------------------------------------------- pelunasan pending

/**
 * Baris request_items yang masih menunggu kirim (Sisa Belum Terkirim).
 * Dipakai untuk pelunasan otomatis: bila file upload berisi tiket + barang
 * yang sama dengan status TERKIRIM, baris pending ini dilunasi (bukan dibuat
 * baris baru), supaya tidak ada yang kelewat di Sisa Belum Terkirim.
 */
export interface PendingItem {
  id: string;
  request_id: string;
  request_date: string;
  ticket_no: string;
  branch_name: string;
  item_id: string;
  status_aset: string | null;
  qty_requested: number | string;
  qty_approved: number | string | null;
  qty_shipped: number | string;
  item_status: string;
  barcode: string | null;
  resi: string | null;
  /** Catatan baris — dipakai S-8 untuk menulis alasan persetujuan otomatis. */
  notes: string | null;
  created_at: string;
}

/**
 * Sisa yang masih pending pada satu baris — rumus yang sama dengan halaman
 * Sisa Belum Terkirim: dasar = qty_approved (atau qty_requested bila approved
 * NULL / untuk menunggu_stok), dikurangi qty_shipped.
 */
export function pendingSisaOf(p: PendingItem): number {
  const shipped = Number(p.qty_shipped ?? 0) || 0;
  const dasar =
    p.item_status === "menunggu_stok"
      ? Number(p.qty_requested ?? 0) || 0
      : p.qty_approved != null
        ? Number(p.qty_approved) || 0
        : Number(p.qty_requested ?? 0) || 0;
  return Math.max(0, round3(dasar - shipped));
}

export interface PendingFulfillment {
  /** Id baris pending yang dilunasi. */
  pendingId: string;
  /** Id permintaan pemilik baris pending (bisa beda dari permintaan gabungan). */
  pendingRequestId: string;
  /** Qty dari line yang dipakai melunasi baris ini. */
  fulfillQty: number;
  /** Sisa pending baris ini sesudah dilunasi (0 = lunas penuh). */
  pendingSisaAfter: number;
  /** Baris ini butuh disetujui dulu (menunggu_stok atau approved NULL). */
  needsApprove: boolean;
}

export interface LineFulfillmentPlan {
  /** Pelunasan per baris pending (urut FIFO — pending tertua dulu). */
  used: PendingFulfillment[];
  /** Qty line yang tersisa dan tetap jadi baris terkirim baru. */
  excessQty: number;
  /** Total sisa pending (barang + kondisi ini, tiket ini) sesudah line ini. */
  pendingRemainingAfter: number;
}

/**
 * Cocokkan satu AggLine TERKIRIM dengan baris-baris pending pada tiket yang sama.
 *
 * Cocok bila item sama + kondisi aset sama (STATUS ASSET file vs status_aset
 * baris pending, dinormalisasi dengan aturan yang sama). Pending tertua
 * dilunasi dulu (FIFO). Baris PENDING (isPending) tidak pernah dilunasi —
 * hanya baris TERKIRIM yang melunasi.
 */
export function matchPendingForLine(
  line: AggLine,
  pending: PendingItem[],
): LineFulfillmentPlan {
  const same = pending.filter(
    (p) => p.item_id === line.itemKey && kondisiOf(p.status_aset) === line.kodeKondisi,
  );
  const totalSisa = round3(same.reduce((s, p) => s + pendingSisaOf(p), 0));
  if (line.isPending || line.qty <= 0 || totalSisa <= 0) {
    return { used: [], excessQty: round3(line.qty), pendingRemainingAfter: totalSisa };
  }
  const candidates = same
    .map((p) => ({ p, sisa: pendingSisaOf(p) }))
    .filter((x) => x.sisa > 0)
    .sort((a, b) => (a.p.created_at < b.p.created_at ? -1 : a.p.created_at > b.p.created_at ? 1 : 0));
  let remaining = round3(line.qty);
  const used: PendingFulfillment[] = [];
  for (const { p, sisa } of candidates) {
    if (remaining <= 0) break;
    const fulfillQty = round3(Math.min(remaining, sisa));
    if (fulfillQty <= 0) continue;
    used.push({
      pendingId: p.id,
      pendingRequestId: p.request_id,
      fulfillQty,
      pendingSisaAfter: round3(sisa - fulfillQty),
      needsApprove: p.item_status === "menunggu_stok" || p.qty_approved == null,
    });
    remaining = round3(remaining - fulfillQty);
  }
  const fulfilled = round3(line.qty - remaining);
  return { used, excessQty: remaining, pendingRemainingAfter: round3(totalSisa - fulfilled) };
}

/**
 * S-8: pelunasan otomatis baris menunggu_stok disengaja — barangnya memang
 * sudah dikirim (file TERKIRIM cocok), jadi baris itu disetujui tanpa review
 * gudang terpisah. Perilaku dipertahankan, tapi alasannya ditulis ke catatan
 * baris supaya jejaknya jelas.
 */
export const AUTO_APPROVE_NOTE =
  "Disetujui otomatis oleh upload dokumen — barang sudah terkirim.";

/** Tambahkan catatan persetujuan otomatis ke catatan baris (tanpa dobel bila sudah ada). */
export function appendAutoApproveNote(existing: string | null | undefined): string {
  const cur = (existing ?? "").trim();
  if (cur.includes(AUTO_APPROVE_NOTE)) return cur;
  return cur ? `${cur}\n${AUTO_APPROVE_NOTE}` : AUTO_APPROVE_NOTE;
}

/** Satu baris rencana pelunasan untuk pratinjau (per tiket + barang + kondisi). */
export interface FulfillmentPlan {
  ticket: string;
  branch: string;
  itemName: string;
  kodeKondisi: KodeKondisi;
  fulfillQty: number;
  excessQty: number;
  pendingSisaAfter: number;
  needsApprove: boolean;
}

/** Baris dengan tiket + barang + barcode/resi sama di dalam satu file (indikasi dobel isi).
 * Kunci SENGAJA tanpa tanggal (alasan yang sama seperti dupKey, T-2): barcode/resi
 * yang sama dua kali dalam satu file adalah dobel apa pun tanggal barisnya. */
export function findDuplicateRowsInFile(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string,
): ParsedShippingRow[] {
  const seen = new Set<string>();
  const dups: ParsedShippingRow[] = [];
  for (const r of rows) {
    const itemKey = itemKeyOf(r);
    const id = r.barcode || r.resi;
    if (!r.ticket || !itemKey || !id) continue;
    const key = `${r.ticket.toUpperCase()}|${itemKey}|${id}`;
    if (seen.has(key)) dups.push(r);
    else seen.add(key);
  }
  return dups;
}

// ---------------------------------------------------------------- pilih sheet

export interface SheetLabel {
  /** Tanggal yang terbaca dari nama sheet (YYYY-MM-DD), null bila nama bukan tanggal. */
  date: string | null;
  /** true bila nama diawali "Copy of ". */
  isCopy: boolean;
}

/**
 * Baca nama sheet gaya "13 OKT" / "07 SEP" / "Copy of 14 OKT" / "04 JULI".
 * Tahun disimpulkan relatif terhadap tanggal acuan: bulan yang lebih besar dari
 * bulan berjalan dianggap tahun sebelumnya (file berjalan dari tengah tahun).
 */
export function parseSheetLabel(name: string, refDate: Date = new Date()): SheetLabel {
  const raw = toText(name);
  const isCopy = /^copy of\s+/i.test(raw);
  const clean = raw.replace(/^copy of\s+/i, "").replace(/\s+/g, " ").trim();
  const m = clean.match(/^(\d{1,2})\s*[-/.\s]?\s*([A-Za-z]{3,})/);
  if (!m) return { date: null, isCopy };
  const day = Number(m[1]);
  const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
  if (!mo) return { date: null, isCopy };
  let year = refDate.getFullYear();
  if (mo > refDate.getMonth() + 1) year -= 1;
  return { date: isoOf(year, mo, day), isCopy };
}

/**
 * Pilih sheet yang dipakai sistem: **sheet terbaru** (tanggal pada nama sheet).
 * - "Copy of ..." diabaikan bila ada sheet asli,
 * - saat tanggal sama, sheet dengan baris terbanyak menang,
 * - bila tidak ada nama sheet bertanggal: pakai sheet dengan baris terbanyak.
 */
/**
 * Isi tanggal untuk baris yang kolom tanggalnya kosong di file: pakai **tanggal dari nama
 * sheet** (mis. "15 OKT" → 2026-10-15), bukan tanggal hari ini.
 *
 * Alasan: baris tanpa tanggal harus selalu dapat tanggal yang sama walau sinkron dijalankan
 * berulang (tiap 15 menit) atau dijalankan besok. Kalau memakai "tanggal hari ini", baris yang
 * sama akan dianggap data baru esok hari → stok terpotong dua kali.
 */
export function applySheetDate<T extends { date: string; dateExplicit: boolean }>(
  rows: T[],
  sheetName: string,
  fallback: string = todayIso(),
): T[] {
  const sheetDate = parseSheetLabel(sheetName).date ?? fallback;
  return rows.map((r) => (r.dateExplicit ? r : { ...r, date: sheetDate }));
}

export function pickNewestSheet<T extends { name: string; rows: unknown[] }>(
  sheets: T[],
  refDate: Date = new Date(),
): T | null {
  const nonCopy = sheets.filter((s) => !parseSheetLabel(s.name, refDate).isCopy);
  const pool = nonCopy.length > 0 ? nonCopy : sheets;
  const dated = pool
    .map((s) => ({ s, label: parseSheetLabel(s.name, refDate) }))
    .filter((x) => x.label.date !== null);
  if (dated.length > 0) {
    dated.sort((a, b) => {
      if (a.label.date !== b.label.date) return a.label.date! < b.label.date! ? 1 : -1;
      return b.s.rows.length - a.s.rows.length;
    });
    return dated[0].s;
  }
  if (pool.length === 0) return null;
  return [...pool].sort((a, b) => b.rows.length - a.rows.length)[0];
}


/** Escape pola ilike PostgREST (%, _, \) untuk query tiket persis. */
export function escapeIlikePattern(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * Agregasi per grup (tanggal+gerai+tiket) persis seperti jalur import.
 * Pratinjau dulu mengagregasi semua baris sekaligus sehingga tiket yang
 * sama untuk dua gerai tampil tergabung padahal import memisahkannya
 * (audit 15 Des 2026).
 */
export function aggregateByGroup(
  rows: ParsedShippingRow[],
  itemKeyOf: (r: ParsedShippingRow) => string,
): { key: string; rows: ParsedShippingRow[]; lines: AggLine[] }[] {
  const groups = new Map<string, ParsedShippingRow[]>();
  for (const r of rows) {
    const k = groupKeyOf(r);
    const arr = groups.get(k);
    if (arr) arr.push(r);
    else groups.set(k, [r]);
  }
  return [...groups.entries()].map(([key, groupRows]) => ({
    key,
    rows: groupRows,
    lines: aggregateGroup(groupRows, itemKeyOf),
  }));
}

export interface PreviewPendingRow {
  id: string;
  ticket: string;
  itemId: string;
  kodeKondisi: KodeKondisi;
  sisa: number;
}

/**
 * Rencana pelunasan pending untuk pratinjau: pending dikonsumsi antar-grup
 * (grup berikutnya hanya melihat sisa setelah grup sebelumnya), sama
 * seperti import yang memuat ulang pending per grup. Dulu pratinjau
 * menghitung tiap grup terhadap pending penuh sehingga pelunasan tampil
 * dobel (audit 15 Des 2026).
 */
export function planPreviewFulfillment(
  groups: { ticket: string; lines: AggLine[] }[],
  pending: PreviewPendingRow[],
): { fulfilledRows: number; fulfilledQty: number } {
  const sisaById = new Map(pending.map((p) => [p.id, p.sisa]));
  let fulfilledRows = 0;
  let fulfilledQty = 0;
  for (const group of groups) {
    if (!group.ticket) continue;
    for (const line of group.lines) {
      if (line.isPending || line.qty <= 0) continue;
      let remaining = line.qty;
      for (const p of pending) {
        if (remaining <= 0) break;
        if (
          p.ticket.trim().toUpperCase() !== group.ticket.trim().toUpperCase() ||
          p.itemId !== line.itemKey ||
          p.kodeKondisi !== line.kodeKondisi
        ) {
          continue;
        }
        const sisa = sisaById.get(p.id) ?? 0;
        if (sisa <= 0) continue;
        const take = Math.min(sisa, remaining);
        sisaById.set(p.id, round3(sisa - take));
        remaining = round3(remaining - take);
        fulfilledRows++;
        fulfilledQty = round3(fulfilledQty + take);
      }
    }
  }
  return { fulfilledRows, fulfilledQty };
}


// ================================ index.ts ==================================
// =============================================================================
// Edge Function: sync-sheets
// Menarik dokumen pengiriman dari Google Sheet ke sistem TANPA upload manual.
//
// - Selalu memakai SHEET TERBARU (nama sheet bertanggal, mis. "14 OKT").
// - Qty mengikuti aturan template dokumen pengiriman (lihat shippingUpload.ts):
//   satu angka QTY yang di-merge = total satu blok barang, dibagi ke baris-barisnya.
// - STATUS ASSET menentukan stok yang dipotong:
//   ASSET BARU → STOK-BARU · ASSET RETUR/RETURN → STOK-RETUR · UNREADY → STOK-UNREADY.
// - Idempoten: baris yang sudah pernah masuk (tiket + barang + barcode/resi)
//   dilewati, jadi dijalankan tiap 15 menit pun aman.
//
// Aksi:
//   { action: "test"    }              -> cek file & sebutkan sheet terbaru
//   { action: "preview" }              -> ringkasan yang AKAN diimpor (tanpa tulis)
//   { action: "run"     }              -> import + potong stok + catat log
// Parameter opsional: source_id, spreadsheet_id, sheet_mode, sheet_name,
//                     deduct_stock, allow_negative, auto_create_items
// =============================================================================

const ALLOWED_ORIGIN = Deno.env.get("ALLOWED_ORIGIN") || "*";

const CORS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? SERVICE_KEY;
const LOKASI: KodeKondisi[] = ["STOK-BARU", "STOK-RETUR", "STOK-UNREADY"];

interface SourceConfig {
  id?: string;
  name?: string;
  spreadsheet_id: string;
  sheet_mode: "newest" | "named";
  sheet_name?: string | null;
  deduct_stock: boolean;
  allow_negative: boolean;
  auto_create_items: boolean;
}

interface FailLine { ticket: string; detail: string }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

function pesanError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]")
    .replace(/Stok tidak mencukupi \(item \[id\][^)]*\)/i, "Stok tidak mencukupi")
    .slice(0, 500);
}

/** Kumpulkan sidik jari baris yang sudah pernah diimpor (untuk idempotensi).
 *  Di-chunk supaya tidak terpotong batas 1.000 baris PostgREST maupun batas 200 tiket,
 *  dan ikut memuat baris tanpa nomor tiket (ticket_no IS NULL).
 *
 *  SENGAJA tanpa filter tanggal untuk permintaan bertiket (T-2): request_date
 *  permintaan lama berubah saat merge, jadi filter tanggal membuat baris lama
 *  tidak ketemu dan upload ulang lolos sebagai baris baru. Cabang tanpa tiket
 *  tetap memakai tanggal — tanpa tiket, tanggal satu-satunya penanda grup. */
async function loadStoredFingerprints(
  db: SupabaseClient,
  rows: ParsedShippingRow[],
): Promise<DupIndex> {
  const tickets = [...new Set(rows.map((r) => r.ticket).filter(Boolean))];
  const hasBlankTicket = rows.some((r) => !r.ticket);
  const dates = [...new Set(rows.map((r) => r.date).filter(Boolean))];
  if ((tickets.length === 0 && !hasBlankTicket) || dates.length === 0) return buildDupIndex([]);

  const reqById = new Map<string, { id: string; ticket_no: string | null; request_date: string; branch_name: string }>();

  // 1) Permintaan bertiket (chunk tiket 150, paginasi 1000) — tanpa filter
  // tanggal (T-2): sidik jari duplikat tidak memakai tanggal.
  for (let t = 0; t < tickets.length; t += 150) {
    const ticketChunk = tickets.slice(t, t + 150);
    for (let from = 0; ; from += 1000) {
      const { data: reqs, error } = await db
        .from("requests")
        .select("id, ticket_no, request_date, branch_name")
        .or(ticketChunk.map((t) => `ticket_no.ilike.${escapeIlikePattern(t)}`).join(","))
        .range(from, from + 999);
      if (error) throw new Error(`Gagal membaca permintaan lama: ${error.message}`);
      const list = (reqs ?? []) as { id: string; ticket_no: string | null; request_date: string; branch_name: string }[];
      for (const r of list) reqById.set(r.id, r);
      if (list.length < 1000) break;
    }
  }
  // 2) Permintaan tanpa tiket (ticket_no IS NULL) pada tanggal yang sama.
  if (hasBlankTicket) {
    for (let d = 0; d < dates.length; d += 50) {
      const dateChunk = dates.slice(d, d + 50);
      for (let from = 0; ; from += 1000) {
        const { data: reqs, error } = await db
          .from("requests")
          .select("id, ticket_no, request_date, branch_name")
          .is("ticket_no", null)
          .in("request_date", dateChunk)
          .range(from, from + 999);
        if (error) throw new Error(`Gagal membaca permintaan tanpa tiket: ${error.message}`);
        const list = (reqs ?? []) as { id: string; ticket_no: string | null; request_date: string; branch_name: string }[];
        for (const r of list) reqById.set(r.id, r);
        if (list.length < 1000) break;
      }
    }
  }

  if (reqById.size === 0) return buildDupIndex([]);

  const stored: StoredItemRow[] = [];
  const allIds = [...reqById.keys()];
  for (let i = 0; i < allIds.length; i += 100) {
    const ids = allIds.slice(i, i + 100);
    for (let from = 0; ; from += 1000) {
      const { data: items, error: itErr } = await db
        .from("request_items")
        .select("request_id, item_id, barcode, resi, qty_requested, item_status, status_aset")
        .in("request_id", ids)
        .range(from, from + 999);
      if (itErr) throw new Error(`Gagal membaca item lama: ${itErr.message}`);
      const list = (items ?? []) as {
        request_id: string; item_id: string; barcode: string | null; resi: string | null;
        qty_requested: number | string; item_status: string | null; status_aset: string | null;
      }[];
      for (const it of list) {
        const req = reqById.get(it.request_id);
        if (!req) continue;
        stored.push({
          ticket_no: req.ticket_no,
          request_date: req.request_date,
          item_id: it.item_id,
          barcode: it.barcode,
          resi: it.resi,
          qty_requested: it.qty_requested,
          item_status: it.item_status,
          branch_name: req.branch_name,
          status_aset: it.status_aset,
        });
      }
      if (list.length < 1000) break;
    }
  }
  return buildDupIndex(stored);
}

interface ImportResult {
  sheet: string;
  sheetDate: string | null;
  rowsTotal: number;
  rowsNew: number;
  rowsSkippedDup: number;
  rowsDupInFile: number;
  rowsTanpaMaster: number;
  requests: number;
  items: number;
  qty: number;
  failures: FailLine[];
  preview: { item: string; kondisi: string; qty: number; rows: number; aset: string }[];
  unmatched: string[];
}

/**
 * Proses inti: unduh → pilih sheet terbaru → cocokkan barang → buang duplikat →
 * (bila bukan dryRun) buat permintaan + potong stok.
 */
async function syncSource(
  db: SupabaseClient,
  cfg: SourceConfig,
  opts: { dryRun: boolean; actorId: string | null; triggeredBy: "cron" | "manual" },
): Promise<ImportResult> {
  // Kunci sinkronisasi berbasis PostgreSQL advisory lock agar klik ganda /
  // overlap cron + manual tidak pernah memproses spreadsheet yang sama bersamaan.
  const lockKey = `sheet-sync:${cfg.id ?? cfg.spreadsheet_id}`;
  let lockAcquired = false;
  if (!opts.dryRun) {
    const { data: locked, error: lockErr } = await db.rpc("try_lock_sheet_sync", {
      p_lock_key: lockKey,
    });
    if (!lockErr) {
      if (locked === false) {
        throw new Error("Sinkronisasi untuk sumber ini sedang berjalan. Tunggu beberapa detik lalu coba lagi.");
      }
      lockAcquired = locked === true;
    }
  }

  try {
  const wb = await downloadWorkbook(cfg.spreadsheet_id);
  const parsed = parseWorkbook(wb, XLSX);
  if (parsed.sheets.length === 0) {
    throw new Error("Tidak ada sheet berisi tabel pengiriman (kolom NAMA BARANG) di file itu.");
  }

  let dipakai = pickNewestSheet(parsed.sheets) ?? parsed.sheets[0];
  if (cfg.sheet_mode === "named" && cfg.sheet_name) {
    const nama = cfg.sheet_name.trim().toUpperCase();
    const dicari = parsed.sheets.find((s) => s.name.trim().toUpperCase() === nama);
    if (!dicari) {
      throw new Error(
        `Sheet "${cfg.sheet_name}" tidak ditemukan. Sheet yang ada: ${parsed.sheets.map((s) => s.name).join(", ")}.`,
      );
    }
    dipakai = dicari;
  }
  // Baris tanpa tanggal memakai tanggal sheet (bukan tanggal hari ini) supaya sinkron
  // berulang di hari berbeda tidak menganggapnya data baru (stok terpotong dua kali).
  const semuaBaris = applySheetDate(dipakai.rows, dipakai.name);

  // Cocokkan nama barang dengan master (paginasi agar aman di atas 1.000 SKU).
  const byName = new Map<string, string>();
  for (let from = 0; ; from += 1000) {
    const { data: items, error: itemsErr } = await db
      .from("inventory_items")
      .select("id, name")
      .eq("is_active", true)
      .range(from, from + 999);
    if (itemsErr) throw new Error(`Gagal membaca master barang: ${itemsErr.message}`);
    const list = (items ?? []) as { id: string; name: string }[];
    for (const it of list) byName.set(it.name.trim().toUpperCase(), it.id);
    if (list.length < 1000) break;
  }

  const unmatchedAll = [
    ...new Set(semuaBaris.filter((r) => !byName.has(r.itemName.toUpperCase())).map((r) => r.itemName)),
  ];
  // Barang nonaktif tidak dibuat ulang otomatis (tabrakan nama unik).
  const inactiveNames = new Set<string>();
  if (unmatchedAll.length > 0) {
    for (let from = 0; ; from += 1000) {
      const { data: items, error: itemsErr } = await db
        .from("inventory_items")
        .select("name")
        .eq("is_active", false)
        .range(from, from + 999);
      if (itemsErr) throw new Error(`Gagal membaca master barang nonaktif: ${itemsErr.message}`);
      const list = (items ?? []) as { name: string }[];
      for (const it of list) inactiveNames.add(it.name.trim().toUpperCase());
      if (list.length < 1000) break;
    }
  }
  const inactiveUnmatched = unmatchedAll.filter((n) => inactiveNames.has(n.trim().toUpperCase()));
  if (inactiveUnmatched.length > 0 && !opts.dryRun) {
    throw new Error(
      `${inactiveUnmatched.length} nama barang ADA di master tapi NONAKTIF: ${inactiveUnmatched.slice(0, 5).join(", ")}. ` +
        "Aktifkan dulu barangnya di Master Barang atau betulkan nama di sheet.",
    );
  }
  const unmatched = unmatchedAll.filter((n) => !inactiveNames.has(n.trim().toUpperCase()));
  if (cfg.auto_create_items && unmatched.length > 0 && !opts.dryRun) {
    const { data: units } = await db.from("units").select("id, code").limit(50);
    const pcs =
      ((units ?? []) as { id: string; code: string }[]).find((u) => u.code.toUpperCase() === "PCS") ??
      (units?.[0] as { id: string } | undefined);
    if (!pcs) throw new Error("Tabel satuan kosong — hubungi Super Admin.");
    const stamp = Date.now().toString(36).toUpperCase();
    const { data: created, error } = await db
      .from("inventory_items")
      .insert(
        unmatched.map((n, i) => ({
          sku: `SYNC-${stamp}-${i}`,
          name: n,
          unit_id: pcs.id,
          is_active: true,
        })),
      )
      .select("id, name");
    if (error) throw new Error(`Gagal membuat barang baru: ${error.message}`);
    for (const c of (created ?? []) as { id: string; name: string }[]) {
      byName.set(c.name.trim().toUpperCase(), c.id);
    }
  } else if (unmatched.length > 0 && !cfg.auto_create_items && !opts.dryRun) {
    // Saat pratinjau kita tetap lanjut supaya daftar barang baru bisa dilihat.
    throw new Error(
      `${unmatched.length} nama barang belum ada di master (contoh: ${unmatched.slice(0, 5).join(", ")}). ` +
        'Tambahkan di Master Barang atau aktifkan "Buat barang baru otomatis" lalu jalankan lagi.',
    );
  }

  // Baris yang barangnya belum ada di master tidak bisa diproses (kecuali auto-create).
  const rows = semuaBaris.filter((r) => byName.has(r.itemName.toUpperCase()));
  const rowsTanpaMaster = semuaBaris.length - rows.length;

  // Buang baris yang sudah pernah masuk (idempoten).
  const keyOf = (r: ParsedShippingRow): string => byName.get(r.itemName.toUpperCase()) ?? "";
  const index = await loadStoredFingerprints(db, rows);
  const { kept, skipped } = filterDuplicateRows(rows, keyOf, index);
  const dupInFile = findDuplicateRowsInFile(kept, keyOf);

  // Lokasi stok per kondisi.
  const locByKondisi = new Map<KodeKondisi, string>();
  if (cfg.deduct_stock) {
    const { data: locs } = await db.from("locations").select("id, code").in("code", LOKASI);
    for (const l of ((locs ?? []) as { id: string; code: string }[])) {
      locByKondisi.set(l.code as KodeKondisi, l.id);
    }
    if (!locByKondisi.has("STOK-BARU")) throw new Error("Lokasi STOK-BARU belum ada di database.");
  }

  // Kelompokkan per permintaan (tanggal + gerai + tiket).
  const groups = new Map<string, ParsedShippingRow[]>();
  for (const r of kept) {
    const k = groupKeyOf(r);
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }

  const result: ImportResult = {
    sheet: dipakai.name,
    sheetDate: parseSheetLabel(dipakai.name).date,
    rowsTotal: semuaBaris.length,
    rowsNew: kept.length,
    rowsSkippedDup: skipped.length,
    rowsDupInFile: dupInFile.length,
    rowsTanpaMaster,
    requests: 0,
    items: 0,
    qty: 0,
    failures: [],
    preview: [],
    unmatched,
  };

  let n = 0;
  for (const rs of groups.values()) {
    n++;
    const first = rs[0];
    const ticket = first.ticket || null;
    const lines = aggregateGroup(rs, keyOf);
    for (const l of lines) {
      result.preview.push({
        item: l.itemName,
        kondisi: l.kodeKondisi,
        qty: l.qty,
        rows: l.rowCount,
        aset: l.rows[0]?.statusAset || "",
      });
    }
    const groupQty = lines.reduce((s, l) => s + l.qty, 0);
    if (opts.dryRun) {
      result.qty += groupQty;
      result.items += lines.length;
      continue;
    }

    let reqId: string | null = null;
    try {
      const hasPending = lines.some((l) => l.isPending);
      const { data: req, error: reqErr } = await db
        .from("requests")
        .insert({
          ticket_no: ticket ?? `UPL-${first.date}-${n}`,
          request_date: first.date,
          branch_name: first.branch,
          branch_code: first.branchCode || null,
          status: "disetujui",
          notes: `Sinkron Google Sheet otomatis (${dipakai.name}).`,
          requested_by: opts.actorId,
          reviewed_by: opts.actorId,
          reviewed_at: new Date().toISOString(),
        })
        .select("id")
        .single();
      if (reqErr) throw new Error(reqErr.message);
      reqId = req.id as string;

      const planned = lines.map((line: AggLine) => ({
        line,
        id: crypto.randomUUID(),
      }));
      const payload = planned.map(({ line, id }) => ({
        id,
        request_id: reqId,
        item_id: line.itemKey,
        qty_requested: line.qty,
        qty_approved: line.qty,
        qty_shipped: 0,
        barcode: [...new Set(line.rows.map((x) => x.barcode).filter(Boolean))].join("\n") || null,
        item_type: line.rows[0]?.typeBarang || null,
        status_aset: line.rows[0]?.statusAset ? asetLabelOf(line.kodeKondisi) : null,
        resi: joinResiText(line.rows.map((x) => x.resi)) || null,
        item_status: line.isPending ? "pending_sebagian" : "disetujui",
        notes: [...new Set(
          line.rows.map((x) =>
            [x.ket && `Ket: ${x.ket}`, x.statusRequest && `Status request: ${x.statusRequest}`]
              .filter(Boolean)
              .join(" | "),
          ),
        )].filter(Boolean).join("\n") || null,
      }));
      const { error: insErr } = await db.from("request_items").insert(payload);
      if (insErr) throw new Error(insErr.message);

      if (cfg.deduct_stock) {
        const perKondisi = new Map<KodeKondisi, { request_item_id: string; qty: number; resi: string }[]>();
        for (const { line, id } of planned) {
          if (line.isPending) continue;
          const list = perKondisi.get(line.kodeKondisi) ?? [];
          list.push({
            request_item_id: id,
            qty: line.qty,
            // SEMUA resi blok ikut (bukan hanya yang pertama): RPC kirim
            // menimpa kolom resi baris dengan resi jalur kirim ini.
            resi: joinResiText(line.rows.map((x) => x.resi)),
          });
          perKondisi.set(line.kodeKondisi, list);
        }
        for (const [kode, plines] of perKondisi) {
          const locId = locByKondisi.get(kode);
          if (!locId) throw new Error(`Lokasi ${kode} belum ada di database.`);
          const { error: shipErr } = await db.rpc("sync_ship_request_items", {
            p_request_id: reqId,
            p_location_id: locId,
            p_lines: plines,
            p_notes: `Sinkron Google Sheet ${ticket ?? ""} (${kode}) — sheet ${dipakai.name}`.trim(),
            p_allow_negative: cfg.allow_negative,
          });
          if (shipErr) throw new Error(`Gagal kirim ${ticket ?? "tanpa tiket"} [${kode}]: ${shipErr.message}`);
        }
        if (hasPending) {
          await db.from("requests").update({ status: "disetujui_sebagian" }).eq("id", reqId);
        }
      } else {
        for (const { line, id } of planned) {
          await db
            .from("request_items")
            .update({
              qty_shipped: line.isPending ? 0 : line.qty,
              item_status: line.isPending ? "pending_sebagian" : "terkirim",
            })
            .eq("id", id);
        }
        await db
          .from("requests")
          .update({ status: hasPending ? "disetujui_sebagian" : "selesai" })
          .eq("id", reqId);
      }
      // Counter hanya naik setelah grup benar-benar berhasil.
      result.requests++;
      result.items += lines.length;
      result.qty += groupQty;
    } catch (e) {
      if (reqId) await db.from("requests").delete().eq("id", reqId);
      result.failures.push({ ticket: ticket ?? `grup ${n}`, detail: pesanError(e) });
    }
  }

  if (!opts.dryRun && cfg.id) {
    const status = result.failures.length === 0 ? "sukses" : result.requests > 0 ? "sebagian" : "gagal";
    await db
      .from("sheet_sync_sources")
      .update({
        last_sheet: dipakai.name,
        last_run_at: new Date().toISOString(),
        last_status: status,
        last_message:
          `Sheet ${dipakai.name}: ${result.requests} permintaan, ${result.items} baris, ` +
          `${result.qty} unit` + (result.failures.length ? `, ${result.failures.length} gagal` : ""),
        last_requests: result.requests,
        last_items: result.items,
        last_qty: result.qty,
      })
      .eq("id", cfg.id);
  }
  return result;
  } finally {
    if (lockAcquired) {
      await db.rpc("unlock_sheet_sync", { p_lock_key: lockKey });
    }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const action = (body.action as string) ?? "run";
    const dryRun = action === "preview" || action === "test";
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const isService = token === SERVICE_KEY;

    const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

    // R-6 (audit 10 Des 2026): cek permission SEBELUM membaca konfigurasi
    // sumber. Sebelumnya source_id yang tidak ada membalas 404 sedangkan
    // yang ada membalas 403 untuk pemanggil tak berizin — oracle untuk
    // menebak keberadaan sumber. Sekarang anon/user tak berizin selalu
    // menerima 403 yang sama, apa pun isi body-nya. Service role (cron)
    // melewati cek ini seperti sebelumnya.
    let actorId: string | null = null;
    if (!isService) {
      const userClient = createClient(SUPABASE_URL, ANON_KEY, {
        global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
        auth: { persistSession: false },
      });
      const { data: userData } = await userClient.auth.getUser();
      actorId = userData?.user?.id ?? null;
      const { data: boleh } = await userClient.rpc("has_permission", { p_code: "settings.manage" });
      const { data: superAdmin } = await userClient.rpc("is_super_admin");
      if (!boleh && !superAdmin) {
        return json({ error: "Hanya Super Admin (settings.manage) yang bisa menjalankan sinkronisasi." }, 403);
      }
    }

    // Sumber konfigurasi: dari tabel (source_id) atau parameter langsung.
    let cfg: SourceConfig | null = null;

    if (typeof body.source_id === "string" && body.source_id) {
      const { data, error } = await db
        .from("sheet_sync_sources")
        .select("*")
        .eq("id", body.source_id)
        .maybeSingle();
      if (error) throw new Error(`Gagal membaca konfigurasi: ${error.message}`);
      if (!data) return json({ error: "Sumber sinkronisasi tidak ditemukan." }, 404);
      cfg = {
        id: data.id,
        name: data.name,
        spreadsheet_id: data.spreadsheet_id,
        sheet_mode: data.sheet_mode,
        sheet_name: data.sheet_name,
        deduct_stock: data.deduct_stock,
        allow_negative: data.allow_negative,
        auto_create_items: data.auto_create_items,
      };
    } else if (typeof body.spreadsheet_id === "string" && body.spreadsheet_id) {
      const id = extractSpreadsheetId(body.spreadsheet_id);
      if (!id) return json({ error: "Link/ID Google Sheet tidak valid." }, 400);
      cfg = {
        spreadsheet_id: id,
        sheet_mode: (body.sheet_mode as "newest" | "named") ?? "newest",
        sheet_name: (body.sheet_name as string) ?? null,
        deduct_stock: body.deduct_stock !== false,
        allow_negative: body.allow_negative !== false,
        auto_create_items: body.auto_create_items === true,
      };
    }

    if (!cfg) {
      // Tanpa parameter: jalankan semua sumber aktif (dipakai cron).
      if (!isService) return json({ error: "Hanya service role (cron) yang bisa menjalankan semua sumber." }, 403);
      const { data: sources, error } = await db
        .from("sheet_sync_sources")
        .select("*")
        .eq("is_active", true);
      if (error) throw new Error(error.message);
      const hasil: unknown[] = [];
      for (const s of sources ?? []) {
        const runId = await startRun(db, s.id, "cron");
        try {
          const res = await syncSource(
            db,
            {
              id: s.id,
              name: s.name,
              spreadsheet_id: s.spreadsheet_id,
              sheet_mode: s.sheet_mode,
              sheet_name: s.sheet_name,
              deduct_stock: s.deduct_stock,
              allow_negative: s.allow_negative,
              auto_create_items: s.auto_create_items,
            },
            { dryRun: false, actorId: null, triggeredBy: "cron" },
          );
          await finishRun(db, runId, res, "cron");
          hasil.push({ source: s.name, ...res });
        } catch (e) {
          const msg = pesanError(e);
          await db
            .from("sheet_sync_runs")
            .update({ status: "gagal", finished_at: new Date().toISOString(), message: msg })
            .eq("id", runId);
          await db
            .from("sheet_sync_sources")
            .update({ last_run_at: new Date().toISOString(), last_status: "gagal", last_message: msg })
            .eq("id", s.id);
          hasil.push({ source: s.name, error: msg });
        }
      }
      return json({ ok: true, sources: (sources ?? []).length, hasil });
    }

    if (action === "test") {
      const wb = await downloadWorkbook(cfg.spreadsheet_id);
      const parsed = parseWorkbook(wb, XLSX);
      const terbaru = pickNewestSheet(parsed.sheets);
      return json({
        ok: true,
        fileId: cfg.spreadsheet_id,
        sheetsDenganData: parsed.sheets.length,
        totalSheets: parsed.sheets.length + parsed.skipped.length,
        sheetTerbaru: terbaru?.name ?? null,
        sheetTerbaruTanggal: terbaru ? parseSheetLabel(terbaru.name).date : null,
        barisSheetTerbaru: terbaru?.rows.length ?? 0,
        contohSheet: parsed.sheets.slice(-5).map((s) => ({ name: s.name, rows: s.rows.length })),
      });
    }

    const runId = dryRun ? null : await startRun(db, cfg.id ?? null, isService ? "cron" : "manual");
    try {
      const res = await syncSource(db, cfg, {
        dryRun,
        actorId,
        triggeredBy: isService ? "cron" : "manual",
      });
      if (runId) await finishRun(db, runId, res, "manual");
      return json({ ok: res.failures.length === 0, dryRun, ...res });
    } catch (e) {
      const msg = pesanError(e);
      if (runId) {
        await db
          .from("sheet_sync_runs")
          .update({ status: "gagal", finished_at: new Date().toISOString(), message: msg })
          .eq("id", runId);
      }
      if (cfg.id) {
        await db
          .from("sheet_sync_sources")
          .update({ last_run_at: new Date().toISOString(), last_status: "gagal", last_message: msg })
          .eq("id", cfg.id);
      }
      return json({ error: msg }, 400);
    }
  } catch (e) {
    return json({ error: pesanError(e) }, 400);
  }
});

async function startRun(
  db: SupabaseClient,
  sourceId: string | null,
  _triggeredBy: "cron" | "manual",
): Promise<string | null> {
  if (!sourceId) return null;
  const { data } = await db
    .from("sheet_sync_runs")
    .insert({ source_id: sourceId, status: "jalan", triggered_by: _triggeredBy })
    .select("id")
    .single();
  return (data?.id as string) ?? null;
}

async function finishRun(
  db: SupabaseClient,
  runId: string | null,
  res: ImportResult,
  triggeredBy: "cron" | "manual",
): Promise<void> {
  if (!runId) return;
  const status = res.failures.length === 0 ? "sukses" : res.requests > 0 ? "sebagian" : "gagal";
  await db
    .from("sheet_sync_runs")
    .update({
      status,
      finished_at: new Date().toISOString(),
      sheet_name: res.sheet,
      requests_created: res.requests,
      items_created: res.items,
      qty_imported: res.qty,
      rows_skipped_dup: res.rowsSkippedDup,
      message:
        `${res.rowsNew}/${res.rowsTotal} baris baru` +
        (res.rowsSkippedDup ? `, ${res.rowsSkippedDup} duplikat dilewati` : "") +
        (res.failures.length ? `, ${res.failures.length} gagal` : ""),
      detail: { failures: res.failures.slice(0, 20), preview: res.preview.slice(0, 50), triggeredBy },
    })
    .eq("id", runId);
}

// Dipakai test lokal (npm run test) agar logika bisa diuji tanpa Deno.
export { syncSource };
```
<!-- COPAS SELESAI (BLOK B) -->

---
---

# 🟨 BLOK C — untuk LANGKAH 4 (Supabase → SQL Editor)

**Cara:** Supabase → SQL Editor → New query → copas di bawah ini → **ganti 2 tulisan dulu** → Run.

Ganti ini dulu sebelum Run:

| Tulisan | Diganti dengan | Lihat di |
|---|---|---|
| `<PROJECT-REF>` | Reference ID project | Project Settings → General → Reference ID |
| `<SERVICE-ROLE-KEY>` | kunci service_role | Project Settings → API Keys → service_role (tulisan *secret*) |

> ⚠️ Kunci itu rahasia — jangan kirim ke siapa pun. Cukup paste di kolomnya, jangan simpan di chat/WA.

<!-- COPAS MULAI (BLOK C) -->
```sql
-- =============================================================================
-- JADWAL SINKRON OTOMATIS TIAP 15 MENIT (pg_cron) — 1x copas
-- =============================================================================
-- SEBELUM MENJALANKAN, GANTI DUA TEMPAT BERIKUT:
--   <PROJECT-REF>        → lihat: Supabase Dashboard → Project Settings → General → "Reference ID"
--                          (juga terlihat di URL dashboard: supabase.com/dashboard/project/xxxxxxxx)
--   <SERVICE-ROLE-KEY>   → lihat: Project Settings → API Keys → bagian "service_role" → klik Reveal/Copy
--
--   CATATAN: service_role key itu RAHASIA (setara password admin). Jangan dibagikan
--   ke siapa pun dan jangan ditaruh di chat/WhatsApp. SQL ini hanya disimpan di
--   database kamu sendiri.
--
-- Kalau nama fungsi Edge kamu BUKAN "sync-sheets", ganti juga bagian /sync-sheets di URL.
-- =============================================================================

-- 1) Aktifkan penjadwal + pemanggil HTTP
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- 2) Jadwalkan tiap 15 menit (ganti 2 placeholder di bawah!)
SELECT cron.schedule(
  'sync-google-sheet-pengiriman',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url     := 'https://<PROJECT-REF>.supabase.co/functions/v1/sync-sheets',
    headers := jsonb_build_object(
                 'Content-Type',  'application/json',
                 'Authorization', 'Bearer <SERVICE-ROLE-KEY>'
               ),
    body    := jsonb_build_object('action', 'run')
  ) AS request_id;
  $$
);

-- 3) Cek jadwal aktif
SELECT jobid, jobname, schedule, active FROM cron.job;

-- 4) (Opsional) lihat hasil eksekusi terakhir
SELECT status, return_message, start_time
FROM cron.job_run_details
ORDER BY start_time DESC
LIMIT 10;

-- 5) Cara MATIKAN jadwal (kalau ingin berhenti):
-- SELECT cron.unschedule('sync-google-sheet-pengiriman');
```
<!-- COPAS SELESAI (BLOK C) -->

---
---

## ✅ Checklist setelah selesai

- [ ] **Langkah 1** — BLOK A di Run → muncul `Success. No rows returned`
- [ ] **Langkah 2** — BLOK B di Deploy → status *Deployed* di `sync-sheets`
- [ ] **Langkah 3** — Di aplikasi, panel **Sinkron Google Sheet**: Tes koneksi **hijau** → Simpan → Pratinjau (barang contoh **KURSI TRAINING = 23**) → Sinkron sekarang
- [ ] **Langkah 4** — BLOK C (sudah diganti 2 tulisan) di Run → muncul `Success` + `cron.job` → `active = true`
- [ ] **Cek** — query di `CEK-SINKRON.md`: konfigurasi ≥ 1, status `sukses`, kode HTTP `200`
- [ ] **Langkah 5** — Merge PR #4 di GitHub

Kalau ada tulisan merah / error di salah satu langkah → screenshot lalu kirim. Tulis juga langkah berapa.
