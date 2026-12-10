-- =============================================================================
-- MIGRASI: T-3 — CEGAH DUPLIKAT NAMA BARANG DI MASTER (audit 10 Des 2026)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING.
--
-- Masalah (T-3): onAddItem di InventoryListPage.tsx langsung INSERT tanpa
-- cek nama yang sudah ada, dan inventory_items.name tidak punya UNIQUE
-- (hanya sku dan barcode yang UNIQUE). Duplikat nama beda kapital/spasi/
-- underscore (mis. "Kabel UTP" vs "kabel_utp") lolos, lalu lookupItemBySkuOrName
-- (src/lib/unitBarcodes.ts) mengembalikan null bila nama cocok >1 (ambigu),
-- sehingga baris template/upload dokumen untuk barang itu gagal dicocokkan.
--
-- Perbaikan lapis 1 (aplikasi): sebelum insert, onAddItem memanggil RPC
-- find_item_by_normalized_name() dan menolak bila sudah ada.
-- Perbaikan lapis 2 (DB, file ini): UNIQUE index atas nama ternormalisasi.
--
-- Normalisasi SAMA dengan normalizeItemName() di src/lib/shippingUpload.ts
-- (dipakai pencocokan upload dokumen + pencarian toleran): huruf besar,
-- underscore/strip jadi spasi, spasi beruntun diciutkan, trim.
--   "Kabel UTP" == "kabel_utp" == "KABEL-UTP" == "  kabel   utp "
--
-- Pengaman: bila di produksi SUDAH terlanjur ada nama ternormalisasi ganda,
-- migrasi TIDAK gagal — blok DO di bawah hanya mencatat (RAISE NOTICE)
-- daftarnya dan MELEWATI pembuatan index. Daftar ganda itu harus dibersihkan
-- manual dulu (gabung/edit barangnya), baru jalankan ulang file ini.
-- Per 10 Des 2026 dicek: 214 item, 0 nama ternormalisasi ganda.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. normalized_item_name(text) — IMMUTABLE supaya bisa dipakai index.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.normalized_item_name(p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT upper(
    regexp_replace(
      regexp_replace(trim(coalesce(p_name, '')), '[_-]+', ' ', 'g'),
      '\s+', ' ', 'g'
    )
  );
$$;

COMMENT ON FUNCTION public.normalized_item_name(text) IS
  'T-3: normalisasi nama barang (kapital + spasi/underscore/strip dianggap sama), sama dengan normalizeItemName() di src/lib/shippingUpload.ts. IMMUTABLE agar bisa dipakai UNIQUE index.';

-- ---------------------------------------------------------------------------
-- 2. find_item_by_normalized_name(p_name) — cek duplikat sebelum tambah barang.
--    SECURITY INVOKER (RLS pemanggil tetap berlaku), GRANT hanya ke authenticated.
--    Mengembalikan 0 baris bila belum ada, 1 baris (id, sku, name) bila sudah ada.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.find_item_by_normalized_name(p_name text)
RETURNS TABLE (id uuid, sku text, name text)
LANGUAGE sql
STABLE
AS $$
  SELECT i.id, i.sku, i.name
  FROM public.inventory_items i
  WHERE public.normalized_item_name(i.name) = public.normalized_item_name(p_name)
  ORDER BY i.name, i.id
  LIMIT 1;
$$;

COMMENT ON FUNCTION public.find_item_by_normalized_name(text) IS
  'T-3: cari barang di master yang namanya sama setelah dinormalisasi (dipakai onAddItem sebelum INSERT).';

GRANT EXECUTE ON FUNCTION public.find_item_by_normalized_name(text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. UNIQUE index atas nama ternormalisasi — pengaman lapis kedua.
--    Dibuat HANYA bila tidak ada nama ternormalisasi ganda; bila ada,
--    migrasi tetap sukses dan hanya mencatat daftarnya (lihat header).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_dup_count int;
  v_dup_names text;
BEGIN
  SELECT count(*), string_agg(norm, ', ')
    INTO v_dup_count, v_dup_names
    FROM (
      SELECT public.normalized_item_name(name) AS norm
      FROM public.inventory_items
      GROUP BY public.normalized_item_name(name)
      HAVING count(*) > 1
    ) d;

  IF v_dup_count > 0 THEN
    RAISE NOTICE 'T-3: % nama ternormalisasi ganda di inventory_items — index unik DILEWATI, bersihkan dulu: %', v_dup_count, v_dup_names;
  ELSE
    CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_items_name_norm
      ON public.inventory_items (public.normalized_item_name(name));
    RAISE NOTICE 'T-3: index unik uq_inventory_items_name_norm dibuat (0 nama ganda).';
  END IF;
END $$;
