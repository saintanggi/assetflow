-- =============================================================================
-- MIGRASI: RPC AGREGAT + PAGINASI SERVER-SIDE (K-4)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING, READ-ONLY (hanya SELECT).
-- Menggantikan pola fetchAllPages (muat seluruh tabel saat buka halaman) di:
--   DashboardPage, GudangDigitalPage, InventoryListPage (Master),
--   RequestListPage (Permintaan), PendingPartialPage (Sisa),
--   DaftarBarcodePage, StockAlertsPage, SuperAdminDashboardPage,
--   TransactionHistoryPage.
-- Pola mengikuti get_transaction_log (20261209000001) & get_nav_queue_counts
-- (20261126000001): satu RPC per halaman, filter + total + paginasi di server,
-- SECURITY INVOKER (RLS pemanggil tetap berlaku), GRANT hanya ke authenticated.
-- Setiap halaman memakai RPC dulu; bila RPC belum diterapkan di produksi,
-- halaman jatuh kembali ke loader lama (fetchAllPages) — lihat kode halaman.
-- Halaman AssetListPage & PurchaseOrderListPage TIDAK butuh RPC (cukup
-- PostgREST .range() + count exact) sehingga tidak ada RPC untuk keduanya.
--
-- Tanggal "hari ini" memakai zona WIB langsung ((now() AT TIME ZONE
-- 'Asia/Jakarta')::date) supaya tidak bergantung pada helper today_wib().
-- Pencarian toleran mengikuti DataTable (globalFilterFn) & get_transaction_log:
-- lowercase + hapus semua spasi/underscore, lalu substring.
-- p_page_size di-clamp ke 1..200 (pelajaran R-9); p_export maks 5.000 baris.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. get_dashboard_stats() — semua angka DashboardPage dalam 1 panggilan.
--    Semantik meniru PERSIS agregasi client lama (DashboardPage.tsx):
--      * total_stock = SUM qty seluruh inventory_balances
--      * total_sku = item aktif
--      * total_value = SUM (stok akhir item aktif x purchase_price)
--      * low_stock_count = item aktif dgn min_stock NOT NULL yang stok SIAP
--        PAKAI (lokasi berakhiran -BARU; bila tidak ada lokasi -BARU sama
--        sekali, seluruh stok dianggap siap pakai) < min_stock
--      * by_status = hitung assets non-arsip per status (urut kemunculan id)
--      * loc_stock = 5 lokasi teratas menurut SUM qty
--      * inbound/outbound_today = hitung transaksi bertipe in/out hari ini
--      * tx14 = hitung transaksi per hari, 14 hari terakhir (hari ini - 13)
--      * recent = 8 transaksi terbaru (created_at DESC)
--      * review/active/pending = hitung requests/request_items (tanpa filter
--        sisa>0 — sama seperti client lama, beda dgn get_nav_queue_counts)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_dashboard_stats()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH
  today AS (
    SELECT (now() AT TIME ZONE 'Asia/Jakarta')::date AS d
  ),
  has_baru AS (
    SELECT EXISTS (
      SELECT 1 FROM public.locations WHERE upper(code) LIKE '%-BARU'
    ) AS v
  ),
  total_by_item AS (
    SELECT item_id, COALESCE(SUM(qty), 0) AS total_qty
    FROM public.inventory_balances
    GROUP BY item_id
  ),
  ready_by_item AS (
    SELECT b.item_id, COALESCE(SUM(b.qty), 0) AS ready_qty
    FROM public.inventory_balances b
    JOIN public.locations l ON l.id = b.location_id
    WHERE NOT (SELECT v FROM has_baru) OR upper(l.code) LIKE '%-BARU'
    GROUP BY b.item_id
  ),
  tx14 AS (
    SELECT jsonb_agg(
      jsonb_build_object('date', (d::date)::text, 'count', COALESCE(c.n, 0))
      ORDER BY d
    ) AS arr
    FROM generate_series(
      (SELECT d FROM today) - 13, (SELECT d FROM today), interval '1 day'
    ) AS d
    LEFT JOIN (
      SELECT transaction_date, count(*)::bigint AS n
      FROM public.inventory_transactions
      WHERE transaction_date BETWEEN (SELECT d FROM today) - 13 AND (SELECT d FROM today)
      GROUP BY transaction_date
    ) c ON c.transaction_date = d::date
  ),
  by_status AS (
    SELECT COALESCE(jsonb_agg(
      jsonb_build_object('status', status, 'count', n)
      ORDER BY first_code
    ), '[]'::jsonb) AS arr
    FROM (
      -- Urut kemunculan status mengikuti kode aset terawal (deterministik;
      -- min(uuid) tidak ada di Postgres, dan urutan id UUID acak tidak
      -- bermakna). Donat memakai warna per status, jadi urutan hanya
      -- memengaruhi urutan irisan, bukan angkanya.
      SELECT status, count(*)::bigint AS n, min(asset_code) AS first_code
      FROM public.assets
      WHERE archived = false
      GROUP BY status
    ) s
  ),
  loc_stock AS (
    SELECT COALESCE(jsonb_agg(
      jsonb_build_object('code', code, 'name', name, 'qty', qty)
      ORDER BY qty DESC, code ASC
    ), '[]'::jsonb) AS arr
    FROM (
      SELECT
        COALESCE(l.code, '—') AS code,
        COALESCE(l.name, 'Tanpa lokasi') AS name,
        COALESCE(SUM(b.qty), 0) AS qty
      FROM public.inventory_balances b
      LEFT JOIN public.locations l ON l.id = b.location_id
      GROUP BY l.id, l.code, l.name
      ORDER BY COALESCE(SUM(b.qty), 0) DESC, COALESCE(l.code, '—') ASC
      LIMIT 5
    ) t
  ),
  recent AS (
    SELECT COALESCE(jsonb_agg(
      jsonb_build_object(
        'id', id::text, 'doc_number', doc_number, 'type', type,
        'created_at', created_at
      )
      ORDER BY created_at DESC
    ), '[]'::jsonb) AS arr
    FROM (
      SELECT id, doc_number, type, created_at
      FROM public.inventory_transactions
      ORDER BY created_at DESC
      LIMIT 8
    ) t
  )
  SELECT jsonb_build_object(
    'total_stock', (SELECT COALESCE(SUM(qty), 0) FROM public.inventory_balances),
    'total_sku', (SELECT count(*) FROM public.inventory_items WHERE is_active = true),
    'total_value', (
      SELECT COALESCE(SUM(COALESCE(t.total_qty, 0) * COALESCE(i.purchase_price, 0)), 0)
      FROM public.inventory_items i
      LEFT JOIN total_by_item t ON t.item_id = i.id
      WHERE i.is_active = true
    ),
    'low_stock_count', (
      SELECT count(*)
      FROM public.inventory_items i
      LEFT JOIN ready_by_item r ON r.item_id = i.id
      WHERE i.is_active = true
        AND i.min_stock IS NOT NULL
        AND COALESCE(r.ready_qty, 0) < i.min_stock
    ),
    'review_count', (SELECT count(*) FROM public.requests WHERE status = 'diajukan'),
    'active_count', (
      SELECT count(*) FROM public.requests
      WHERE status IN ('disetujui', 'disetujui_sebagian', 'diproses')
    ),
    'pending_count', (
      SELECT count(*) FROM public.request_items
      WHERE item_status IN ('pending_sebagian', 'menunggu_stok')
    ),
    'inbound_today', (
      SELECT count(*) FROM public.inventory_transactions
      WHERE transaction_date = (SELECT d FROM today) AND type = 'in'
    ),
    'outbound_today', (
      SELECT count(*) FROM public.inventory_transactions
      WHERE transaction_date = (SELECT d FROM today) AND type = 'out'
    ),
    'tx14', (SELECT arr FROM tx14),
    'by_status', (SELECT arr FROM by_status),
    'recent', (SELECT arr FROM recent),
    'loc_stock', (SELECT arr FROM loc_stock)
  );
$$;

-- ---------------------------------------------------------------------------
-- 2. get_gudang_digital_stats() — semua angka GudangDigitalPage, 1 panggilan.
--    Semantik meniru PERSIS computeGudangDigital (src/lib/gudangDigital.ts):
--      * total_baru/retur/unready = SUM qty di lokasi berkode TEPAT
--        STOK-BARU / STOK-RETUR / STOK-UNREADY (lokasi gerai *-BARU tidak
--        masuk hitungan ini); total_stock = ketiganya dijumlah
--      * kritis = item aktif min_stock NOT NULL dgn stok SIAP PAKAI
--        (aturan -BARU yang sama seperti dashboard) < min_stock;
--        critical_top = 4 terendah (stok ASC, nama ASC)
--      * pending_items = baris request_items pending_sebagian/menunggu_stok;
--        pending_tickets = request_id berbeda
--      * inbound/outbound_month = SUM qty_change ledger yang transaksi
--        induknya bertipe in/out dan transaction_date dalam bulan berjalan
--        (outbound = -(SUM qty_change out), karena qty_change out negatif)
--      * tickets_done_month = requests selesai dalam bulan berjalan
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_gudang_digital_stats()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH
  today AS (
    SELECT (now() AT TIME ZONE 'Asia/Jakarta')::date AS d
  ),
  month_start AS (
    SELECT date_trunc('month', (SELECT d FROM today))::date AS d
  ),
  has_baru AS (
    SELECT EXISTS (
      SELECT 1 FROM public.locations WHERE upper(code) LIKE '%-BARU'
    ) AS v
  ),
  ready_by_item AS (
    SELECT b.item_id, COALESCE(SUM(b.qty), 0) AS ready_qty
    FROM public.inventory_balances b
    JOIN public.locations l ON l.id = b.location_id
    WHERE NOT (SELECT v FROM has_baru) OR upper(l.code) LIKE '%-BARU'
    GROUP BY b.item_id
  ),
  cond_totals AS (
    SELECT
      COALESCE(SUM(CASE WHEN upper(l.code) = 'STOK-BARU' THEN b.qty END), 0) AS baru,
      COALESCE(SUM(CASE WHEN upper(l.code) = 'STOK-RETUR' THEN b.qty END), 0) AS retur,
      COALESCE(SUM(CASE WHEN upper(l.code) = 'STOK-UNREADY' THEN b.qty END), 0) AS unready
    FROM public.inventory_balances b
    JOIN public.locations l ON l.id = b.location_id
  ),
  critical AS (
    SELECT i.id, i.name, COALESCE(r.ready_qty, 0) AS ready_qty, i.min_stock
    FROM public.inventory_items i
    LEFT JOIN ready_by_item r ON r.item_id = i.id
    WHERE i.is_active = true
      AND i.min_stock IS NOT NULL
      AND COALESCE(r.ready_qty, 0) < i.min_stock
  ),
  critical_top AS (
    SELECT COALESCE(jsonb_agg(
      jsonb_build_object(
        'id', id::text, 'name', name,
        'stock', ready_qty, 'buffer', min_stock
      )
      ORDER BY ready_qty ASC, name ASC
    ), '[]'::jsonb) AS arr
    FROM (
      SELECT id, name, ready_qty, min_stock FROM critical
      ORDER BY ready_qty ASC, name ASC
      LIMIT 4
    ) t
  ),
  month_moves AS (
    SELECT
      COALESCE(SUM(CASE WHEN t.type = 'in' THEN l.qty_change END), 0) AS inbound,
      COALESCE(SUM(CASE WHEN t.type = 'out' THEN -l.qty_change END), 0) AS outbound
    FROM public.inventory_ledger l
    JOIN public.inventory_transactions t ON t.id = l.transaction_id
    WHERE t.type IN ('in', 'out')
      AND t.transaction_date BETWEEN (SELECT d FROM month_start) AND (SELECT d FROM today)
  )
  SELECT jsonb_build_object(
    'total_baru', (SELECT baru FROM cond_totals),
    'total_retur', (SELECT retur FROM cond_totals),
    'total_unready', (SELECT unready FROM cond_totals),
    'total_stock', (
      SELECT baru + retur + unready FROM cond_totals
    ),
    'active_items', (SELECT count(*) FROM public.inventory_items WHERE is_active = true),
    'critical_count', (SELECT count(*) FROM critical),
    'critical_top', (SELECT arr FROM critical_top),
    'pending_items', (
      SELECT count(*) FROM public.request_items
      WHERE item_status IN ('pending_sebagian', 'menunggu_stok')
    ),
    'pending_tickets', (
      SELECT count(DISTINCT request_id) FROM public.request_items
      WHERE item_status IN ('pending_sebagian', 'menunggu_stok')
    ),
    'inbound_month', (SELECT inbound FROM month_moves),
    'outbound_month', (SELECT outbound FROM month_moves),
    'tickets_done_month', (
      SELECT count(*) FROM public.requests
      WHERE status = 'selesai'
        AND request_date BETWEEN (SELECT d FROM month_start) AND (SELECT d FROM today)
    )
  );
$$;

-- ---------------------------------------------------------------------------
-- 3. get_inventory_items_page() — Master/Persediaan, 1 RPC per halaman.
--    Semantik meniru PERSIS loadItems (InventoryListPage.tsx):
--      * tanpa filter is_active (semua item tampil)
--      * total_stock = SUM qty semua lokasi; stock_baru/retur = lokasi
--        berkode TEPAT STOK-BARU / STOK-RETUR; opening_baru/retur =
--        SUM COALESCE(opening_qty, qty) di lokasi itu, atau = stok kondisi
--        itu bila tidak ada baris saldo di lokasi itu sama sekali
--      * stock_status: total<=0 -> habis; total < (min_stock ?? 0) -> menipis;
--        selain itu aman
--      * urut nama ASC, id ASC (sama seperti query lama)
--      * pencarian (toleran, seperti DataTable): nama / SKU / merek /
--        barcode / nama kategori / kode satuan / status stok
--      * p_only_no_photo: hanya photo_url IS NULL (toggle "Tanpa Foto")
-- ---------------------------------------------------------------------------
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
      CASE
        WHEN COALESCE(a.total_stock, 0) <= 0 THEN 'habis'
        WHEN COALESCE(a.total_stock, 0) < COALESCE(i.min_stock, 0) THEN 'menipis'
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

-- ---------------------------------------------------------------------------
-- 4. get_requests_page() — Permintaan, 1 RPC per halaman (+ tab counts).
--    Semantik meniru PERSIS load() (RequestListPage.tsx):
--      * p_search = "Lacak Database": cocok bila ticket_no / request_number /
--        branch_name / branch_code cocok, ATAU ada baris request_items dgn
--        barcode / serial_number / resi / notes cocok. Pola lama: buang
--        karakter %, _ dan koma dari query, lalu ILIKE %...% (dipertahankan
--        persis, termasuk perilaku underscore yang ikut terbuang).
--      * p_table_search = kotak cari DataTable (toleran): no. permintaan /
--        tanggal / no tiket / gerai (+ kode gerai) / status
--      * filter tanggal request_date (dari/sampai) berlaku di kedua cabang
--      * tab_counts dihitung dari himpunan terfilter TANPA tab (sama seperti
--        client lama yang menghitung counts dari `rows` sebelum filter tab)
--      * urut request_date ASC, created_at ASC, id ASC
--      * p_export = true: abaikan paginasi, maks 5.000 baris (untuk Export
--        Rekap Excel yang memakai seluruh baris terfilter, bukan halaman)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_requests_page(
  p_search text DEFAULT '',
  p_table_search text DEFAULT '',
  p_date_from date DEFAULT NULL,
  p_date_to date DEFAULT NULL,
  p_tab text DEFAULT 'semua',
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
      regexp_replace(COALESCE(p_search, ''), '[%_,]', '', 'g') AS lacak,
      regexp_replace(lower(COALESCE(p_table_search, '')), '[\s_]+', '', 'g') AS q,
      lower(COALESCE(p_tab, 'semua')) AS tab,
      LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) AS size,
      GREATEST(COALESCE(p_page, 1), 1) AS page
  ),
  base AS (
    SELECT r.*
    FROM public.requests r, params pr
    WHERE (p_date_from IS NULL OR r.request_date >= p_date_from)
      AND (p_date_to IS NULL OR r.request_date <= p_date_to)
      AND (pr.lacak = '' OR (
        r.ticket_no ILIKE '%' || pr.lacak || '%'
        OR r.request_number ILIKE '%' || pr.lacak || '%'
        OR r.branch_name ILIKE '%' || pr.lacak || '%'
        OR COALESCE(r.branch_code, '') ILIKE '%' || pr.lacak || '%'
        OR EXISTS (
          SELECT 1 FROM public.request_items ri
          WHERE ri.request_id = r.id
            AND (
              COALESCE(ri.barcode, '') ILIKE '%' || pr.lacak || '%'
              OR COALESCE(ri.serial_number, '') ILIKE '%' || pr.lacak || '%'
              OR COALESCE(ri.resi, '') ILIKE '%' || pr.lacak || '%'
              OR COALESCE(ri.notes, '') ILIKE '%' || pr.lacak || '%'
            )
        )
      ))
      AND (pr.q = '' OR (
        strpos(regexp_replace(lower(COALESCE(r.request_number, '')), '[\s_]+', '', 'g'), pr.q) > 0
        OR strpos(regexp_replace(lower(COALESCE(r.request_date::text, '')), '[\s_]+', '', 'g'), pr.q) > 0
        OR strpos(regexp_replace(lower(COALESCE(r.ticket_no, '')), '[\s_]+', '', 'g'), pr.q) > 0
        OR strpos(regexp_replace(lower(COALESCE(r.branch_name, '')), '[\s_]+', '', 'g'), pr.q) > 0
        OR strpos(regexp_replace(lower(COALESCE(r.branch_code, '')), '[\s_]+', '', 'g'), pr.q) > 0
        OR strpos(regexp_replace(lower(COALESCE(r.status, '')), '[\s_]+', '', 'g'), pr.q) > 0
      ))
  ),
  tabbed AS (
    SELECT b.*
    FROM base b, params pr
    WHERE pr.tab = 'semua'
      OR (pr.tab = 'diajukan' AND b.status = 'diajukan')
      OR (pr.tab = 'aktif' AND b.status IN ('disetujui', 'disetujui_sebagian', 'diproses'))
      OR (pr.tab = 'selesai' AND b.status = 'selesai')
      OR (pr.tab = 'ditolak' AND b.status = 'ditolak')
  ),
  counts AS (
    SELECT
      count(*)::bigint AS semua,
      count(*) FILTER (WHERE status = 'diajukan')::bigint AS diajukan,
      count(*) FILTER (WHERE status IN ('disetujui', 'disetujui_sebagian', 'diproses'))::bigint AS aktif,
      count(*) FILTER (WHERE status = 'selesai')::bigint AS selesai,
      count(*) FILTER (WHERE status = 'ditolak')::bigint AS ditolak,
      (SELECT count(*)::bigint FROM tabbed) AS total_count
    FROM base
  ),
  paged AS (
    SELECT
      jsonb_build_object(
        'id', t.id::text,
        'request_number', t.request_number,
        'ticket_no', t.ticket_no,
        'request_date', t.request_date::text,
        'branch_name', t.branch_name,
        'branch_code', t.branch_code,
        'status', t.status,
        'requested_by', t.requested_by::text,
        'reviewed_by', t.reviewed_by::text,
        'reviewed_at', t.reviewed_at,
        'rejection_reason', t.rejection_reason,
        'notes', t.notes,
        'created_at', t.created_at,
        'updated_at', t.updated_at
      ) AS row_json,
      t.request_date AS sort_date,
      t.created_at AS sort_created,
      t.id AS sort_id
    FROM tabbed t
    ORDER BY t.request_date ASC, t.created_at ASC, t.id ASC
    LIMIT (CASE WHEN p_export THEN 5000 ELSE LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) END)
    OFFSET (CASE WHEN p_export THEN 0 ELSE (GREATEST(COALESCE(p_page, 1), 1) - 1) * LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) END)
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.sort_date ASC, p.sort_created ASC, p.sort_id ASC) FROM paged p), '[]'::jsonb),
    'total_count', (SELECT total_count FROM counts),
    'tab_counts', jsonb_build_object(
      'semua', (SELECT semua FROM counts),
      'diajukan', (SELECT diajukan FROM counts),
      'aktif', (SELECT aktif FROM counts),
      'selesai', (SELECT selesai FROM counts),
      'ditolak', (SELECT ditolak FROM counts)
    )
  );
$$;

-- ---------------------------------------------------------------------------
-- 5. get_pending_items_page() — Sisa Belum Terkirim, 1 RPC per halaman.
--    Semantik meniru PERSIS loadRows (PendingPartialPage.tsx):
--      * hanya item_status pending_sebagian / menunggu_stok
--      * sisa = dasar - qty_shipped, dgn dasar = qty_requested bila
--        menunggu_stok, selain itu qty_approved ?? qty_requested;
--        hanya sisa > 0 yang tampil
--      * jenis: menunggu_stok -> 'Menunggu Stok', selain itu 'Belum Terkirim'
--      * urut updated_at DESC, id DESC
--      * pencarian (toleran): no. permintaan / no tiket / gerai / SKU /
--        nama barang / resi / keterangan / jenis / sisa
--      * p_export = true: abaikan paginasi, maks 5.000 baris (Export Excel)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_pending_items_page(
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
      LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) AS size,
      GREATEST(COALESCE(p_page, 1), 1) AS page
  ),
  base AS (
    SELECT
      ri.id,
      ri.request_id,
      r.request_number,
      r.ticket_no,
      r.branch_name,
      it.sku,
      it.name AS item_name,
      ri.qty_requested,
      ri.qty_approved,
      ri.qty_shipped,
      (CASE
        WHEN ri.item_status = 'menunggu_stok' THEN ri.qty_requested
        ELSE COALESCE(ri.qty_approved, ri.qty_requested)
      END - ri.qty_shipped) AS sisa,
      ri.resi,
      (CASE WHEN ri.item_status = 'menunggu_stok' THEN 'Menunggu Stok' ELSE 'Belum Terkirim' END) AS jenis,
      ri.notes AS keterangan,
      ri.updated_at,
      regexp_replace(lower(COALESCE(r.request_number, '')), '[\s_]+', '', 'g') AS n_request_number,
      regexp_replace(lower(COALESCE(r.ticket_no, '')), '[\s_]+', '', 'g') AS n_ticket_no,
      regexp_replace(lower(COALESCE(r.branch_name, '')), '[\s_]+', '', 'g') AS n_branch_name,
      regexp_replace(lower(COALESCE(it.sku, '')), '[\s_]+', '', 'g') AS n_sku,
      regexp_replace(lower(COALESCE(it.name, '')), '[\s_]+', '', 'g') AS n_name,
      regexp_replace(lower(COALESCE(ri.resi, '')), '[\s_]+', '', 'g') AS n_resi,
      regexp_replace(lower(COALESCE(ri.notes, '')), '[\s_]+', '', 'g') AS n_keterangan,
      regexp_replace(lower(CASE WHEN ri.item_status = 'menunggu_stok' THEN 'Menunggu Stok' ELSE 'Belum Terkirim' END), '[\s_]+', '', 'g') AS n_jenis
    FROM public.request_items ri
    JOIN public.requests r ON r.id = ri.request_id
    JOIN public.inventory_items it ON it.id = ri.item_id
    WHERE ri.item_status IN ('pending_sebagian', 'menunggu_stok')
  ),
  filtered AS (
    SELECT b.*
    FROM base b, params pr
    WHERE b.sisa > 0
      AND (pr.q = '' OR (
        strpos(b.n_request_number, pr.q) > 0
        OR strpos(b.n_ticket_no, pr.q) > 0
        OR strpos(b.n_branch_name, pr.q) > 0
        OR strpos(b.n_sku, pr.q) > 0
        OR strpos(b.n_name, pr.q) > 0
        OR strpos(b.n_resi, pr.q) > 0
        OR strpos(b.n_keterangan, pr.q) > 0
        OR strpos(b.n_jenis, pr.q) > 0
        OR strpos(regexp_replace(lower(b.sisa::text), '[\s_]+', '', 'g'), pr.q) > 0
      ))
  ),
  totals AS (
    SELECT count(*)::bigint AS total_count FROM filtered
  ),
  paged AS (
    SELECT
      jsonb_build_object(
        'id', f.id::text,
        'request_id', f.request_id::text,
        'request_number', f.request_number,
        'ticket_no', f.ticket_no,
        'branch_name', f.branch_name,
        'sku', f.sku,
        'name', f.item_name,
        'qty_requested', f.qty_requested,
        'qty_approved', f.qty_approved,
        'qty_shipped', f.qty_shipped,
        'sisa', f.sisa,
        'resi', f.resi,
        'jenis', f.jenis,
        'keterangan', f.keterangan
      ) AS row_json,
      f.updated_at AS sort_updated,
      f.id AS sort_id
    FROM filtered f
    ORDER BY f.updated_at DESC, f.id DESC
    LIMIT (CASE WHEN p_export THEN 5000 ELSE LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) END)
    OFFSET (CASE WHEN p_export THEN 0 ELSE (GREATEST(COALESCE(p_page, 1), 1) - 1) * LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) END)
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.sort_updated DESC, p.sort_id DESC) FROM paged p), '[]'::jsonb),
    'total_count', (SELECT total_count FROM totals)
  );
$$;

-- ---------------------------------------------------------------------------
-- 6. get_daftar_barcode_rows() — Daftar Barcode Barang, 1 RPC per halaman.
--    Semantik meniru PERSIS buildDaftarBarcodeRows + filterDaftarBarcodeRows
--    (src/lib/daftarBarcode.ts) TANPA memuat seluruh inventory_unit_barcodes:
--      * satu baris per item aktif x {BARU, RETUR} (termasuk stok 0)
--      * stok_live = SUM qty di lokasi STOK-BARU / STOK-RETUR
--      * di_gudang/terkirim = hitung barcode dgn kondisi sama (UNREADY
--        diabaikan; status selain di_gudang/terkirim tidak dihitung)
--      * perlu_barcode = stok_live > 0 AND di_gudang = 0
--      * summary (total_terdaftar/di_gudang/terkirim/perlu_barcode) dihitung
--        dari SEMUA pasangan (tanpa filter) — sama seperti client lama
--      * pencarian (toleran): nama / SKU / barcode / referensi (PO)
--      * urut nama ASC, BARU sebelum RETUR
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_daftar_barcode_rows(
  p_search text DEFAULT '',
  p_kondisi text DEFAULT 'SEMUA',
  p_status text DEFAULT 'SEMUA',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH params AS (
    SELECT
      regexp_replace(lower(COALESCE(p_search, '')), '[\s_]+', '', 'g') AS q,
      upper(COALESCE(p_kondisi, 'SEMUA')) AS kondisi,
      upper(COALESCE(p_status, 'SEMUA')) AS status,
      LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 200) AS size,
      GREATEST(COALESCE(p_page, 1), 1) AS page
  ),
  stok AS (
    SELECT
      b.item_id,
      (CASE WHEN upper(l.code) = 'STOK-BARU' THEN 'BARU' ELSE 'RETUR' END) AS kondisi,
      COALESCE(SUM(b.qty), 0) AS qty
    FROM public.inventory_balances b
    JOIN public.locations l ON l.id = b.location_id
    WHERE upper(l.code) IN ('STOK-BARU', 'STOK-RETUR')
    GROUP BY b.item_id, (CASE WHEN upper(l.code) = 'STOK-BARU' THEN 'BARU' ELSE 'RETUR' END)
  ),
  agg AS (
    SELECT
      item_id,
      kondisi,
      count(*) FILTER (WHERE status = 'di_gudang')::bigint AS di_gudang,
      count(*) FILTER (WHERE status = 'terkirim')::bigint AS terkirim
    FROM public.inventory_unit_barcodes
    WHERE kondisi IN ('BARU', 'RETUR')
    GROUP BY item_id, kondisi
  ),
  pairs AS (
    SELECT
      i.id AS item_id,
      i.name AS item_name,
      i.sku AS item_sku,
      k.kondisi AS kondisi,
      COALESCE(s.qty, 0) AS stok_live,
      COALESCE(a.di_gudang, 0) AS di_gudang,
      COALESCE(a.terkirim, 0) AS terkirim,
      (COALESCE(s.qty, 0) > 0 AND COALESCE(a.di_gudang, 0) = 0) AS perlu_barcode,
      regexp_replace(lower(COALESCE(i.name, '')), '[\s_]+', '', 'g') AS n_name,
      regexp_replace(lower(COALESCE(i.sku, '')), '[\s_]+', '', 'g') AS n_sku
    FROM public.inventory_items i
    CROSS JOIN (VALUES ('BARU'), ('RETUR')) AS k(kondisi)
    LEFT JOIN stok s ON s.item_id = i.id AND s.kondisi = k.kondisi
    LEFT JOIN agg a ON a.item_id = i.id AND a.kondisi = k.kondisi
    WHERE i.is_active = true
  ),
  summary AS (
    SELECT
      (COALESCE(SUM(di_gudang), 0) + COALESCE(SUM(terkirim), 0))::bigint AS total_terdaftar,
      COALESCE(SUM(di_gudang), 0)::bigint AS total_di_gudang,
      COALESCE(SUM(terkirim), 0)::bigint AS total_terkirim,
      count(*) FILTER (WHERE perlu_barcode)::bigint AS perlu_barcode
    FROM pairs
  ),
  filtered AS (
    SELECT p.*
    FROM pairs p, params pr
    WHERE (pr.kondisi = 'SEMUA' OR p.kondisi = pr.kondisi)
      AND (pr.status = 'SEMUA'
        OR (pr.status = 'PERLU_BARCODE' AND p.perlu_barcode)
        OR (pr.status = 'DI_GUDANG' AND p.di_gudang > 0)
        OR (pr.status = 'TERKIRIM' AND p.terkirim > 0))
      AND (pr.q = '' OR (
        strpos(p.n_name, pr.q) > 0
        OR strpos(p.n_sku, pr.q) > 0
        OR EXISTS (
          SELECT 1 FROM public.inventory_unit_barcodes ub
          WHERE ub.item_id = p.item_id
            AND ub.kondisi = p.kondisi
            AND (
              strpos(regexp_replace(lower(COALESCE(ub.barcode, '')), '[\s_]+', '', 'g'), pr.q) > 0
              OR strpos(regexp_replace(lower(COALESCE(ub.referensi, '')), '[\s_]+', '', 'g'), pr.q) > 0
            )
        )
      ))
  ),
  totals AS (
    SELECT count(*)::bigint AS total_count FROM filtered
  ),
  paged AS (
    SELECT
      jsonb_build_object(
        'item_id', f.item_id::text,
        'item_name', f.item_name,
        'item_sku', f.item_sku,
        'kondisi', f.kondisi,
        'stok_live', f.stok_live,
        'di_gudang', f.di_gudang,
        'terkirim', f.terkirim,
        'perlu_barcode', f.perlu_barcode
      ) AS row_json,
      f.item_name AS sort_name,
      f.kondisi AS sort_kondisi
    FROM filtered f
    ORDER BY f.item_name ASC, (CASE WHEN f.kondisi = 'BARU' THEN 0 ELSE 1 END) ASC
    LIMIT LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 200)
    OFFSET (GREATEST(COALESCE(p_page, 1), 1) - 1) * LEAST(GREATEST(COALESCE(p_page_size, 20), 1), 200)
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.sort_name ASC, (CASE WHEN p.sort_kondisi = 'BARU' THEN 0 ELSE 1 END) ASC) FROM paged p), '[]'::jsonb),
    'total_count', (SELECT total_count FROM totals),
    'summary', jsonb_build_object(
      'total_terdaftar', (SELECT total_terdaftar FROM summary),
      'total_di_gudang', (SELECT total_di_gudang FROM summary),
      'total_terkirim', (SELECT total_terkirim FROM summary),
      'perlu_barcode', (SELECT perlu_barcode FROM summary)
    )
  );
$$;

-- ---------------------------------------------------------------------------
-- 7. get_stock_alerts() — Peringatan Stok, 1 RPC (tanpa paginasi: daftar
--    peringatan memang kecil; yang dihapus adalah 2 full-table load).
--    Semantik meniru PERSIS StockAlertsPage.tsx:
--      * hanya item aktif dgn min_stock > 0
--      * ready = SUM qty lokasi berakhiran -BARU bila ada lokasi -BARU,
--        selain itu seluruh stok; total = SUM qty semua lokasi; HANYA
--        qty > 0 yang dijumlah (saldo negatif/0 diabaikan)
--      * kritis bila safety_stock > 0 AND ready <= safety_stock;
--        waspada bila min_stock > 0 AND ready <= min_stock
--      * locations = nama lokasi (Gudang — Nama) yang qty-nya > 0
--      * urut: kritis dulu, lalu stok siap terkecil
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_stock_alerts()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH
  has_baru AS (
    SELECT EXISTS (
      SELECT 1 FROM public.locations WHERE upper(code) LIKE '%-BARU'
    ) AS v
  ),
  per_item AS (
    SELECT
      i.id,
      i.sku,
      i.name,
      i.brand,
      COALESCE(i.safety_stock, 0) AS safety_stock,
      COALESCE(i.min_stock, 0) AS min_stock,
      COALESCE(SUM(CASE WHEN b.qty > 0 THEN b.qty END), 0) AS total_stock,
      COALESCE(SUM(CASE WHEN b.qty > 0 AND (NOT (SELECT v FROM has_baru) OR upper(l.code) LIKE '%-BARU') THEN b.qty END), 0) AS ready_stock,
      COALESCE(string_agg(
        DISTINCT (CASE WHEN b.qty > 0 THEN
          CASE WHEN COALESCE(w.name, '') = '' THEN l.name
               ELSE w.name || ' — ' || l.name END
        END), ', ' ORDER BY (CASE WHEN b.qty > 0 THEN
          CASE WHEN COALESCE(w.name, '') = '' THEN l.name
               ELSE w.name || ' — ' || l.name END
        END)
      ), '') AS locations
    FROM public.inventory_items i
    LEFT JOIN public.inventory_balances b ON b.item_id = i.id
    LEFT JOIN public.locations l ON l.id = b.location_id
    LEFT JOIN public.warehouses w ON w.id = l.warehouse_id
    WHERE i.is_active = true AND i.min_stock > 0
    GROUP BY i.id, i.sku, i.name, i.brand, i.safety_stock, i.min_stock
  ),
  alerts AS (
    SELECT
      p.*,
      (CASE
        WHEN p.safety_stock > 0 AND p.ready_stock <= p.safety_stock THEN 'kritis'
        ELSE 'waspada'
      END) AS level
    FROM per_item p
    WHERE (p.safety_stock > 0 AND p.ready_stock <= p.safety_stock)
       OR (p.min_stock > 0 AND p.ready_stock <= p.min_stock)
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(
      jsonb_build_object(
        'id', a.id::text,
        'sku', a.sku,
        'name', a.name,
        'brand', a.brand,
        'ready_stock', a.ready_stock,
        'total_stock', a.total_stock,
        'safety_stock', a.safety_stock,
        'reorder_point', a.min_stock,
        'level', a.level,
        'locations', (CASE WHEN a.locations = '' THEN '—' ELSE a.locations END)
      )
      ORDER BY (CASE WHEN a.level = 'kritis' THEN 0 ELSE 1 END) ASC, a.ready_stock ASC, a.name ASC
    ) FROM alerts a), '[]'::jsonb)
  );
$$;

-- ---------------------------------------------------------------------------
-- 8. get_super_admin_stats() — angka agregat SuperAdminDashboardPage.
--    Yang sudah head-only (count user/aset/transaksi, 5 audit terakhir)
--    tetap di client; RPC ini hanya menggantikan 2 full-table load:
--      * total_value = SUM purchase_price aset non-arsip
--      * low_stock = 5 item aktif dgn min_stock NOT NULL yang selisih
--        (saldo total semua lokasi - min_stock) terendah
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_super_admin_stats()
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH bal_by_item AS (
    SELECT item_id, COALESCE(SUM(qty), 0) AS balance
    FROM public.inventory_balances
    GROUP BY item_id
  ),
  ranked AS (
    SELECT
      i.id, i.sku, i.name,
      COALESCE(b.balance, 0) AS balance,
      i.min_stock
    FROM public.inventory_items i
    LEFT JOIN bal_by_item b ON b.item_id = i.id
    WHERE i.is_active = true AND i.min_stock IS NOT NULL
    ORDER BY (COALESCE(b.balance, 0) - i.min_stock) ASC, i.id ASC
    LIMIT 5
  )
  SELECT jsonb_build_object(
    'total_value', (
      SELECT COALESCE(SUM(purchase_price), 0)
      FROM public.assets WHERE archived = false
    ),
    'low_stock', COALESCE((SELECT jsonb_agg(
      jsonb_build_object(
        'id', r.id::text, 'sku', r.sku, 'name', r.name,
        'balance', r.balance, 'min_stock', r.min_stock
      )
      ORDER BY (r.balance - r.min_stock) ASC, r.id ASC
    ) FROM ranked r), '[]'::jsonb)
  );
$$;

-- ---------------------------------------------------------------------------
-- 9. get_transaction_history_page() — Riwayat Transaksi, 1 RPC per halaman.
--    Semantik meniru PERSIS TransactionHistoryPage.tsx (dua tampilan):
--    DOKUMEN:
--      * item_names = nama + SKU tiap baris transaksi, digabung ", ",
--        urut created_at DESC, id DESC (sama seperti loadItemNames)
--      * location_text = "Asal → Tujuan", tiap sisi "Gudang — Nama" atau
--        "Nama" bila tanpa gudang, atau "—" bila tanpa lokasi
--      * filter tipe/status persis kolom; pencarian (toleran): no dokumen /
--        tanggal / nama barang / tipe / status / lokasi / created_by
--      * urut created_at DESC, id DESC
--    BARIS:
--      * join INNER ke transaksi & barang (baris tanpa pasangan terbuang)
--      * item_name = "Nama SKU"; type_label = label Indonesia
--        (Barang Masuk / Barang Keluar / Transfer / Penyesuaian /
--        Stock Opname / Retur)
--      * filter tipe/status dari transaksi induk; pencarian (toleran):
--        tanggal / nama barang / qty / label tipe / resi / gerai /
--        status aset / no dokumen
--      * urut created_at DESC, id DESC
--      * p_export = true: abaikan paginasi, maks 5.000 baris (Export CSV)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_transaction_history_page(
  p_view text DEFAULT 'dokumen',
  p_type text DEFAULT '',
  p_status text DEFAULT '',
  p_search text DEFAULT '',
  p_page integer DEFAULT 1,
  p_page_size integer DEFAULT 10,
  p_export boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  WITH params AS (
    SELECT
      lower(COALESCE(p_view, 'dokumen')) AS view,
      regexp_replace(lower(COALESCE(p_search, '')), '[\s_]+', '', 'g') AS q,
      LEAST(GREATEST(COALESCE(p_page_size, 10), 1), 200) AS size,
      GREATEST(COALESCE(p_page, 1), 1) AS page
  ),
  loc_text AS (
    SELECT
      l.id,
      CASE WHEN COALESCE(w.name, '') = '' THEN l.name
           ELSE w.name || ' — ' || l.name END AS label
    FROM public.locations l
    LEFT JOIN public.warehouses w ON w.id = l.warehouse_id
  ),
  doc_base AS (
    SELECT
      t.*,
      COALESCE((
        SELECT string_agg(it.name || ' (' || it.sku || ')', ', ' ORDER BY ti.created_at DESC, ti.id DESC)
        FROM public.inventory_transaction_items ti
        JOIN public.inventory_items it ON it.id = ti.item_id
        WHERE ti.transaction_id = t.id
      ), '') AS item_names,
      COALESCE(src.label, '—') || ' → ' || COALESCE(dst.label, '—') AS location_text,
      regexp_replace(lower(COALESCE(t.doc_number, '')), '[\s_]+', '', 'g') AS n_doc,
      regexp_replace(lower(COALESCE(t.transaction_date::text, '')), '[\s_]+', '', 'g') AS n_date,
      regexp_replace(lower(COALESCE((
        SELECT string_agg(it.name || ' (' || it.sku || ')', ', ' ORDER BY ti.created_at DESC, ti.id DESC)
        FROM public.inventory_transaction_items ti
        JOIN public.inventory_items it ON it.id = ti.item_id
        WHERE ti.transaction_id = t.id
      ), '')), '[\s_]+', '', 'g') AS n_items,
      regexp_replace(lower(COALESCE(t.type, '')), '[\s_]+', '', 'g') AS n_type,
      regexp_replace(lower(COALESCE(t.status, '')), '[\s_]+', '', 'g') AS n_status,
      regexp_replace(lower(COALESCE(src.label, '—') || ' → ' || COALESCE(dst.label, '—')), '[\s_]+', '', 'g') AS n_loc,
      regexp_replace(lower(COALESCE(t.created_by::text, '')), '[\s_]+', '', 'g') AS n_created_by
    FROM public.inventory_transactions t
    LEFT JOIN loc_text src ON src.id = t.source_location_id
    LEFT JOIN loc_text dst ON dst.id = t.dest_location_id
  ),
  doc_filtered AS (
    SELECT d.*
    FROM doc_base d, params pr
    WHERE (p_type = '' OR d.type = p_type)
      AND (p_status = '' OR d.status = p_status)
      AND (pr.q = '' OR (
        strpos(d.n_doc, pr.q) > 0
        OR strpos(d.n_date, pr.q) > 0
        OR strpos(d.n_items, pr.q) > 0
        OR strpos(d.n_type, pr.q) > 0
        OR strpos(d.n_status, pr.q) > 0
        OR strpos(d.n_loc, pr.q) > 0
        OR strpos(d.n_created_by, pr.q) > 0
      ))
  ),
  line_base AS (
    SELECT
      ti.id,
      ti.qty,
      ti.resi,
      ti.gerai,
      ti.status_aset,
      ti.notes,
      ti.created_at,
      t.doc_number,
      t.transaction_date,
      t.type AS tx_type,
      t.status AS tx_status,
      it.sku,
      it.name AS item_name,
      (it.name || ' ' || it.sku) AS item_name_full,
      (CASE t.type
        WHEN 'in' THEN 'Barang Masuk'
        WHEN 'out' THEN 'Barang Keluar'
        WHEN 'transfer' THEN 'Transfer'
        WHEN 'adjust' THEN 'Penyesuaian'
        WHEN 'opname' THEN 'Stock Opname'
        WHEN 'return' THEN 'Retur'
        ELSE t.type
      END) AS type_label,
      regexp_replace(lower(COALESCE(ti.created_at::text, '')), '[\s_]+', '', 'g') AS n_created,
      regexp_replace(lower(COALESCE(it.name, '') || ' ' || COALESCE(it.sku, '')), '[\s_]+', '', 'g') AS n_item,
      regexp_replace(lower(COALESCE(ti.qty::text, '')), '[\s_]+', '', 'g') AS n_qty,
      regexp_replace(lower(CASE t.type
        WHEN 'in' THEN 'Barang Masuk'
        WHEN 'out' THEN 'Barang Keluar'
        WHEN 'transfer' THEN 'Transfer'
        WHEN 'adjust' THEN 'Penyesuaian'
        WHEN 'opname' THEN 'Stock Opname'
        WHEN 'return' THEN 'Retur'
        ELSE t.type
      END), '[\s_]+', '', 'g') AS n_type_label,
      regexp_replace(lower(COALESCE(ti.resi, '')), '[\s_]+', '', 'g') AS n_resi,
      regexp_replace(lower(COALESCE(ti.gerai, '')), '[\s_]+', '', 'g') AS n_gerai,
      regexp_replace(lower(COALESCE(ti.status_aset, '')), '[\s_]+', '', 'g') AS n_status_aset,
      regexp_replace(lower(COALESCE(t.doc_number, '')), '[\s_]+', '', 'g') AS n_doc
    FROM public.inventory_transaction_items ti
    JOIN public.inventory_transactions t ON t.id = ti.transaction_id
    JOIN public.inventory_items it ON it.id = ti.item_id
  ),
  line_filtered AS (
    SELECT l.*
    FROM line_base l, params pr
    WHERE (p_type = '' OR l.tx_type = p_type)
      AND (p_status = '' OR l.tx_status = p_status)
      AND (pr.q = '' OR (
        strpos(l.n_created, pr.q) > 0
        OR strpos(l.n_item, pr.q) > 0
        OR strpos(l.n_qty, pr.q) > 0
        OR strpos(l.n_type_label, pr.q) > 0
        OR strpos(l.n_resi, pr.q) > 0
        OR strpos(l.n_gerai, pr.q) > 0
        OR strpos(l.n_status_aset, pr.q) > 0
        OR strpos(l.n_doc, pr.q) > 0
      ))
  ),
  doc_total AS (SELECT count(*)::bigint AS n FROM doc_filtered),
  line_total AS (SELECT count(*)::bigint AS n FROM line_filtered),
  doc_paged AS (
    SELECT
      jsonb_build_object(
        'id', d.id::text,
        'doc_number', d.doc_number,
        'type', d.type,
        'status', d.status,
        'transaction_date', d.transaction_date::text,
        'source_location_id', d.source_location_id::text,
        'dest_location_id', d.dest_location_id::text,
        'reference', d.reference,
        'notes', d.notes,
        'idempotency_key', d.idempotency_key,
        'created_by', d.created_by::text,
        'posted_at', d.posted_at,
        'reversed_at', d.reversed_at,
        'reversal_of', d.reversal_of::text,
        'reversal_reason', d.reversal_reason,
        'created_at', d.created_at,
        'updated_at', d.updated_at,
        'surat_jalan_url', d.surat_jalan_url,
        'item_names', d.item_names,
        'location_text', d.location_text
      ) AS row_json,
      d.created_at AS sort_created,
      d.id AS sort_id
    FROM doc_filtered d
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT (CASE WHEN p_export THEN 5000 ELSE LEAST(GREATEST(COALESCE(p_page_size, 10), 1), 200) END)
    OFFSET (CASE WHEN p_export THEN 0 ELSE (GREATEST(COALESCE(p_page, 1), 1) - 1) * LEAST(GREATEST(COALESCE(p_page_size, 10), 1), 200) END)
  ),
  line_paged AS (
    SELECT
      jsonb_build_object(
        'id', l.id::text,
        'qty', l.qty,
        'resi', l.resi,
        'gerai', l.gerai,
        'status_aset', l.status_aset,
        'notes', l.notes,
        'created_at', l.created_at,
        'doc_number', l.doc_number,
        'transaction_date', l.transaction_date::text,
        'tx_type', l.tx_type,
        'tx_status', l.tx_status,
        'sku', l.sku,
        'item_name', l.item_name,
        'item_name_full', l.item_name_full,
        'type_label', l.type_label
      ) AS row_json,
      l.created_at AS sort_created,
      l.id AS sort_id
    FROM line_filtered l
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT (CASE WHEN p_export THEN 5000 ELSE LEAST(GREATEST(COALESCE(p_page_size, 10), 1), 200) END)
    OFFSET (CASE WHEN p_export THEN 0 ELSE (GREATEST(COALESCE(p_page, 1), 1) - 1) * LEAST(GREATEST(COALESCE(p_page_size, 10), 1), 200) END)
  )
  SELECT CASE WHEN (SELECT view FROM params) = 'baris' THEN jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.sort_created DESC, p.sort_id DESC) FROM line_paged p), '[]'::jsonb),
    'total_count', (SELECT n FROM line_total)
  ) ELSE jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.sort_created DESC, p.sort_id DESC) FROM doc_paged p), '[]'::jsonb),
    'total_count', (SELECT n FROM doc_total)
  ) END;
$$;

-- ---------------------------------------------------------------------------
-- Grants — mengikuti get_transaction_log: hanya authenticated yang boleh
-- memanggil RPC baca ini (SECURITY INVOKER, jadi RLS pemanggil tetap berlaku).
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.get_dashboard_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_dashboard_stats() TO authenticated;
REVOKE ALL ON FUNCTION public.get_gudang_digital_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_gudang_digital_stats() TO authenticated;
REVOKE ALL ON FUNCTION public.get_inventory_items_page(text, boolean, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_inventory_items_page(text, boolean, integer, integer) TO authenticated;
REVOKE ALL ON FUNCTION public.get_requests_page(text, text, date, date, text, integer, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_requests_page(text, text, date, date, text, integer, integer, boolean) TO authenticated;
REVOKE ALL ON FUNCTION public.get_pending_items_page(text, integer, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_pending_items_page(text, integer, integer, boolean) TO authenticated;
REVOKE ALL ON FUNCTION public.get_daftar_barcode_rows(text, text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_daftar_barcode_rows(text, text, text, integer, integer) TO authenticated;
REVOKE ALL ON FUNCTION public.get_stock_alerts() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_stock_alerts() TO authenticated;
REVOKE ALL ON FUNCTION public.get_super_admin_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_super_admin_stats() TO authenticated;
REVOKE ALL ON FUNCTION public.get_transaction_history_page(text, text, text, text, integer, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_transaction_history_page(text, text, text, text, integer, integer, boolean) TO authenticated;
