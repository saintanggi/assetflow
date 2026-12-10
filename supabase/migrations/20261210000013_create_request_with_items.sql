-- 20261210000013 — R-4: buat permintaan + item dalam satu RPC transaksional.
--
-- Sebelumnya RequestFormPage insert header `requests` lalu `request_items`
-- sebagai dua panggilan terpisah; bila insert item gagal, header tanpa item
-- tertinggal (yatim) tanpa pesan. RPC ini membungkus keduanya dalam satu
-- transaksi: gagal di baris mana pun = SELURUH permintaan batal (tidak ada
-- header yatim), dan pesan error menyebut nama barangnya.
--
-- Izin meniru policy RLS requests_insert (has_permission('requests.create'));
-- requested_by diisi dari auth.uid(). request_number tetap dibuat trigger
-- requests_set_number yang sudah ada. Idempotent (CREATE OR REPLACE).
--
CREATE OR REPLACE FUNCTION public.create_request_with_items(
  p_ticket_no   text,
  p_request_date date,
  p_branch_name text,
  p_branch_code text DEFAULT NULL,
  p_notes       text DEFAULT NULL,
  p_lines       jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_req_id     uuid;
  v_req_number text;
  v_line       jsonb;
  v_item_id    uuid;
  v_qty        numeric;
  v_item_name  text;
  v_seen       uuid[] := '{}';
BEGIN
  IF NOT public.has_permission('requests.create') THEN
    RAISE EXCEPTION 'Tidak punya izin membuat permintaan';
  END IF;
  IF btrim(COALESCE(p_ticket_no, '')) = '' THEN
    RAISE EXCEPTION 'No tiket wajib diisi';
  END IF;
  IF btrim(COALESCE(p_branch_name, '')) = '' THEN
    RAISE EXCEPTION 'Cabang / gerai wajib diisi';
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array'
    OR jsonb_array_length(p_lines) = 0 THEN
    RAISE EXCEPTION 'Daftar barang permintaan kosong';
  END IF;

  INSERT INTO public.requests
    (ticket_no, request_date, branch_name, branch_code, notes, requested_by)
  VALUES (
    btrim(p_ticket_no),
    p_request_date,
    btrim(p_branch_name),
    NULLIF(btrim(COALESCE(p_branch_code, '')), ''),
    NULLIF(btrim(COALESCE(p_notes, '')), ''),
    auth.uid()
  )
  RETURNING id, request_number INTO v_req_id, v_req_number;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_item_id := NULLIF(v_line->>'item_id', '')::uuid;
    v_qty := NULLIF(v_line->>'qty', '')::numeric;

    SELECT name INTO v_item_name
      FROM public.inventory_items
     WHERE id = v_item_id;
    IF v_item_name IS NULL THEN
      RAISE EXCEPTION 'Barang tidak ditemukan';
    END IF;
    IF v_item_id = ANY(v_seen) THEN
      RAISE EXCEPTION 'Barang "%" dipilih dua kali', v_item_name;
    END IF;
    v_seen := v_seen || v_item_id;
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RAISE EXCEPTION 'Qty barang "%" harus lebih dari 0', v_item_name;
    END IF;

    INSERT INTO public.request_items
      (request_id, item_id, qty_requested, item_type, status_aset, serial_number, notes)
    VALUES (
      v_req_id,
      v_item_id,
      v_qty,
      NULLIF(btrim(COALESCE(v_line->>'item_type', '')), ''),
      NULLIF(btrim(COALESCE(v_line->>'status_aset', '')), ''),
      NULLIF(btrim(COALESCE(v_line->>'serial_number', '')), ''),
      NULLIF(btrim(COALESCE(v_line->>'notes', '')), '')
    );
  END LOOP;

  RETURN jsonb_build_object('id', v_req_id, 'request_number', v_req_number);
END;
$$;

REVOKE ALL ON FUNCTION public.create_request_with_items(text, date, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_request_with_items(text, date, text, text, text, jsonb) TO authenticated;
