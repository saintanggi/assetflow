-- =============================================================================
-- MIGRASI: RPC LOG TRANSAKSI RINGAN (SATU PANGGILAN, SEMUA ENRICHMENT DI SERVER)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING, READ-ONLY (hanya SELECT)
-- Menggantikan ~20 round-trip sequential di TransactionLogPage.load():
-- inventory_ledger + join inventory_transactions, inventory_items,
-- locations/warehouses, inventory_transaction_items, requests/request_items,
-- profiles/user_accounts — dengan filter, pencarian, total & paginasi di server.
-- Semantik enrichment meniru PERSIS logika client (load() + filtered):
--   * join INNER ke transactions/items/locations (baris tanpa pasangan terbuang)
--   * resi/gerai/statusAset per (transaction_id, item_id): baris id TERBESAR menang
--   * ticket dari reference REQ-KIRIM/(REQ-...), fallback ke nomor REQ itu sendiri
--   * requestStatusAset dari request_items (id terbesar menang), hanya bila tidak null
--   * userName: user_accounts.display_name menang atas profiles.full_name,
--     lalu 8 karakter pertama created_by, lalu "—" bila tanpa created_by
--   * location "NamaGudang — NamaLokasi", awalan " — " dibuang bila gudang kosong
--   * jenisStokLabel dari locationCode: RETUR > UNREADY > BARU (case-insensitive)
--   * txnDate = transaction_date, bila null pakai tanggal UTC created_at
--   * pencarian: lowercase + hapus semua spasi/underscore, substring
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_transaction_log(
  p_date_from date DEFAULT NULL,
  p_date_to date DEFAULT NULL,
  p_jenis text DEFAULT '',
  p_jenis_stok text DEFAULT '',
  p_search text DEFAULT '',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 50,
  p_export boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH params AS (
    SELECT
      regexp_replace(lower(COALESCE(p_search, '')), '[\s_]+', '', 'g') AS q,
      lower(COALESCE(p_jenis, '')) AS jenis,
      lower(COALESCE(p_jenis_stok, '')) AS jenis_stok
  ),
  core AS (
    SELECT
      l.id,
      l.transaction_id,
      l.item_id,
      l.qty_change,
      l.qty_after,
      l.created_at,
      t.doc_number,
      t.type AS txn_type,
      t.reference,
      t.notes,
      t.created_by,
      t.surat_jalan_url,
      it.sku,
      it.barcode,
      it.name AS item_name,
      loc.code AS location_code,
      loc.name AS location_name,
      w.name AS warehouse_name,
      -- txnDate: transaction_date, bila null pakai tanggal UTC created_at
      -- (client: tx?.transaction_date ?? created_at.slice(0, 10))
      COALESCE(t.transaction_date, (l.created_at AT TIME ZONE 'UTC')::date) AS txn_date,
      substring(t.reference FROM 'REQ-KIRIM/(REQ-[\w-]+)') AS req_num
    FROM public.inventory_ledger l
    JOIN public.inventory_transactions t ON t.id = l.transaction_id
    JOIN public.inventory_items it ON it.id = l.item_id
    JOIN public.locations loc ON loc.id = l.location_id
    LEFT JOIN public.warehouses w ON w.id = loc.warehouse_id
  ),
  enriched AS (
    SELECT
      c.id,
      c.transaction_id,
      c.item_id,
      c.qty_change,
      c.qty_after,
      c.created_at,
      -- createdAt: format ISO-8601 UTC persis seperti yang dikembalikan PostgREST
      (to_jsonb(c.created_at AT TIME ZONE 'UTC') #>> '{}') || '+00:00' AS created_at_str,
      c.txn_date,
      COALESCE(c.doc_number, '') AS doc_number,
      COALESCE(c.txn_type, '') AS txn_type,
      COALESCE(c.reference, '') AS reference,
      CASE WHEN c.req_num IS NULL THEN '' ELSE COALESCE(rq.ticket_no, c.req_num) END AS ticket,
      COALESCE(c.notes, '') AS notes,
      COALESCE(c.sku, '') AS sku,
      COALESCE(c.barcode, '') AS barcode,
      COALESCE(c.item_name, '') AS item_name,
      COALESCE(det.resi, '') AS resi,
      COALESCE(det.gerai, '') AS gerai,
      COALESCE(c.surat_jalan_url, '') AS surat_jalan_url,
      -- location: "NamaGudang — NamaLokasi", awalan " — " dibuang bila gudang kosong
      CASE WHEN COALESCE(c.warehouse_name, '') = '' THEN c.location_name
           ELSE c.warehouse_name || ' — ' || c.location_name END AS location,
      COALESCE(c.location_code, '') AS location_code,
      CASE
        WHEN strpos(upper(c.location_code), 'RETUR') > 0 THEN 'Retur'
        WHEN strpos(upper(c.location_code), 'UNREADY') > 0 THEN 'Unready'
        WHEN strpos(upper(c.location_code), 'BARU') > 0 THEN 'Baru'
        ELSE ''
      END AS jenis_stok_label,
      -- statusAset final: transaksi ATAU request ATAU ""
      COALESCE(NULLIF(det.status_aset, ''), NULLIF(ris.status_aset, ''), '') AS status_aset,
      COALESCE(ris.status_aset, '') AS request_status_aset,
      (COALESCE(c.reference, '') LIKE 'KOREKSI-ADMIN/%'
        OR strpos(lower(COALESCE(c.notes, '')), 'koreksi jenis stok') > 0) AS corrected,
      CASE
        WHEN c.created_by IS NULL THEN '—'
        ELSE COALESCE(
          NULLIF(ua.display_name, ''),
          NULLIF(p.full_name, ''),
          left(c.created_by::text, 8)
        )
      END AS user_name,
      -- Kolom ternormalisasi untuk pencarian (lowercase + hapus spasi/underscore)
      regexp_replace(lower(COALESCE(c.txn_date::text, '')), '[\s_]+', '', 'g') AS n_txn_date,
      regexp_replace(lower(CASE WHEN c.req_num IS NULL THEN '' ELSE COALESCE(rq.ticket_no, c.req_num) END), '[\s_]+', '', 'g') AS n_ticket,
      regexp_replace(lower(COALESCE(c.doc_number, '')), '[\s_]+', '', 'g') AS n_doc_number,
      regexp_replace(lower(COALESCE(det.resi, '')), '[\s_]+', '', 'g') AS n_resi,
      regexp_replace(lower(COALESCE(c.sku, '')), '[\s_]+', '', 'g') AS n_sku,
      regexp_replace(lower(COALESCE(c.barcode, '')), '[\s_]+', '', 'g') AS n_barcode,
      regexp_replace(lower(COALESCE(c.item_name, '')), '[\s_]+', '', 'g') AS n_item_name,
      regexp_replace(lower(COALESCE(det.gerai, '')), '[\s_]+', '', 'g') AS n_gerai,
      regexp_replace(lower(COALESCE(c.notes, '')), '[\s_]+', '', 'g') AS n_notes,
      regexp_replace(lower(COALESCE(c.reference, '')), '[\s_]+', '', 'g') AS n_reference,
      regexp_replace(lower(CASE WHEN COALESCE(c.warehouse_name, '') = '' THEN c.location_name
           ELSE c.warehouse_name || ' — ' || c.location_name END), '[\s_]+', '', 'g') AS n_location,
      regexp_replace(lower(COALESCE(c.location_code, '')), '[\s_]+', '', 'g') AS n_location_code,
      regexp_replace(lower(CASE
        WHEN strpos(upper(c.location_code), 'RETUR') > 0 THEN 'Retur'
        WHEN strpos(upper(c.location_code), 'UNREADY') > 0 THEN 'Unready'
        WHEN strpos(upper(c.location_code), 'BARU') > 0 THEN 'Baru'
        ELSE ''
      END), '[\s_]+', '', 'g') AS n_jenis_stok_label,
      regexp_replace(lower(COALESCE(NULLIF(det.status_aset, ''), NULLIF(ris.status_aset, ''), '')), '[\s_]+', '', 'g') AS n_status_aset,
      regexp_replace(lower(CASE
        WHEN c.created_by IS NULL THEN '—'
        ELSE COALESCE(
          NULLIF(ua.display_name, ''),
          NULLIF(p.full_name, ''),
          left(c.created_by::text, 8)
        )
      END), '[\s_]+', '', 'g') AS n_user_name
    FROM core c
    -- resi/gerai/statusAset: baris id TERBESAR per (transaction_id, item_id) menang
    -- (client menimpa Map dalam urutan id naik)
    LEFT JOIN LATERAL (
      SELECT ti.resi, ti.gerai, ti.status_aset
      FROM public.inventory_transaction_items ti
      WHERE ti.transaction_id = c.transaction_id
        AND ti.item_id = c.item_id
      ORDER BY ti.id DESC
      LIMIT 1
    ) det ON true
    -- ticket: request terakhir (id terbesar) untuk request_number itu
    LEFT JOIN LATERAL (
      SELECT r.ticket_no
      FROM public.requests r
      WHERE r.request_number = c.req_num
      ORDER BY r.id DESC
      LIMIT 1
    ) rq ON true
    -- requestStatusAset: request terakhir, lalu item id terbesar; hanya bila terisi
    LEFT JOIN LATERAL (
      SELECT ri.status_aset
      FROM public.requests r
      JOIN public.request_items ri ON ri.request_id = r.id
      WHERE r.request_number = c.req_num
        AND ri.item_id = c.item_id
        AND ri.status_aset IS NOT NULL
        AND ri.status_aset <> ''
      ORDER BY r.id DESC, ri.id DESC
      LIMIT 1
    ) ris ON true
    LEFT JOIN public.profiles p ON p.id = c.created_by
    -- display_name user_accounts menang atas profiles.full_name (loop terakhir)
    LEFT JOIN LATERAL (
      SELECT ua.display_name
      FROM public.user_accounts ua
      WHERE ua.auth_user_id = c.created_by
        AND ua.display_name IS NOT NULL
        AND ua.display_name <> ''
      ORDER BY ua.id DESC
      LIMIT 1
    ) ua ON true
  ),
  filtered AS (
    SELECT e.*
    FROM enriched e
    CROSS JOIN params pr
    WHERE (p_date_from IS NULL OR e.txn_date >= p_date_from)
      AND (p_date_to IS NULL OR e.txn_date <= p_date_to)
      AND (pr.jenis NOT IN ('in', 'out')
        OR (pr.jenis = 'in' AND e.qty_change > 0)
        OR (pr.jenis = 'out' AND e.qty_change < 0))
      AND (pr.jenis_stok NOT IN ('baru', 'retur', 'unready')
        OR (pr.jenis_stok = 'baru' AND strpos(upper(e.location_code), 'BARU') > 0)
        OR (pr.jenis_stok = 'retur' AND strpos(upper(e.location_code), 'RETUR') > 0)
        OR (pr.jenis_stok = 'unready' AND strpos(upper(e.location_code), 'UNREADY') > 0))
      AND (pr.q = '' OR (
        strpos(e.n_txn_date, pr.q) > 0
        OR strpos(e.n_ticket, pr.q) > 0
        OR strpos(e.n_doc_number, pr.q) > 0
        OR strpos(e.n_resi, pr.q) > 0
        OR strpos(e.n_sku, pr.q) > 0
        OR strpos(e.n_barcode, pr.q) > 0
        OR strpos(e.n_item_name, pr.q) > 0
        OR strpos(e.n_gerai, pr.q) > 0
        OR strpos(e.n_notes, pr.q) > 0
        OR strpos(e.n_reference, pr.q) > 0
        OR strpos(e.n_location, pr.q) > 0
        OR strpos(e.n_location_code, pr.q) > 0
        OR strpos(e.n_jenis_stok_label, pr.q) > 0
        OR strpos(e.n_status_aset, pr.q) > 0
        OR strpos(e.n_user_name, pr.q) > 0
      ))
  ),
  totals AS (
    SELECT
      count(*)::bigint AS total_count,
      COALESCE(sum(CASE WHEN qty_change > 0 THEN qty_change END), 0)::numeric AS total_in,
      COALESCE(sum(CASE WHEN qty_change < 0 THEN -qty_change END), 0)::numeric AS total_out
    FROM filtered
  ),
  paged AS (
    SELECT
      jsonb_build_object(
        'id', f.id::text,
        'transactionId', f.transaction_id::text,
        'itemId', f.item_id::text,
        'qtyChange', f.qty_change,
        'qtyAfter', f.qty_after,
        'createdAt', f.created_at_str,
        'txnDate', f.txn_date::text,
        'docNumber', f.doc_number,
        'txnType', f.txn_type,
        'reference', f.reference,
        'ticket', f.ticket,
        'notes', f.notes,
        'sku', f.sku,
        'barcode', f.barcode,
        'itemName', f.item_name,
        'resi', f.resi,
        'gerai', f.gerai,
        'suratJalanUrl', f.surat_jalan_url,
        'location', f.location,
        'locationCode', f.location_code,
        'jenisStokLabel', f.jenis_stok_label,
        'statusAset', f.status_aset,
        'requestStatusAset', f.request_status_aset,
        'corrected', f.corrected,
        'userName', f.user_name
      ) AS row_json,
      f.created_at,
      f.id AS sort_id
    FROM filtered f
    ORDER BY f.created_at DESC, f.id DESC
    LIMIT (CASE WHEN p_export THEN 50000 ELSE GREATEST(COALESCE(p_page_size, 50), 1) END)
    OFFSET (CASE WHEN p_export THEN 0 ELSE (GREATEST(COALESCE(p_page, 1), 1) - 1) * GREATEST(COALESCE(p_page_size, 50), 1) END)
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.created_at DESC, p.sort_id DESC) FROM paged p), '[]'::jsonb),
    'total_count', (SELECT total_count FROM totals),
    'total_in', (SELECT total_in FROM totals),
    'total_out', (SELECT total_out FROM totals)
  );
$$;

REVOKE ALL ON FUNCTION public.get_transaction_log(date, date, text, text, text, integer, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_transaction_log(date, date, text, text, text, integer, integer, boolean) TO authenticated;
