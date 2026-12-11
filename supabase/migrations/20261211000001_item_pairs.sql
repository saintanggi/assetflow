-- 20261211000001 inventory_item_pairs + longgarkan unique barcode
-- =============================================================================
-- MIGRASI: PASANGAN BARANG (AC INDOOR / OUTDOOR) + UNIQUE BARCODE PER ITEM
-- Sifat : IDEMPOTEN (IF NOT EXISTS / ON CONFLICT DO NOTHING).
--
-- Latar: 1 set AC split (indoor + outdoor) punya SATU nomor barcode yang
-- sama untuk kedua unitnya. Aturan lama UNIQUE(barcode) di
-- inventory_unit_barcodes menolak barcode yang sama didaftarkan ke unit
-- pasangannya (mis. 0128014-0128018 sudah di AC_Outdoor_1_PK_Gree
-- / ACO-009, ditolak saat didaftarkan ke AC_Indoor_1_PK_Gree / ACI-007).
--
-- Perubahan:
--   1. Tabel baru public.inventory_item_pairs: pasangan item yang berbagi
--      barcode (13 pasang AC indoor/outdoor, di-seed dari SKU — bukan UUID
--      hardcode). Urutan kanonis: SKU yang lebih kecil jadi item_a, supaya
--      tidak ada dobel terbalik. RLS: SELECT butuh inventory.view; tulis
--      hanya super admin.
--   2. UNIQUE(barcode) dilonggarkan menjadi UNIQUE(barcode, item_id,
--      kondisi): barcode yang sama boleh ada di dua item berpasangan dengan
--      kondisi yang sama; duplikat pada item+kondisi yang sama tetap ditolak.
--      Diverifikasi SEBELUM drop: 0 baris melanggar constraint baru
--      (2.824 baris, 2026-12-11).
-- =============================================================================

-- ---------------------------------------------------------------- tabel pasangan
CREATE TABLE IF NOT EXISTS public.inventory_item_pairs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_a_id uuid NOT NULL REFERENCES public.inventory_items (id),
  item_b_id uuid NOT NULL REFERENCES public.inventory_items (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (item_a_id <> item_b_id),
  UNIQUE (item_a_id, item_b_id)
);

ALTER TABLE public.inventory_item_pairs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS inventory_item_pairs_select ON public.inventory_item_pairs;
CREATE POLICY inventory_item_pairs_select ON public.inventory_item_pairs
  FOR SELECT TO authenticated USING (public.has_permission('inventory.view'));

DROP POLICY IF EXISTS inventory_item_pairs_insert ON public.inventory_item_pairs;
CREATE POLICY inventory_item_pairs_insert ON public.inventory_item_pairs
  FOR INSERT TO authenticated WITH CHECK (public.is_super_admin());

DROP POLICY IF EXISTS inventory_item_pairs_update ON public.inventory_item_pairs;
CREATE POLICY inventory_item_pairs_update ON public.inventory_item_pairs
  FOR UPDATE TO authenticated
  USING (public.is_super_admin())
  WITH CHECK (public.is_super_admin());

DROP POLICY IF EXISTS inventory_item_pairs_delete ON public.inventory_item_pairs;
CREATE POLICY inventory_item_pairs_delete ON public.inventory_item_pairs
  FOR DELETE TO authenticated USING (public.is_super_admin());

-- ---------------------------------------------------------------- seed 13 pasang AC
-- Gagal lantang bila ada SKU yang tidak ditemukan, supaya tidak diam-diam
-- seed sebagian.
DO $$
DECLARE
  missing text[];
BEGIN
  SELECT array_agg(sku) INTO missing
  FROM (VALUES
    ('ACI-002'), ('ACO-003'), ('ACI-006'), ('ACO-008'), ('ACI-007'),
    ('ACO-009'), ('ACI-008'), ('ACO-010'), ('ACI-010'), ('ACO-011'),
    ('ACI-011'), ('ACO-012'), ('ACI-003'), ('ACO-004'), ('ACI-004'),
    ('ACO-005'), ('ACI-005'), ('ACO-007'), ('ACI-012'), ('ACO-013'),
    ('ACI-013'), ('ACO-014'), ('ACI-014'), ('ACO-015'), ('ACI-015'),
    ('ACO-017')
  ) AS want(sku)
  WHERE NOT EXISTS (
    SELECT 1 FROM public.inventory_items i WHERE i.sku = want.sku
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'SKU pasangan tidak ditemukan: %', array_to_string(missing, ', ');
  END IF;
END $$;

INSERT INTO public.inventory_item_pairs (item_a_id, item_b_id)
SELECT
  CASE WHEN a.sku < b.sku THEN a.id ELSE b.id END,
  CASE WHEN a.sku < b.sku THEN b.id ELSE a.id END
FROM (VALUES
  ('ACI-002', 'ACO-003'), -- 0.5 PK Sharp
  ('ACI-006', 'ACO-008'), -- 1 PK Daikin
  ('ACI-007', 'ACO-009'), -- 1 PK Gree
  ('ACI-008', 'ACO-010'), -- 1 PK LG
  ('ACI-010', 'ACO-011'), -- 1 PK Panasonic
  ('ACI-011', 'ACO-012'), -- 1 PK Sharp
  ('ACI-003', 'ACO-004'), -- 1.5 PK Daikin
  ('ACI-004', 'ACO-005'), -- 1.5 PK Gree
  ('ACI-005', 'ACO-007'), -- 1.5 PK Panasonic
  ('ACI-012', 'ACO-013'), -- 2 PK Daikin
  ('ACI-013', 'ACO-014'), -- 2 PK Gree
  ('ACI-014', 'ACO-015'), -- 2 PK Panasonic
  ('ACI-015', 'ACO-017')  -- IN AC 1 PK <-> OUT AC 1 PK
) AS p (sku_a, sku_b)
JOIN public.inventory_items a ON a.sku = p.sku_a
JOIN public.inventory_items b ON b.sku = p.sku_b
ON CONFLICT (item_a_id, item_b_id) DO NOTHING;

-- ---------------------------------------------------------------- longgarkan unique barcode
-- Pra-syarat (sudah dibuktikan 2026-12-11, sebelum migrasi ini dijalankan):
-- tidak ada duplikat (barcode, item_id, kondisi) di 2.824 baris.
ALTER TABLE public.inventory_unit_barcodes
  DROP CONSTRAINT IF EXISTS inventory_unit_barcodes_barcode_key;
ALTER TABLE public.inventory_unit_barcodes
  ADD CONSTRAINT inventory_unit_barcodes_barcode_item_kondisi_key
  UNIQUE (barcode, item_id, kondisi);
