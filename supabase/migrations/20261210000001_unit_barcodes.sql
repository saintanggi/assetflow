-- =============================================================================
-- MIGRASI: TABEL UNIT BARCODE (PENERIMAAN BARCODE)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING
-- Satu baris = satu unit fisik yang teridentifikasi barcode. Dipakai fitur
-- "Penerimaan Barcode": scan barcode saat barang masuk gudang, lalu tandai
-- terkirim saat keluar. Backfill awal diisi dari request_items.barcode
-- (riwayat pengiriman) dengan status awal 'terkirim'.
-- RLS mengikuti pola tabel inventory yang sudah ada (lihat
-- 20261009000002_rls.sql): SELECT pakai has_permission('inventory.view');
-- INSERT/UPDATE pakai has_permission('inventory.manage') atau
-- has_permission('inventory.adjust'). Super admin sudah tercakup di dalam
-- has_permission() (role super_admin -> ARRAY['*'], fallback
-- is_super_admin() -> true), jadi tidak perlu OR is_super_admin() eksplisit.
-- Tidak ada kebijakan DELETE (seperti inventory_items): unit barcode punya
-- riwayat dan tidak dihapus lewat aplikasi.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.inventory_unit_barcodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  barcode text NOT NULL UNIQUE,
  item_id uuid REFERENCES public.inventory_items (id),
  kondisi text,
  status text,
  masuk_transaction_id uuid REFERENCES public.inventory_transactions (id) ON DELETE SET NULL,
  keluar_transaction_id uuid REFERENCES public.inventory_transactions (id) ON DELETE SET NULL,
  gerai_terakhir text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inventory_unit_barcodes_item_id_idx
  ON public.inventory_unit_barcodes (item_id);

ALTER TABLE public.inventory_unit_barcodes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS inventory_unit_barcodes_select ON public.inventory_unit_barcodes;
CREATE POLICY inventory_unit_barcodes_select ON public.inventory_unit_barcodes
  FOR SELECT TO authenticated USING (public.has_permission('inventory.view'));

DROP POLICY IF EXISTS inventory_unit_barcodes_insert ON public.inventory_unit_barcodes;
CREATE POLICY inventory_unit_barcodes_insert ON public.inventory_unit_barcodes
  FOR INSERT TO authenticated WITH CHECK (
    public.has_permission('inventory.manage')
    OR public.has_permission('inventory.adjust')
  );

DROP POLICY IF EXISTS inventory_unit_barcodes_update ON public.inventory_unit_barcodes;
CREATE POLICY inventory_unit_barcodes_update ON public.inventory_unit_barcodes
  FOR UPDATE TO authenticated
  USING (
    public.has_permission('inventory.manage')
    OR public.has_permission('inventory.adjust')
  )
  WITH CHECK (
    public.has_permission('inventory.manage')
    OR public.has_permission('inventory.adjust')
  );
