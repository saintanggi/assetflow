-- =============================================================================
-- 20261210000009 — Fase 3 kelompok C: validasi server & jejak audit (S-9,
-- S-12, S-17, R-15, S-20, R-8, R-9). Semua perubahan digabung di migrasi ini.
-- IDEMPOTEN: CREATE OR REPLACE / DROP ... IF EXISTS / IF NOT EXISTS.
-- Tidak ada perubahan skema tabel; hanya definisi ulang RPC + 2 perubahan
-- pemanggil di client (p_require_proof) + peringatan export di UI.
--
-- S-9  post_inventory_transaction: validasi qty di server (dulu hanya client).
-- S-12 post_inventory_transaction: Foto Surat Jalan wajib di server untuk
--      in/out (dulu hanya client). Parameter baru p_require_proof (default
--      true); jalur sah tanpa foto mengeset false secara eksplisit (lihat
--      komentar di fungsi + tiap pemanggil).
-- S-17 Jejak audit eksplisit (satu baris audit_logs ringkasan) di tiap RPC
--      hapus permanen: delete_inventory_item, _admin_purge_inventory_transactions
--      (mencakup admin_delete_inventory_transaction yang mendelegasikan ke
--      sini — TIDAK ditulis baris kedua di pemanggil), admin_delete_request_item,
--      cancel_pending_request_item.
--      TIDAK diubah: void_inventory_transaction — SUDAH menulis baris audit
--      'VOID' lengkap (snapshot transaksi+item+ledger) sejak 20261126000001;
--      menambah satu lagi hanya akan mendobel jejak (temuan S-17 di laporan
--      audit mengutip versi lamanya 20261102000002).
-- R-15 delete_inventory_item: tolak bila masih ada barcode unit terdaftar.
-- S-20 get_transaction_log: kembalikan flag export_truncated saat export
--      (total_count sudah dikembalikan sejak awal); UI menampilkan peringatan.
-- R-8  search_public_inventory: clamp p_limit maks 100, p_offset >= 0.
-- R-9  get_transaction_log: clamp p_page_size maks 200 (client memakai 50);
--      batas export 50000 tetap hanya untuk p_export.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- S-9 + S-12: post_inventory_transaction (versi final dari 20261123000001,
-- dibuat ulang dengan validasi qty + foto bukti + parameter p_require_proof).
--
-- Validasi qty mengikuti SEMANTIK _apply_posted_effects (jangan diubah
-- sepihak): in/out/return/transfer qty harus > 0; adjust/opname qty adalah
-- delta bertanda (negatif = mengurangi stok, hanya 0 yang ditolak).
-- Bedanya dengan _apply_posted_effects: penolakan di sini MENYEBUT NAMA
-- BARANG, bukan sekadar tipe transaksi.
--
-- Jalur pemanggil RPC ini (diperiksa 10 Des 2026):
--   * TransactionForm (form manual) — in/out/transfer/adjust: mengirim
--     foto (client sudah mewajibkan untuk in/out); p_require_proof
--     default true, tidak perlu perubahan.
--   * ReceivePage Gas template (Barang Masuk massal) — tipe in, TANPA foto:
--     mengeset p_require_proof = false. Penyimpangan desain S-2 (template
--     bulk memang tidak meminta foto) — pengecualian dipertahankan apa
--     adanya sampai ada keputusan Anggi; JANGAN diubah di sini.
--   * KartuStokPage postGroup — in/out, TANPA foto: mengeset
--     p_require_proof = false. Kartu Stok adalah koreksi admin atas kartu
--     stok (tanpa surat jalan) — "koreksi admin" memang opsional per
--     komentar migrasi 20261123000001.
--   * StokKondisiPage "Selesai servis" — tipe transfer (bukan in/out),
--     aturan foto tidak berlaku; tidak perlu perubahan.
-- Jalur yang TIDAK memanggil RPC ini (tidak terpengaruh):
--   * Kirim Cepat / upload dokumen pengiriman — memakai ship_request_items.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.post_inventory_transaction(text, text, date, uuid, uuid, text, text, jsonb);
DROP FUNCTION IF EXISTS public.post_inventory_transaction(text, text, date, uuid, uuid, text, text, jsonb, text);
-- Baris ini juga penting untuk idempotensi: jalankan ulang migrasi harus
-- bisa membuat ulang varian 10-argumen ini sendiri.
DROP FUNCTION IF EXISTS public.post_inventory_transaction(text, text, date, uuid, uuid, text, text, jsonb, text, boolean);
CREATE FUNCTION public.post_inventory_transaction(
  p_idempotency_key text,
  p_type text,
  p_transaction_date date,
  p_source_location_id uuid,
  p_dest_location_id uuid,
  p_reference text,
  p_notes text,
  p_items jsonb,
  p_surat_jalan_url text DEFAULT NULL,
  p_require_proof boolean DEFAULT true
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_key      text := COALESCE(
                       NULLIF(btrim(COALESCE(p_idempotency_key, '')), ''),
                       'auto-' || gen_random_uuid()::text);
  v_existing text;
  v_txn_id   uuid;
  v_doc      text;
  v_req      text;
  v_prefix   text;
  v_el       jsonb;
  v_qty      numeric;
  v_item_name text;
BEGIN
  IF p_type NOT IN ('in', 'out', 'transfer', 'adjust', 'opname', 'return') THEN
    RAISE EXCEPTION 'Tipe transaksi tidak valid: %', p_type;
  END IF;

  v_req := public._txn_required_permission(p_type);
  IF NOT public.has_permission(v_req) THEN
    RAISE EXCEPTION 'Izin ditolak: butuh permission % untuk transaksi tipe %', v_req, p_type;
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array'
     OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Daftar item transaksi kosong';
  END IF;

  -- S-9: validasi qty di server, menyebut nama barang. Dijalankan sebelum
  -- insert apa pun, jadi penolakan tidak meninggalkan jejak setengah jadi.
  FOR v_el IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    BEGIN
      v_qty := (v_el ->> 'qty')::numeric;
    EXCEPTION WHEN invalid_text_representation OR datatype_mismatch THEN
      v_qty := NULL;
    END;
    BEGIN
      SELECT name INTO v_item_name
        FROM public.inventory_items
       WHERE id = NULLIF(v_el ->> 'item_id', '')::uuid;
    EXCEPTION WHEN invalid_text_representation OR datatype_mismatch THEN
      v_item_name := NULL;
    END;
    IF v_qty IS NULL THEN
      RAISE EXCEPTION 'Qty kosong/tidak valid untuk barang % pada transaksi tipe %',
        COALESCE(v_item_name, NULLIF(v_el ->> 'item_id', ''), '(barang tidak dikenal)'), p_type;
    ELSIF p_type IN ('in', 'out', 'return', 'transfer') AND v_qty <= 0 THEN
      RAISE EXCEPTION 'Qty harus lebih dari 0 untuk barang % (qty: %) pada transaksi tipe %',
        COALESCE(v_item_name, NULLIF(v_el ->> 'item_id', ''), '(barang tidak dikenal)'), v_qty, p_type;
    ELSIF p_type IN ('adjust', 'opname') AND v_qty = 0 THEN
      RAISE EXCEPTION 'Qty tidak boleh 0 untuk barang % pada transaksi tipe % (adjust/opname memakai delta bertanda: negatif mengurangi stok)',
        COALESCE(v_item_name, NULLIF(v_el ->> 'item_id', ''), '(barang tidak dikenal)'), p_type;
    END IF;
  END LOOP;

  -- S-12: Foto Surat Jalan wajib untuk Barang Masuk/Keluar bila
  -- p_require_proof (default true). Jalur sah tanpa foto mengeset
  -- p_require_proof = false secara eksplisit (lihat komentar di atas).
  IF p_type IN ('in', 'out') AND p_require_proof
     AND NULLIF(btrim(COALESCE(p_surat_jalan_url, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Foto Surat Jalan wajib dilampirkan untuk %',
      CASE WHEN p_type = 'in' THEN 'Barang Masuk' ELSE 'Barang Keluar' END;
  END IF;

  IF p_type = 'in' AND (p_dest_location_id IS NULL OR p_source_location_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Barang masuk: dest_location wajib diisi, source_location harus kosong';
  END IF;
  IF p_type = 'out' AND (p_source_location_id IS NULL OR p_dest_location_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Barang keluar: source_location wajib diisi, dest_location harus kosong';
  END IF;
  IF p_type = 'transfer'
     AND (p_source_location_id IS NULL OR p_dest_location_id IS NULL
          OR p_source_location_id = p_dest_location_id) THEN
    RAISE EXCEPTION 'Transfer: source & dest wajib diisi dan harus berbeda';
  END IF;
  IF p_type IN ('adjust', 'opname')
     AND (p_source_location_id IS NULL) = (p_dest_location_id IS NULL) THEN
    RAISE EXCEPTION 'Adjust/opname: isi tepat satu lokasi (source atau dest)';
  END IF;
  IF p_type = 'return' AND (p_dest_location_id IS NULL OR p_source_location_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Retur: dest_location wajib diisi, source_location harus kosong';
  END IF;

  SELECT doc_number INTO v_existing
  FROM public.inventory_transactions
  WHERE idempotency_key = v_key;
  IF FOUND THEN
    RETURN v_existing;
  END IF;

  v_prefix := CASE p_type
    WHEN 'in' THEN 'IN' WHEN 'out' THEN 'OUT' WHEN 'transfer' THEN 'TRF'
    WHEN 'adjust' THEN 'ADJ' WHEN 'opname' THEN 'OPN' WHEN 'return' THEN 'RTN'
  END;
  v_doc := public.next_doc_number(v_prefix);

  BEGIN
    INSERT INTO public.inventory_transactions (
      doc_number, type, status, transaction_date,
      source_location_id, dest_location_id,
      reference, notes, idempotency_key, created_by, posted_at,
      surat_jalan_url
    )
    VALUES (
      v_doc, p_type, 'posted', COALESCE(p_transaction_date, CURRENT_DATE),
      p_source_location_id, p_dest_location_id,
      NULLIF(btrim(COALESCE(p_reference, '')), ''),
      NULLIF(btrim(COALESCE(p_notes, '')), ''),
      v_key, auth.uid(), now(),
      NULLIF(btrim(COALESCE(p_surat_jalan_url, '')), '')
    )
    RETURNING id INTO v_txn_id;
  EXCEPTION WHEN unique_violation THEN
    SELECT doc_number INTO v_existing
    FROM public.inventory_transactions
    WHERE idempotency_key = v_key;
    IF FOUND THEN
      RETURN v_existing;
    END IF;
    RAISE;
  END;

  INSERT INTO public.inventory_transaction_items
    (transaction_id, item_id, qty, unit_price, notes, resi, gerai, status_aset)
  SELECT
    v_txn_id,
    NULLIF(e ->> 'item_id', '')::uuid,
    (e ->> 'qty')::numeric,
    NULLIF(e ->> 'unit_price', '')::numeric,
    NULLIF(btrim(COALESCE(e ->> 'notes', '')), ''),
    NULLIF(btrim(COALESCE(e ->> 'resi', '')), ''),
    NULLIF(btrim(COALESCE(e ->> 'gerai', '')), ''),
    NULLIF(btrim(COALESCE(e ->> 'status_aset', '')), '')
  FROM jsonb_array_elements(p_items) AS e;

  PERFORM public._apply_posted_effects(v_txn_id);

  RETURN v_doc;
END;
$function$;

REVOKE ALL ON FUNCTION public.post_inventory_transaction(text, text, date, uuid, uuid, text, text, jsonb, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.post_inventory_transaction(text, text, date, uuid, uuid, text, text, jsonb, text, boolean) TO authenticated;

-- ---------------------------------------------------------------------------
-- S-17 + R-15: delete_inventory_item (versi final dari 20261106000001).
-- R-15: tolak bila barang masih punya barcode unit terdaftar (dulu tidak
-- diperiksa — barang bisa terhapus sementara inventory_unit_barcodes masih
-- mengacu ke item_id-nya). S-17: tulis satu baris audit_logs ringkasan
-- (trigger trg_audit_inventory_items sudah mencatat DELETE baris barangnya;
-- baris ini tambahan ringkasan: siapa, barang apa, berapa saldo nol yang
-- ikut terhapus).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_inventory_item(p_item_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_sku text;
  v_name text;
  v_stock numeric(15,3);
  v_req int;
  v_ledger int;
  v_txn int;
  v_po int;
  v_opname int;
  v_label int;
  v_barcode int;
  v_balances int := 0;
  v_parts text[] := '{}';
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Hanya super admin yang bisa menghapus master barang';
  END IF;

  SELECT sku, name INTO v_sku, v_name
    FROM public.inventory_items WHERE id = p_item_id;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Barang tidak ditemukan';
  END IF;

  -- Stok harus nol di semua lokasi (nilai mutlak, supaya +5/-5 tidak lolos).
  SELECT COALESCE(SUM(ABS(qty)), 0) INTO v_stock
    FROM public.inventory_balances WHERE item_id = p_item_id;
  IF v_stock > 0 THEN
    RAISE EXCEPTION 'Tidak bisa dihapus: % (%) masih ada stok % — nol-kan dulu lewat Atur Stok',
      v_name, COALESCE(v_sku, '-'), v_stock;
  END IF;

  -- Riwayat pemakaian di tabel lain (FK RESTRICT semua — dicek dulu supaya
  -- pesannya jelas, bukan error constraint).
  SELECT COUNT(*) INTO v_req FROM public.request_items WHERE item_id = p_item_id;
  SELECT COUNT(*) INTO v_ledger FROM public.inventory_ledger WHERE item_id = p_item_id;
  SELECT COUNT(*) INTO v_txn FROM public.inventory_transaction_items WHERE item_id = p_item_id;
  SELECT COUNT(*) INTO v_po FROM public.purchase_order_items WHERE item_id = p_item_id;
  SELECT COUNT(*) INTO v_opname FROM public.stock_count_items WHERE item_id = p_item_id;
  SELECT COUNT(*) INTO v_label FROM public.qr_label_batches WHERE item_id = p_item_id;
  -- R-15: barcode unit per unit (inventory_unit_barcodes) ikut dicek.
  SELECT COUNT(*) INTO v_barcode FROM public.inventory_unit_barcodes WHERE item_id = p_item_id;

  IF v_req > 0 THEN v_parts := v_parts || (v_req || ' permintaan'); END IF;
  IF v_ledger > 0 THEN v_parts := v_parts || (v_ledger || ' log transaksi'); END IF;
  IF v_txn > 0 THEN v_parts := v_parts || (v_txn || ' baris transaksi'); END IF;
  IF v_po > 0 THEN v_parts := v_parts || (v_po || ' baris PO'); END IF;
  IF v_opname > 0 THEN v_parts := v_parts || (v_opname || ' baris opname'); END IF;
  IF v_label > 0 THEN v_parts := v_parts || (v_label || ' label'); END IF;
  IF v_barcode > 0 THEN v_parts := v_parts || (v_barcode || ' barcode unit'); END IF;
  IF array_length(v_parts, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'Tidak bisa dihapus: % (%) sudah dipakai (%). Nonaktifkan saja lewat kolom Aktif.',
      v_name, COALESCE(v_sku, '-'), array_to_string(v_parts, ', ');
  END IF;

  -- Saldo nol dihapus dulu (RESTRICT), baru barangnya.
  DELETE FROM public.inventory_balances WHERE item_id = p_item_id;
  GET DIAGNOSTICS v_balances = ROW_COUNT;
  DELETE FROM public.inventory_items WHERE id = p_item_id;

  -- S-17: jejak audit eksplisit (ringkasan).
  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, old_data)
  VALUES (
    auth.uid(), 'DELETE', 'inventory_items', p_item_id::text,
    jsonb_build_object(
      'sku', v_sku,
      'name', v_name,
      'balances_deleted', v_balances
    )
  );

  RETURN jsonb_build_object('deleted', true, 'sku', v_sku, 'name', v_name);
END;
$$;
REVOKE ALL ON FUNCTION public.delete_inventory_item(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_inventory_item(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- S-17: _admin_purge_inventory_transactions (versi final dari 20261016000035).
-- Satu baris audit_logs ringkasan di tiap purge. Baris inventory_ledger
-- TIDAK dicakup trigger trg_audit_* (hanya inventory_transactions dkk.),
-- jadi tanpa baris ini detail ledger yang di-purge hilang tanpa jejak.
-- Baris ini JUGA menjadi jejak untuk admin_delete_inventory_transaction
-- (yang mendelegasikan ke fungsi ini) dan untuk trigger purge saat sebuah
-- permintaan dihapus — jangan tulis baris kedua di pemanggil.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._admin_purge_inventory_transactions(p_root_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_target_ids    uuid[];
  v_expected      integer;
  v_deleted       integer;
  v_ledger_deleted integer := 0;
  v_total         integer := 0;
  v_docs          text[];
  v_refs          text[];
BEGIN
  IF NOT (public.is_super_admin() OR public.is_service_role()) THEN
    RAISE EXCEPTION 'Hanya Super Admin yang boleh menghapus histori transaksi';
  END IF;

  -- Tutup semua ketergantungan: reversal (FK reversal_of) dan koreksi manual
  -- (reference KOREKSI-ADMIN/<transaction_id>), termasuk rantai lanjutannya.
  WITH RECURSIVE related(id) AS (
    SELECT unnest(COALESCE(p_root_ids, ARRAY[]::uuid[]))
    UNION
    SELECT child.id
      FROM public.inventory_transactions child
      JOIN related parent
        ON child.reversal_of = parent.id
        OR child.reference = 'KOREKSI-ADMIN/' || parent.id::text
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_target_ids
    FROM related;

  v_expected := cardinality(v_target_ids);
  IF v_expected = 0 THEN
    RETURN jsonb_build_object('transactions_deleted', 0, 'ledger_rows_deleted', 0);
  END IF;

  -- Kumpulkan nomor dokumen/referensi untuk jejak audit (S-17) sebelum
  -- barisnya dihapus.
  SELECT COALESCE(array_agg(doc_number ORDER BY doc_number), ARRAY[]::text[]),
         COALESCE(array_agg(DISTINCT reference ORDER BY reference), ARRAY[]::text[])
    INTO v_docs, v_refs
    FROM public.inventory_transactions
   WHERE id = ANY(v_target_ids);

  -- Kunci transaksi target sebelum membaca net efek ledger.
  PERFORM t.id
    FROM public.inventory_transactions t
   WHERE t.id = ANY(v_target_ids)
   ORDER BY t.id
   FOR UPDATE;

  -- Pulihkan saldo bersih tanpa membuat transaksi IN/OUT atau ledger baru.
  -- Jika stok dari pengiriman ini sudah terpakai di transaksi berikutnya,
  -- selisih yang dihapus dapat membuat saldo lokasi menjadi negatif.
  INSERT INTO public.inventory_balances (item_id, location_id, qty)
  SELECT item_id, location_id, -SUM(qty_change)
    FROM public.inventory_ledger
   WHERE transaction_id = ANY(v_target_ids)
   GROUP BY item_id, location_id
  ON CONFLICT (item_id, location_id)
  DO UPDATE SET qty = public.inventory_balances.qty + EXCLUDED.qty,
                updated_at = now();

  DELETE FROM public.inventory_ledger
   WHERE transaction_id = ANY(v_target_ids);
  GET DIAGNOSTICS v_ledger_deleted = ROW_COUNT;

  -- Hapus daun terlebih dahulu agar FK reversal_of yang RESTRICT tetap aman.
  LOOP
    DELETE FROM public.inventory_transactions t
     WHERE t.id = ANY(v_target_ids)
       AND NOT EXISTS (
         SELECT 1
           FROM public.inventory_transactions child
          WHERE child.reversal_of = t.id
       );
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    v_total := v_total + v_deleted;
    EXIT WHEN v_deleted = 0;
  END LOOP;

  IF v_total <> v_expected THEN
    RAISE EXCEPTION
      'Penghapusan dibatalkan: hanya % dari % transaksi dapat dihapus karena masih terhubung ke transaksi di luar kelompok',
      v_total, v_expected;
  END IF;

  -- S-17: jejak audit eksplisit (ringkasan).
  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, old_data)
  VALUES (
    auth.uid(), 'DELETE', 'inventory_transactions', v_target_ids[1]::text,
    jsonb_build_object(
      'transactions_deleted', v_total,
      'ledger_rows_deleted', v_ledger_deleted,
      'doc_numbers', to_jsonb(v_docs),
      'references', to_jsonb(v_refs)
    )
  );

  RETURN jsonb_build_object(
    'transactions_deleted', v_total,
    'ledger_rows_deleted', v_ledger_deleted
  );
END;
$$;
REVOKE ALL ON FUNCTION public._admin_purge_inventory_transactions(uuid[]) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- S-17: admin_delete_inventory_transaction — TIDAK diubah di sini.
-- Versi final (20261021000039) mendelegasikan seluruh penghapusan ke
-- _admin_purge_inventory_transactions, yang kini menulis satu baris audit
-- ringkasan (lihat di atas). Menulis satu baris lagi di sini hanya akan
-- mendobel jejak untuk satu penghapusan yang sama.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- S-17: void_inventory_transaction — TIDAK diubah di sini.
-- Versi final (20261126000001) SUDAH menulis satu baris audit 'VOID'
-- lengkap (snapshot transaksi + item + ledger) sebelum menghapus. Temuan
-- S-17 di laporan audit mengutip versi lamanya (20261102000002) yang memang
-- belum punya jejak sendiri.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- S-17: admin_delete_request_item (versi final dari 20261126000001,
-- ditambah satu baris audit_logs ringkasan; perilaku lain tidak berubah).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_delete_request_item(
  p_request_item_id uuid,
  p_reason          text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_ri          record;
  v_req_number  text;
  v_ticket      text;
  v_req_status  text;
  v_qty         numeric;
  v_norm        text;
  v_loc_code    text;
  v_loc_id      uuid;
  v_txn_id      uuid;
  v_doc         text;
  v_new_status  text;
  v_remaining   integer;
  v_item_name     text;
BEGIN
  IF NOT (public.is_super_admin() OR public.is_service_role()) THEN
    RAISE EXCEPTION 'Hanya Super Admin yang boleh menghapus baris permintaan';
  END IF;

  SELECT * INTO v_ri
    FROM public.request_items
   WHERE id = p_request_item_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Baris permintaan tidak ditemukan';
  END IF;

  SELECT name INTO v_item_name
    FROM public.inventory_items WHERE id = v_ri.item_id;

  SELECT status, request_number, ticket_no
    INTO v_req_status, v_req_number, v_ticket
    FROM public.requests
   WHERE id = v_ri.request_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permintaan tidak ditemukan';
  END IF;

  SELECT count(*) INTO v_remaining
    FROM public.request_items
   WHERE request_id = v_ri.request_id
     AND id <> v_ri.id;

  IF v_remaining = 0 THEN
    RAISE EXCEPTION 'Ini baris terakhir permintaan. Untuk membuang seluruh tiket, hapus permintaannya dari menu Permintaan.';
  END IF;

  v_qty := COALESCE(v_ri.qty_shipped, 0);
  v_doc := NULL;

  IF v_qty > 0 THEN
    v_norm := CASE
      WHEN upper(COALESCE(v_ri.status_aset, '')) LIKE '%UNREADY%' THEN 'UNREADY'
      WHEN upper(COALESCE(v_ri.status_aset, '')) LIKE '%RETUR%'   THEN 'ASSET RETUR'
      ELSE 'ASSET BARU'
    END;
    v_loc_code := CASE v_norm
      WHEN 'UNREADY'     THEN 'STOK-UNREADY'
      WHEN 'ASSET RETUR' THEN 'STOK-RETUR'
      ELSE 'STOK-BARU'
    END;

    SELECT id INTO v_loc_id
      FROM public.locations
     WHERE code = v_loc_code
       AND is_active
     LIMIT 1;

    IF v_loc_id IS NULL THEN
      RAISE EXCEPTION 'Lokasi stok % tidak ditemukan — pengembalian stok dibatalkan', v_loc_code;
    END IF;

    SELECT id, doc_number INTO v_txn_id, v_doc
      FROM public.inventory_transactions
     WHERE idempotency_key = 'HAPUS-ITEM/' || p_request_item_id::text;

    IF v_txn_id IS NULL THEN
      INSERT INTO public.inventory_transactions (
        type, status, transaction_date, dest_location_id, notes, reference,
        idempotency_key, created_by, posted_at
      ) VALUES (
        'in', 'posted', public.today_wib(), v_loc_id,
        'Pengembalian stok: baris permintaan dihapus ('
          || CASE WHEN NULLIF(btrim(COALESCE(v_ticket, '')), '') IS NOT NULL
                  THEN v_ticket ELSE v_req_number END || ')'
          || CASE WHEN NULLIF(btrim(COALESCE(p_reason, '')), '') IS NOT NULL
                  THEN '. Alasan: ' || btrim(p_reason) ELSE '' END,
        'HAPUS-ITEM/' || v_req_number,
        'HAPUS-ITEM/' || p_request_item_id::text,
        auth.uid(),
        now()
      )
      RETURNING id, doc_number INTO v_txn_id, v_doc;

      INSERT INTO public.inventory_transaction_items
        (transaction_id, item_id, qty, notes, status_aset)
      VALUES
        (v_txn_id, v_ri.item_id, v_qty,
         'Pengembalian stok: baris permintaan dihapus', v_norm);

      PERFORM public._apply_posted_effects(v_txn_id, true);
    END IF;
  END IF;

  DELETE FROM public.request_items
   WHERE id = p_request_item_id;

  -- S-17 (20261210000009): jejak audit eksplisit (ringkasan). Trigger
  -- trg_audit_request_items sudah mencatat baris lama yang dihapus; baris
  -- ini tambahan ringkasan: siapa, tiket, barang, qty yang dikembalikan.
  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, old_data)
  VALUES (
    auth.uid(), 'DELETE', 'request_items', p_request_item_id::text,
    jsonb_build_object(
      'request_number', v_req_number,
      'ticket_no', v_ticket,
      'item', COALESCE(v_item_name, v_ri.item_id::text),
      'item_status', v_ri.item_status,
      'qty_shipped', v_qty,
      'qty_restored', v_qty,
      'in_doc', v_doc,
      'reason', p_reason
    )
  );

  IF v_req_status IN ('disetujui', 'disetujui_sebagian', 'diproses', 'selesai') THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.request_items
       WHERE request_id = v_ri.request_id
         AND item_status NOT IN ('terkirim', 'ditolak')
    ) THEN
      v_new_status := 'selesai';
    ELSIF EXISTS (
      SELECT 1 FROM public.request_items
       WHERE request_id = v_ri.request_id
         AND item_status IN ('pending_sebagian', 'menunggu_stok')
    ) THEN
      v_new_status := 'disetujui_sebagian';
    ELSE
      v_new_status := v_req_status;
    END IF;

    IF v_new_status IS DISTINCT FROM v_req_status THEN
      UPDATE public.requests
         SET status = v_new_status,
             updated_at = now()
       WHERE id = v_ri.request_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok',             true,
    'qty_restored',   v_qty,
    'in_doc',         v_doc,
    'request_number', v_req_number,
    'status',         COALESCE(v_new_status, v_req_status)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_delete_request_item(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_delete_request_item(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- S-17: cancel_pending_request_item (versi final dari 20261126000001,
-- ditambah satu baris audit_logs ringkasan; perilaku lain tidak berubah).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_pending_request_item(p_item_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_item            record;
  v_req             record;
  v_remaining       int;
  v_request_deleted boolean := false;
  v_closed_partial  boolean := false;
  v_new_status      text;
  v_item_name       text;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Hanya super admin yang bisa menghapus sisa belum terkirim';
  END IF;

  SELECT * INTO v_item FROM public.request_items WHERE id = p_item_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Item tidak ditemukan';
  END IF;
  IF v_item.item_status NOT IN ('pending_sebagian', 'menunggu_stok') THEN
    RAISE EXCEPTION 'Hanya item yang masih pending (belum terkirim) yang bisa dibatalkan (status: %)', v_item.item_status;
  END IF;

  SELECT * INTO v_req FROM public.requests WHERE id = v_item.request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permintaan tidak ditemukan';
  END IF;

  SELECT name INTO v_item_name
    FROM public.inventory_items WHERE id = v_item.item_id;

  -- PERBAIKAN KRITIS: bila sebagian barang SUDAH terkirim (qty_shipped > 0),
  -- JANGAN hapus barisnya (dan JANGAN hapus permintaannya), karena akan
  -- menghilangkan bukti kirim & memicu trigger purge stok! Cukup tutup sisa
  -- yang belum dikirim dengan menyamakan qty_approved = qty_shipped.
  IF COALESCE(v_item.qty_shipped, 0) > 0 THEN
    UPDATE public.request_items
       SET qty_approved = v_item.qty_shipped,
           item_status  = 'terkirim',
           notes        = COALESCE(NULLIF(btrim(v_item.notes), '') || E'\n', '')
                          || '[Sisa belum terkirim dibatalkan Super Admin]',
           updated_at   = now()
     WHERE id = p_item_id;
    v_closed_partial := true;
  ELSE
    DELETE FROM public.request_items WHERE id = p_item_id;
  END IF;

  SELECT COUNT(*) INTO v_remaining
    FROM public.request_items
   WHERE request_id = v_item.request_id;

  IF v_remaining = 0 THEN
    DELETE FROM public.requests WHERE id = v_item.request_id;
    v_request_deleted := true;
  ELSE
    -- Hitung ulang status header permintaan agar tidak nyangkut di disetujui_sebagian.
    IF v_req.status IN ('disetujui', 'disetujui_sebagian', 'diproses', 'selesai') THEN
      v_new_status := CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM public.request_items
           WHERE request_id = v_item.request_id
             AND item_status NOT IN ('terkirim', 'ditolak')
        ) THEN 'selesai'
        WHEN EXISTS (
          SELECT 1 FROM public.request_items
           WHERE request_id = v_item.request_id
             AND item_status IN ('pending_sebagian', 'menunggu_stok')
        ) THEN 'disetujui_sebagian'
        ELSE 'diproses'
      END;
      IF v_new_status IS DISTINCT FROM v_req.status THEN
        UPDATE public.requests
           SET status = v_new_status,
               updated_at = now()
         WHERE id = v_item.request_id;
      END IF;
    END IF;
  END IF;

  -- S-17 (20261210000009): jejak audit eksplisit (ringkasan). Bila baris
  -- dihapus, trigger trg_audit_request_items sudah mencatat baris lama;
  -- baris ini tambahan ringkasan. Bila hanya ditutup sebagian
  -- (qty_shipped > 0, baris TIDAK dihapus), baris ini satu-satunya jejak
  -- ringkasannya — action-nya UPDATE, bukan DELETE.
  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, old_data)
  VALUES (
    auth.uid(),
    CASE WHEN v_closed_partial THEN 'UPDATE' ELSE 'DELETE' END,
    'request_items', p_item_id::text,
    jsonb_build_object(
      'request_number', v_req.request_number,
      'ticket_no', v_req.ticket_no,
      'item', COALESCE(v_item_name, v_item.item_id::text),
      'item_status', v_item.item_status,
      'qty_requested', v_item.qty_requested,
      'qty_shipped', v_item.qty_shipped,
      'closed_partial', v_closed_partial,
      'request_deleted', v_request_deleted
    )
  );

  RETURN jsonb_build_object(
    'request_number',  v_req.request_number,
    'ticket_no',       v_req.ticket_no,
    'request_deleted', v_request_deleted,
    'closed_partial',  v_closed_partial,
    'status',          COALESCE(v_new_status, v_req.status)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_pending_request_item(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cancel_pending_request_item(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- R-8: search_public_inventory (versi final dari 20261103000001, BUKAN
-- 20261014000017 — versi 20261103 menambah kolom stock_baru & stock_retur;
-- CREATE OR REPLACE dari versi lama akan gagal "cannot change return type").
-- Clamp p_limit ke maks 100 dan p_offset ke >= 0, sama seperti
-- search_public_assets (LIMIT LEAST(GREATEST(COALESCE(p_limit,20),1),100)).
-- DROP dulu seperti 20261103 karena tipe return TIDAK berubah di sini
-- (hanya LIMIT/OFFSET), tapi DROP membuat migrasi aman dijalankan ulang
-- apa pun kondisi live-nya.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.search_public_inventory(text, text, integer, integer);
CREATE FUNCTION public.search_public_inventory(
  p_query    text    DEFAULT NULL,
  p_category text    DEFAULT NULL,
  p_limit    integer DEFAULT 20,
  p_offset   integer DEFAULT 0
)
RETURNS TABLE (
  sku         text,
  name        text,
  category    text,
  brand       text,
  model       text,
  unit        text,
  photo_url   text,
  total_stock numeric,
  stock_baru  numeric,
  stock_retur numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
  SELECT
    i.sku,
    i.name,
    c.name,
    i.brand,
    i.model,
    u.code,
    i.photo_url,
    COALESCE((
      SELECT SUM(b.qty) FROM public.inventory_balances b WHERE b.item_id = i.id
    ), 0),
    COALESCE((
      SELECT SUM(b.qty)
      FROM public.inventory_balances b
      JOIN public.locations l ON l.id = b.location_id
      WHERE b.item_id = i.id AND l.code = 'STOK-BARU'
    ), 0),
    COALESCE((
      SELECT SUM(b.qty)
      FROM public.inventory_balances b
      JOIN public.locations l ON l.id = b.location_id
      WHERE b.item_id = i.id AND l.code = 'STOK-RETUR'
    ), 0)
  FROM public.inventory_items i
  LEFT JOIN public.asset_categories c ON c.id = i.category_id
  LEFT JOIN public.units u ON u.id = i.unit_id
  WHERE i.is_active
    AND (
      NULLIF(btrim(COALESCE(p_category, '')), '') IS NULL
      OR c.name = btrim(p_category)
    )
    AND (
      NULLIF(btrim(COALESCE(p_query, '')), '') IS NULL
      OR i.name ILIKE '%' || btrim(p_query) || '%'
      OR i.sku ILIKE '%' || btrim(p_query) || '%'
      OR COALESCE(i.brand, '') ILIKE '%' || btrim(p_query) || '%'
      OR COALESCE(i.model, '') ILIKE '%' || btrim(p_query) || '%'
    )
  ORDER BY i.name
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
  OFFSET GREATEST(COALESCE(p_offset, 0), 0)
$$;

GRANT EXECUTE ON FUNCTION public.search_public_inventory(text, text, integer, integer) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- S-20 + R-9: get_transaction_log (versi final dari 20261209000001).
-- R-9: p_page_size di-clamp ke maks 200 (client memakai 50); batas 50000
-- tetap hanya untuk p_export. S-20: kembalikan flag export_truncated.
-- ---------------------------------------------------------------------------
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
    LIMIT (CASE WHEN p_export THEN 50000 ELSE LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) END)
    OFFSET (CASE WHEN p_export THEN 0 ELSE (GREATEST(COALESCE(p_page, 1), 1) - 1) * LEAST(GREATEST(COALESCE(p_page_size, 50), 1), 200) END)
  )
  SELECT jsonb_build_object(
    'rows', COALESCE((SELECT jsonb_agg(p.row_json ORDER BY p.created_at DESC, p.sort_id DESC) FROM paged p), '[]'::jsonb),
    'total_count', (SELECT total_count FROM totals),
    'total_in', (SELECT total_in FROM totals),
    'total_out', (SELECT total_out FROM totals),
    -- S-20: flag eksplisit bila export terpotong di batas 50.000 baris
    -- (total_count di atas sudah menghitung SEMUA baris yang cocok).
    'export_truncated', (p_export AND (SELECT total_count FROM totals) > 50000)
  );
$$;

REVOKE ALL ON FUNCTION public.get_transaction_log(date, date, text, text, text, integer, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_transaction_log(date, date, text, text, text, integer, integer, boolean) TO authenticated;
