-- =============================================================================
-- MIGRASI: RPC LAPORAN STOK KOSONG & KLASIFIKASI PERGERAKAN (FAST/MEDIUM/SLOW)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_empty_stock(p_days integer DEFAULT 90)
RETURNS TABLE (
  item_id        uuid,
  sku            text,
  name           text,
  brand          text,
  category_name  text,
  unit_code      text,
  min_stock      numeric,
  qty_baru       numeric,
  qty_retur      numeric,
  qty_unready    numeric,
  qty_total      numeric,
  out_freq       integer,
  out_qty        numeric,
  last_out_date  date,
  days_since_out integer,
  pending_req_qty numeric,
  movement_class text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_today date := public.today_wib();
  v_days  integer := GREATEST(COALESCE(p_days, 90), 1);
  v_since date := v_today - v_days;
BEGIN
  IF NOT (public.has_permission('inventory.view') OR public.is_super_admin()) THEN
    RAISE EXCEPTION 'Tidak punya izin melihat data persediaan';
  END IF;

  RETURN QUERY
  WITH bal AS (
    SELECT
      b.item_id,
      COALESCE(SUM(CASE WHEN upper(l.code) LIKE '%-BARU' THEN b.qty ELSE 0 END), 0)::numeric AS qty_baru,
      COALESCE(SUM(CASE WHEN upper(l.code) LIKE '%-RETUR' THEN b.qty ELSE 0 END), 0)::numeric AS qty_retur,
      COALESCE(SUM(CASE WHEN upper(l.code) LIKE '%-UNREADY' THEN b.qty ELSE 0 END), 0)::numeric AS qty_unready,
      COALESCE(SUM(b.qty), 0)::numeric AS qty_total
    FROM public.inventory_balances b
    JOIN public.locations l ON l.id = b.location_id
    GROUP BY b.item_id
  ),
  out_window AS (
    SELECT
      ld.item_id,
      COUNT(DISTINCT ld.transaction_id)::integer AS out_freq,
      COALESCE(SUM(ABS(ld.qty_change)), 0)::numeric AS out_qty
    FROM public.inventory_ledger ld
    JOIN public.inventory_transactions t ON t.id = ld.transaction_id
    WHERE ld.qty_change < 0
      AND t.type = 'out'
      AND t.status = 'posted'
      AND t.transaction_date >= v_since
    GROUP BY ld.item_id
  ),
  out_all AS (
    SELECT
      ld.item_id,
      MAX(t.transaction_date) AS last_out_date
    FROM public.inventory_ledger ld
    JOIN public.inventory_transactions t ON t.id = ld.transaction_id
    WHERE ld.qty_change < 0
      AND t.type = 'out'
      AND t.status = 'posted'
    GROUP BY ld.item_id
  ),
  pending_req AS (
    SELECT
      ri.item_id,
      COALESCE(SUM(GREATEST(COALESCE(ri.qty_approved, ri.qty_requested) - COALESCE(ri.qty_shipped, 0), 0)), 0)::numeric AS pending_qty
    FROM public.request_items ri
    JOIN public.requests r ON r.id = ri.request_id
    WHERE ri.item_status IN ('diajukan', 'disetujui', 'diproses', 'siap', 'pending_sebagian', 'menunggu_stok')
      AND r.status NOT IN ('selesai', 'ditolak')
    GROUP BY ri.item_id
  ),
  combined AS (
    SELECT
      i.id AS item_id,
      i.sku,
      i.name,
      i.brand,
      c.name AS category_name,
      u.code AS unit_code,
      COALESCE(i.min_stock, 0)::numeric AS min_stock,
      COALESCE(b.qty_baru, 0)::numeric AS qty_baru,
      COALESCE(b.qty_retur, 0)::numeric AS qty_retur,
      COALESCE(b.qty_unready, 0)::numeric AS qty_unready,
      COALESCE(b.qty_total, 0)::numeric AS qty_total,
      COALESCE(ow.out_freq, 0)::integer AS out_freq,
      COALESCE(ow.out_qty, 0)::numeric AS out_qty,
      oa.last_out_date,
      CASE WHEN oa.last_out_date IS NOT NULL THEN (v_today - oa.last_out_date)::integer ELSE NULL END AS days_since_out,
      COALESCE(pr.pending_qty, 0)::numeric AS pending_req_qty,
      CASE
        WHEN COALESCE(ow.out_freq, 0) >= 3 OR COALESCE(ow.out_qty, 0) >= 10 THEN 'fast'
        WHEN COALESCE(ow.out_freq, 0) >= 1 OR COALESCE(ow.out_qty, 0) > 0   THEN 'medium'
        WHEN oa.last_out_date IS NOT NULL                                   THEN 'slow'
        ELSE 'never'
      END AS movement_class
    FROM public.inventory_items i
    LEFT JOIN public.asset_categories c ON c.id = i.category_id
    LEFT JOIN public.units u ON u.id = i.unit_id
    LEFT JOIN bal b ON b.item_id = i.id
    LEFT JOIN out_window ow ON ow.item_id = i.id
    LEFT JOIN out_all oa ON oa.item_id = i.id
    LEFT JOIN pending_req pr ON pr.item_id = i.id
    WHERE i.is_active = true
      AND (COALESCE(b.qty_baru, 0) <= 0 OR COALESCE(b.qty_total, 0) <= 0)
  )
  SELECT *
  FROM combined
  ORDER BY
    CASE WHEN pending_req_qty > 0 THEN 0 ELSE 1 END,
    CASE movement_class
      WHEN 'fast'   THEN 0
      WHEN 'medium' THEN 1
      WHEN 'slow'   THEN 2
      ELSE 3
    END,
    out_qty DESC,
    out_freq DESC,
    name ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_empty_stock(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_empty_stock(integer) TO authenticated;
