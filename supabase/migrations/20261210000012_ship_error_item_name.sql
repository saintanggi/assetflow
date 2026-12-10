-- 20261210000012 — R-2: pesan error RPC kirim menyebut nama barang.
--
-- Sebelumnya ship_request_items / sync_ship_request_items (migrasi
-- 20261016000034) melempar 'Qty kirim % melebihi sisa %' tanpa nama barang
-- dan 'Item belum di-approve (id %)' dengan UUID mentah; quick_ship_request
-- (20261125000002) melempar 'Item tidak valid / sudah terkirim / ditolak'
-- tanpa nama. Operator di tiket multi-baris tidak tahu barang yang mana.
--
-- Perubahan: tiap cabang mengambil nama barang (v_item_name) dari
-- inventory_items dan menyertakannya di pesan. Isi fungsi lainnya SALINAN
-- PERSIS migrasi sumber — tidak ada perubahan logika kirim, lokasi potong,
-- atau status. Idempotent (CREATE OR REPLACE / DROP + CREATE).
--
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
  v_first_txn   uuid;
  v_line        jsonb;
  v_ri_id       uuid;
  v_qty         numeric;
  v_resi        text;
  v_item_id     uuid;
  v_approved    numeric;
  v_shipped     numeric;
  v_item_status text;
  v_item_name   text;
  v_status_aset text;
  v_norm_aset   text;
  v_loc_baru    uuid;
  v_loc_retur   uuid;
  v_loc_unready uuid;
  v_group_loc   uuid;
BEGIN
  IF NOT (
    public.is_super_admin()
    OR public.is_service_role()
    OR public.has_permission('requests.review')
    OR public.has_permission('requests.approve')
  ) THEN
    RAISE EXCEPTION 'Tidak punya izin mengirim permintaan';
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' THEN
    RAISE EXCEPTION 'Daftar item pengiriman harus berupa array';
  END IF;
  IF jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'Daftar item pengiriman kosong';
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

  SELECT id INTO v_loc_baru    FROM public.locations WHERE code = 'STOK-BARU'    AND is_active LIMIT 1;
  SELECT id INTO v_loc_retur   FROM public.locations WHERE code = 'STOK-RETUR'   AND is_active LIMIT 1;
  SELECT id INTO v_loc_unready FROM public.locations WHERE code = 'STOK-UNREADY' AND is_active LIMIT 1;

  CREATE TEMP TABLE tmp_sync_ship_lines (
    item_id     uuid,
    qty         numeric,
    resi        text,
    status_aset text,
    location_id uuid
  ) ON COMMIT DROP;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_ri_id := NULLIF(v_line->>'request_item_id', '')::uuid;
    v_qty   := NULLIF(v_line->>'qty', '')::numeric;
    v_resi  := NULLIF(btrim(COALESCE(v_line->>'resi', '')), '');

    SELECT item_id, qty_approved, qty_shipped, item_status, status_aset
      INTO v_item_id, v_approved, v_shipped, v_item_status, v_status_aset
      FROM public.request_items
     WHERE id = v_ri_id AND request_id = p_request_id
     FOR UPDATE;

    SELECT name INTO v_item_name
      FROM public.inventory_items
     WHERE id = v_item_id;

    IF v_item_id IS NULL THEN
      RAISE EXCEPTION 'Item permintaan tidak valid';
    END IF;
    IF v_approved IS NULL THEN
      RAISE EXCEPTION 'Item "%" belum di-approve', COALESCE(v_item_name, 'barang');
    END IF;
    IF v_item_status NOT IN ('disetujui', 'diproses', 'siap', 'pending_sebagian') THEN
      RAISE EXCEPTION 'Item "%" belum siap dikirim (status: %)', COALESCE(v_item_name, 'barang'), v_item_status;
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 OR v_qty > (v_approved - v_shipped) THEN
      RAISE EXCEPTION 'Qty kirim % untuk "%" melebihi sisa %', v_qty, COALESCE(v_item_name, 'barang'), (v_approved - v_shipped);
    END IF;

    v_norm_aset := CASE
      WHEN upper(COALESCE(v_status_aset, '')) LIKE '%UNREADY%' THEN 'UNREADY'
      WHEN upper(COALESCE(v_status_aset, '')) LIKE '%RETUR%'
        OR upper(COALESCE(v_status_aset, '')) LIKE '%RETURN%' THEN 'ASSET RETUR'
      ELSE 'ASSET BARU'
    END;

    v_group_loc := CASE v_norm_aset
      WHEN 'ASSET RETUR' THEN v_loc_retur
      WHEN 'UNREADY'     THEN v_loc_unready
      ELSE v_loc_baru
    END;
    IF v_group_loc IS NULL THEN
      RAISE EXCEPTION 'Lokasi stok untuk jenis aset % belum tersedia', v_norm_aset;
    END IF;

    UPDATE public.request_items
       SET qty_shipped = qty_shipped + v_qty,
           resi        = COALESCE(v_resi, resi),
           item_status = CASE
             WHEN qty_shipped + v_qty >= qty_approved THEN 'terkirim'
             ELSE 'pending_sebagian'
           END,
           updated_at  = now()
     WHERE id = v_ri_id;

    INSERT INTO tmp_sync_ship_lines VALUES (v_item_id, v_qty, v_resi, v_norm_aset, v_group_loc);
  END LOOP;

  FOR v_group_loc IN SELECT DISTINCT location_id FROM tmp_sync_ship_lines LOOP
    INSERT INTO public.inventory_transactions (
      type, status, transaction_date, source_location_id, notes, reference, created_by, posted_at
    )
    VALUES (
      'out', 'posted', COALESCE(v_req_date, CURRENT_DATE), v_group_loc, p_notes,
      'REQ-KIRIM/' || v_req_number, auth.uid(), now()
    )
    RETURNING id INTO v_txn_id;

    IF v_first_txn IS NULL THEN
      v_first_txn := v_txn_id;
    END IF;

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
    FROM tmp_sync_ship_lines
    WHERE location_id = v_group_loc
    GROUP BY item_id;

    PERFORM public._apply_posted_effects(v_txn_id, p_allow_negative);
  END LOOP;

  DROP TABLE tmp_sync_ship_lines;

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

  RETURN v_first_txn;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_ship_request_items(uuid, uuid, jsonb, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_ship_request_items(uuid, uuid, jsonb, text, boolean) TO service_role;

-- Terapkan juga pemetaan server-side yang ketat pada pengiriman manual.
CREATE OR REPLACE FUNCTION public.ship_request_items(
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
  v_first_txn   uuid;
  v_line        jsonb;
  v_ri_id       uuid;
  v_qty         numeric;
  v_resi        text;
  v_item_id     uuid;
  v_approved    numeric;
  v_shipped     numeric;
  v_item_status text;
  v_item_name   text;
  v_status_aset text;
  v_norm_aset   text;
  v_loc_baru    uuid;
  v_loc_retur   uuid;
  v_loc_unready uuid;
  v_group_loc   uuid;
BEGIN
  IF NOT (public.has_permission('requests.review') OR public.has_permission('requests.approve')) THEN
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

  -- Lokasi stok per jenis (kode unik global); kategori yang hilang harus error.
  SELECT id INTO v_loc_baru    FROM public.locations WHERE code = 'STOK-BARU'    AND is_active LIMIT 1;
  SELECT id INTO v_loc_retur   FROM public.locations WHERE code = 'STOK-RETUR'   AND is_active LIMIT 1;
  SELECT id INTO v_loc_unready FROM public.locations WHERE code = 'STOK-UNREADY' AND is_active LIMIT 1;

  CREATE TEMP TABLE tmp_ship_lines (
    item_id     uuid,
    qty         numeric,
    resi        text,
    status_aset text,
    location_id uuid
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

    SELECT name INTO v_item_name
      FROM public.inventory_items
     WHERE id = v_item_id;

    IF v_item_id IS NULL THEN
      RAISE EXCEPTION 'Item permintaan tidak valid';
    END IF;
    IF v_approved IS NULL THEN
      RAISE EXCEPTION 'Item "%" belum di-approve', COALESCE(v_item_name, 'barang');
    END IF;
    IF v_item_status NOT IN ('disetujui', 'diproses', 'siap', 'pending_sebagian') THEN
      RAISE EXCEPTION 'Item "%" belum siap dikirim (status: %)', COALESCE(v_item_name, 'barang'), v_item_status;
    END IF;
    IF v_qty <= 0 OR v_qty > (v_approved - v_shipped) THEN
      RAISE EXCEPTION 'Qty kirim % untuk "%" melebihi sisa %', v_qty, COALESCE(v_item_name, 'barang'), (v_approved - v_shipped);
    END IF;

    v_norm_aset := CASE
      WHEN upper(COALESCE(v_status_aset, '')) LIKE '%UNREADY%' THEN 'UNREADY'
      WHEN upper(COALESCE(v_status_aset, '')) LIKE '%RETUR%'   THEN 'ASSET RETUR'
      ELSE 'ASSET BARU'
    END;

    -- Lokasi potong mengikuti jenis stok item, bukan pilihan tunggal admin.
    v_group_loc := CASE v_norm_aset
      WHEN 'ASSET RETUR' THEN v_loc_retur
      WHEN 'UNREADY'     THEN v_loc_unready
      ELSE v_loc_baru
    END;

    IF v_group_loc IS NULL THEN
      RAISE EXCEPTION 'Lokasi stok untuk jenis aset % belum tersedia', v_norm_aset;
    END IF;

    UPDATE public.request_items
       SET qty_shipped = qty_shipped + v_qty,
           resi        = COALESCE(v_resi, resi),
           item_status = CASE
             WHEN qty_shipped + v_qty >= qty_approved THEN 'terkirim'
             ELSE 'pending_sebagian'
           END,
           updated_at  = now()
     WHERE id = v_ri_id;

    INSERT INTO tmp_ship_lines VALUES (v_item_id, v_qty, v_resi, v_norm_aset, v_group_loc);
  END LOOP;

  -- Satu transaksi OUT per lokasi: tiap jenis stok terpotong dari lokasi yang benar.
  FOR v_group_loc IN SELECT DISTINCT location_id FROM tmp_ship_lines LOOP
    INSERT INTO public.inventory_transactions (
      type, status, transaction_date, source_location_id, notes, reference, created_by, posted_at
    )
    VALUES (
      'out', 'posted', COALESCE(v_req_date, CURRENT_DATE), v_group_loc, p_notes,
      'REQ-KIRIM/' || v_req_number, auth.uid(), now()
    )
    RETURNING id INTO v_txn_id;

    IF v_first_txn IS NULL THEN
      v_first_txn := v_txn_id;
    END IF;

    -- Agregasi per item_id dalam satu transaksi (hindari pelanggaran uq_txn_item).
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
    WHERE location_id = v_group_loc
    GROUP BY item_id;

    PERFORM public._apply_posted_effects(v_txn_id, p_allow_negative);
  END LOOP;

  DROP TABLE tmp_ship_lines;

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

  RETURN v_first_txn;
END;
$$;


GRANT EXECUTE ON FUNCTION public.ship_request_items(uuid, uuid, jsonb, text, boolean) TO authenticated;


DROP FUNCTION IF EXISTS public.quick_ship_request(uuid, jsonb, text, uuid[]);

CREATE FUNCTION public.quick_ship_request(
  p_request_id uuid,
  p_lines      jsonb,
  p_notes      text DEFAULT NULL,
  p_skip_ids   uuid[] DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_line  jsonb;
  v_ri_id uuid;
  v_qty   numeric;
  v_resi  text;
  v_barcode text;
  v_sn    text;
  v_txn   uuid;
  v_count int := 0;
  v_item_id     uuid;
  v_item_status text;
  v_item_name   text;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Kirim cepat hanya untuk super admin';
  END IF;

  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'Tidak ada item untuk dikirim';
  END IF;

  -- 1) Approve otomatis + simpan resi/barcode/SN untuk item yang dikirim.
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_ri_id := (v_line->>'request_item_id')::uuid;
    v_qty   := (v_line->>'qty')::numeric;
    v_resi  := NULLIF(btrim(COALESCE(v_line->>'resi', '')), '');
    v_barcode := NULLIF(btrim(COALESCE(v_line->>'barcode', '')), '');
    v_sn    := NULLIF(btrim(COALESCE(v_line->>'serial_number', '')), '');

    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'Qty kirim harus lebih dari 0';
    END IF;
    IF v_resi IS NULL THEN
      RAISE EXCEPTION 'No resi wajib diisi';
    END IF;
    IF v_barcode IS NULL THEN
      RAISE EXCEPTION 'Barcode wajib diisi';
    END IF;

    -- Ambil nama barang dulu supaya penolakan di bawah menyebut barang,
    -- bukan sekadar "Item tidak valid".
    SELECT ri.item_id, ri.item_status, ii.name
      INTO v_item_id, v_item_status, v_item_name
      FROM public.request_items ri
      LEFT JOIN public.inventory_items ii ON ii.id = ri.item_id
     WHERE ri.id = v_ri_id
       AND ri.request_id = p_request_id;
    IF v_item_id IS NULL THEN
      RAISE EXCEPTION 'Item permintaan tidak valid';
    END IF;
    IF v_item_status IN ('terkirim', 'ditolak') THEN
      RAISE EXCEPTION 'Item "%" sudah %', COALESCE(v_item_name, 'barang'), v_item_status;
    END IF;

    UPDATE public.request_items
       SET -- Jangan turunkan qty disetujui ke qty kirim: sisa permintaan harus
           -- tetap tercatat agar muncul di "Sisa Belum Terkirim".
           qty_approved = GREATEST(qty_requested, v_qty),
           item_status  = 'disetujui',
           resi         = v_resi,
           barcode      = v_barcode,
           serial_number = COALESCE(v_sn, serial_number),
           updated_at   = now()
     WHERE id = v_ri_id
       AND request_id = p_request_id
       AND item_status NOT IN ('terkirim', 'ditolak');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Item "%" tidak bisa dikirim cepat', COALESCE(v_item_name, 'barang');
    END IF;
    v_count := v_count + 1;
  END LOOP;

  -- 1b) Tandai item yang di-skip (stok kosong) sebagai pending_sebagian
  -- agar muncul di dashboard "Sisa Belum Terkirim".
  IF p_skip_ids IS NOT NULL AND array_length(p_skip_ids, 1) > 0 THEN
    UPDATE public.request_items
       SET item_status = 'pending_sebagian',
           updated_at  = now()
     WHERE request_id = p_request_id
       AND id = ANY(p_skip_ids)
       AND item_status NOT IN ('terkirim', 'ditolak', 'disetujui');
  END IF;

  UPDATE public.requests
     SET status = 'disetujui',
         updated_at = now()
   WHERE id = p_request_id
     AND status IN ('diajukan', 'disetujui_sebagian', 'diproses');

  -- 2) Kirim via jalur normal (multi-lokasi otomatis).
  v_txn := public.ship_request_items(p_request_id, NULL::uuid, p_lines, p_notes, false);
  RETURN v_txn;
END;
$$;

REVOKE ALL ON FUNCTION public.quick_ship_request(uuid, jsonb, text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.quick_ship_request(uuid, jsonb, text, uuid[]) TO authenticated;
