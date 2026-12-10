-- 20261210000014 — R-5: status stok /persediaan dari stok siap kirim.
--
-- Sebelumnya get_inventory_items_page (migrasi 20261210000003) menghitung
-- stock_status dari total_stock (semua lokasi, termasuk STOK-UNREADY):
-- barang yang Baru+Retur-nya 0 tapi Unready-nya 10 tampil "Aman", padahal
-- tidak ada yang bisa dikirim. Sekarang status dihitung dari
-- stock_baru + stock_retur saja. total_stock tetap ditampilkan apa adanya
-- (kolom tampilan lain tidak berubah); hanya status yang berubah.
-- Idempotent (CREATE OR REPLACE).
--
CREATE OR REPLACE FUNCTION public.get_inventory_items_page(
  p_search text DEFAULT '',
  p_only_no_photo boolean DEFAULT false,
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH params AS (
    SELECT
      regexp_replace(lower(COALESCE(p_search, '')), '[\s_]+', '', 'g') AS q,
      LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) AS size,
      GREATEST(COALESCE(p_page, 1), 1) AS page
  ),
  agg AS (
    SELECT
      b.item_id,
      COALESCE(SUM(b.qty), 0) AS total_stock,
      COALESCE(SUM(CASE WHEN l.code = 'STOK-BARU' THEN b.qty END), 0) AS stock_baru,
      COALESCE(SUM(CASE WHEN l.code = 'STOK-RETUR' THEN b.qty END), 0) AS stock_retur,
      CASE
        WHEN COUNT(CASE WHEN l.code = 'STOK-BARU' THEN 1 END) > 0
        THEN COALESCE(SUM(CASE WHEN l.code = 'STOK-BARU' THEN COALESCE(b.opening_qty, b.qty) END), 0)
        ELSE COALESCE(SUM(CASE WHEN l.code = 'STOK-BARU' THEN b.qty END), 0)
      END AS opening_baru,
      CASE
        WHEN COUNT(CASE WHEN l.code = 'STOK-RETUR' THEN 1 END) > 0
        THEN COALESCE(SUM(CASE WHEN l.code = 'STOK-RETUR' THEN COALESCE(b.opening_qty, b.qty) END), 0)
        ELSE COALESCE(SUM(CASE WHEN l.code = 'STOK-RETUR' THEN b.qty END), 0)
      END AS opening_retur
    FROM public.inventory_balances b
    JOIN public.locations l ON l.id = b.location_id
    GROUP BY b.item_id
  ),
  enriched AS (
    SELECT
      i.*,
      c.code AS category_code,
      c.name AS category_name,
      u.code AS unit_code,
      u.name AS unit_name,
      COALESCE(a.total_stock, 0) AS total_stock,
      COALESCE(a.stock_baru, 0) AS stock_baru,
      COALESCE(a.stock_retur, 0) AS stock_retur,
      COALESCE(a.opening_baru, COALESCE(a.stock_baru, 0)) AS opening_baru,
      COALESCE(a.opening_retur, COALESCE(a.stock_retur, 0)) AS opening_retur,
      -- R-5: status dari stok SIAP KIRIM (Baru + Retur) saja. Stok Unready
      -- (dan lokasi lain) tidak bisa dikirim — barang yang hanya punya
      -- Unready harus tampil "habis", bukan "aman".
      CASE
        WHEN COALESCE(a.stock_baru, 0) + COALESCE(a.stock_retur, 0) <= 0 THEN 'habis'
        WHEN COALESCE(a.stock_baru, 0) + COALESCE(a.stock_retur, 0) < COALESCE(i.min_stock, 0) THEN 'menipis'
        ELSE 'aman'
      END AS stock_status,
      regexp_replace(lower(COALESCE(i.name, '')), '[\s_]+', '', 'g') AS n_name,
      regexp_replace(lower(COALESCE(i.sku, '')), '[\s_]+', '', 'g') AS n_sku,
      regexp_replace(lower(COALESCE(i.brand, '')), '[\s_]+', '', 'g') AS n_brand,
      regexp_replace(lower(COALESCE(i.barcode, '')), '[\s_]+', '', 'g') AS n_barcode,
      regexp_replace(lower(COALESCE(c.name, '')), '[\s_]+', '', 'g') AS n_category,
      regexp_replace(lower(COALESCE(u.code, '')), '[\s_]+', '', 'g') AS n_unit
    FROM public.inventory_items i
    LEFT JOIN public.asset_categories c ON c.id = i.category_id
    LEFT JOIN public.units u ON u.id = i.unit_id
    LEFT JOIN agg a ON a.item_id = i.id
  ),
  filtered AS (
    SELECT e.*
    FROM enriched e, params pr
    WHERE (NOT COALESCE(p_only_no_photo, false) OR e.photo_url IS NULL)
      AND (pr.q = '' OR (
        strpos(e.n_name, pr.q) > 0
        OR strpos(e.n_sku, pr.q) > 0
        OR strpos(e.n_brand, pr.q) > 0
        OR strpos(e.n_barcode, pr.q) > 0
        OR strpos(e.n_category, pr.q) > 0
        OR strpos(e.n_unit, pr.q) > 0
        OR strpos(e.stock_status, pr.q) > 0
      ))
  ),
  totals AS (
    SELECT count(*)::bigint AS total_count FROM filtered
  ),
  paged AS (
    SELECT
      jsonb_build_object(
        'id', f.id::text,
        'sku', f.sku,
        'name', f.name,
        'category_id', f.category_id::text,
        'brand', f.brand,
        'model', f.model,
        'unit_id', f.unit_id::text,
        'barcode', f.barcode,
        'min_stock', f.min_stock,
        'safety_stock', f.safety_stock,
        'location_id', f.location_id::text,
        'supplier_id', f.supplier_id::text,
        'purchase_price', f.purchase_price,
        'is_active', f.is_active,
        'photo_url', f.photo_url,
        'created_at', f.created_at,
        'updated_at', f.updated_at,
        'category_code', f.category_code,
        'category_name', f.category_name,
        'unit_code', f.unit_code,
        'unit_name', f.unit_name,
        'total_stock', f.total_stock,
        'stock_baru', f.stock_baru,
        'stock_retur', f.stock_retur,
        'opening_baru', f.opening_baru,
        'opening_retur', f.opening_retur,
        'stock_status', f.stock_status
      ) AS row_json,
      f.name AS sort_name,
      f.id AS sort_id
    FROM filtered f
    ORDER BY f.name ASC, f.id ASC
    LIMIT LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200)
    OFFSET (GREATEST(COALESCE(p_page, 1), 1) - 1) * LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200)
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.sort_name ASC, p.sort_id ASC) FROM paged p), '[]'::jsonb),
    'total_count', (SELECT total_count FROM totals)
  );
$$;
