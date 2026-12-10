-- =============================================================================
-- MIGRASI: RPC AGREGAT EXPORT (S-15)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING, READ-ONLY (hanya SELECT).
-- Menggantikan pemuatan seluruh ledger/transaksi di client saat export:
--   * LiveStockPage exportPivotExcel — dulu: seluruh inventory_ledger gudang
--     dipaginasi 1.000 baris + tanggal transaksi per chunk 200 id + item per
--     chunk 100 + seluruh units (puluhan request sekuensial, UI membeku).
--     Kini: 1 RPC get_pivot_stock_export() yang mengembalikan saldo,
--     mutasi TERAGREGASI per (barang, lokasi, tanggal transaksi), dan info
--     barang/lokasi; perhitungan deret harian tetap memakai buildPivotSeries
--     yang sama di client, jadi isi file Excel IDENTIK.
--   * RequestListPage exportRekapExcel — dulu: seluruh request_items dari
--     request terfilter, diambil per chunk 100 request_id (fetchAllPages
--     per chunk). Kini: 1 RPC get_request_items_export() untuk semua id
--     request sekaligus; isi sheet REKAP_PENGIRIMAN tidak berubah.
-- Pola mengikuti get_transaction_log exportMode (20261209000001) &
-- migrasi agregat K-4 (20261210000003): SECURITY INVOKER (RLS pemanggil
-- tetap berlaku), GRANT hanya ke authenticated, halaman memakai RPC dulu
-- dan jatuh kembali ke loader legacy bila RPC gagal/belum diterapkan.
--
-- Semantik meniru PERSIS loader client lama:
--   * Pivot: lokasi = lokasi AKTIF gudang itu saja; saldo dari
--     inventory_balances lokasi-lokasi itu; mutasi = SELURUH ledger di
--     lokasi itu (tanpa filter tanggal — mutasi sebelum periode dibutuhkan
--     untuk cek rekonsiliasi); tanggal mutasi = transaction_date transaksi
--     induk, fallback ke created_at ledger bila transaksi hilang; info
--     barang/lokasi hanya untuk pasangan (barang, lokasi) yang ada di
--     saldo ATAU mutasi; barang yang tidak ada di inventory_items dilewati.
--   * Rekap: urut created_at ASC, id ASC; join inventory_items LEFT (bila
--     barang hilang, sku/nama null — client menampilkan "—").
-- Batas pengaman: rentang pivot maks 92 hari (PIVOT_MAX_DAYS di client);
-- p_request_ids maks 5.000 id (sama seperti batas export get_requests_page);
-- baris rekap maks 50.000 (sama seperti batas export get_transaction_log).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. get_pivot_stock_export() — bahan Pivot per Tanggal, 1 panggilan.
--    Mengembalikan { balances, moves, info }:
--      * balances: [{ item_id, location_id, qty, opening }]
--      * moves: [{ item_id, location_id, txn_date, qty_change }] — sudah
--        dijumlah per tanggal transaksi, jadi puluhan ribu baris ledger
--        menyusut menjadi baris per (barang, lokasi, tanggal).
--      * info: [{ item_id, location_id, sku, name, unit, buffer,
--        loc_code, loc_name }] — satu per pasangan (barang, lokasi).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_pivot_stock_export(
  p_warehouse_id uuid,
  p_start date,
  p_end date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF p_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'warehouse wajib diisi';
  END IF;
  IF p_start IS NULL OR p_end IS NULL THEN
    RAISE EXCEPTION 'tanggal awal/akhir wajib diisi';
  END IF;
  IF p_start > p_end THEN
    RAISE EXCEPTION 'tanggal awal tidak boleh setelah tanggal akhir';
  END IF;
  IF (p_end - p_start) > 92 THEN
    RAISE EXCEPTION 'rentang pivot maksimal 92 hari';
  END IF;

  WITH locs AS (
    SELECT id, code, name
    FROM public.locations
    WHERE warehouse_id = p_warehouse_id
      AND is_active = true
  ),
  balances AS (
    SELECT
      b.item_id,
      b.location_id,
      b.qty,
      COALESCE(b.opening_qty, 0) AS opening
    FROM public.inventory_balances b
    WHERE b.location_id IN (SELECT id FROM locs)
  ),
  moves AS (
    SELECT
      l.item_id,
      l.location_id,
      COALESCE(t.transaction_date, l.created_at::date) AS txn_date,
      COALESCE(SUM(l.qty_change), 0) AS qty_change
    FROM public.inventory_ledger l
    LEFT JOIN public.inventory_transactions t ON t.id = l.transaction_id
    WHERE l.location_id IN (SELECT id FROM locs)
    GROUP BY l.item_id, l.location_id, COALESCE(t.transaction_date, l.created_at::date)
  ),
  keys AS (
    SELECT item_id, location_id FROM balances
    UNION
    SELECT item_id, location_id FROM moves
  ),
  info AS (
    SELECT
      k.item_id,
      k.location_id,
      i.sku,
      i.name,
      COALESCE(UPPER(u.code), '-') AS unit,
      COALESCE(i.min_stock, 0) AS buffer,
      l.code AS loc_code,
      l.name AS loc_name
    FROM keys k
    JOIN public.inventory_items i ON i.id = k.item_id
    JOIN locs l ON l.id = k.location_id
    LEFT JOIN public.units u ON u.id = i.unit_id
  )
  SELECT jsonb_build_object(
    'balances', COALESCE((SELECT jsonb_agg(
      jsonb_build_object(
        'item_id', b.item_id::text,
        'location_id', b.location_id::text,
        'qty', b.qty,
        'opening', b.opening
      )
    ) FROM balances b), '[]'::jsonb),
    'moves', COALESCE((SELECT jsonb_agg(
      jsonb_build_object(
        'item_id', m.item_id::text,
        'location_id', m.location_id::text,
        'txn_date', m.txn_date::text,
        'qty_change', m.qty_change
      )
    ) FROM moves m), '[]'::jsonb),
    'info', COALESCE((SELECT jsonb_agg(
      jsonb_build_object(
        'item_id', f.item_id::text,
        'location_id', f.location_id::text,
        'sku', f.sku,
        'name', f.name,
        'unit', f.unit,
        'buffer', f.buffer,
        'loc_code', f.loc_code,
        'loc_name', f.loc_name
      )
    ) FROM info f), '[]'::jsonb)
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. get_request_items_export() — seluruh baris request_items untuk daftar
--    id request, 1 panggilan. Mengembalikan { rows }:
--      * rows: [{ request_id, qty_requested, qty_approved, qty_shipped,
--        barcode, serial_number, item_type, status_aset, resi, item_status,
--        notes, sku, name }] urut created_at ASC, id ASC.
--    Daftar kosong/null -> { rows: [] }. Lebih dari 5.000 id ditolak
--    (sama seperti batas export get_requests_page); baris dibatasi 50.000
--    (sama seperti batas export get_transaction_log).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_request_items_export(
  p_request_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  v_result jsonb;
BEGIN
  IF p_request_ids IS NULL OR cardinality(p_request_ids) = 0 THEN
    RETURN jsonb_build_object('rows', '[]'::jsonb);
  END IF;
  IF cardinality(p_request_ids) > 5000 THEN
    RAISE EXCEPTION 'maksimal 5.000 permintaan per export';
  END IF;

  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(
      jsonb_build_object(
        'request_id', ri.request_id::text,
        'qty_requested', ri.qty_requested,
        'qty_approved', ri.qty_approved,
        'qty_shipped', ri.qty_shipped,
        'barcode', ri.barcode,
        'serial_number', ri.serial_number,
        'item_type', ri.item_type,
        'status_aset', ri.status_aset,
        'resi', ri.resi,
        'item_status', ri.item_status,
        'notes', ri.notes,
        'sku', it.sku,
        'name', it.name
      )
      ORDER BY ri.created_at ASC, ri.id ASC
    ) FROM (
      SELECT ri2.*
      FROM public.request_items ri2
      WHERE ri2.request_id = ANY (p_request_ids)
      ORDER BY ri2.created_at ASC, ri2.id ASC
      LIMIT 50000
    ) ri
    LEFT JOIN public.inventory_items it ON it.id = ri.item_id
    ), '[]'::jsonb)
  )
  INTO v_result;

  RETURN v_result;
END;
$$;

-- ---------------------------------------------------------------------------
-- Grants — mengikuti get_transaction_log & migrasi K-4: hanya authenticated
-- yang boleh memanggil RPC baca ini (SECURITY INVOKER, RLS tetap berlaku).
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.get_pivot_stock_export(uuid, date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_pivot_stock_export(uuid, date, date) TO authenticated;
REVOKE ALL ON FUNCTION public.get_request_items_export(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_request_items_export(uuid[]) TO authenticated;
