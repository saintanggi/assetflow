-- 20261210000004 — T-1: pengiriman upload dokumen atomik per grup tiket.
--
-- Masalah (audit 10 Des 2026, T-1): halaman Upload Dokumen memanggil
-- ship_request_items PER GRUP secara berurutan — tiap grup satu transaksi OUT
-- yang langsung commit. Bila grup berikutnya gagal, catch di klien menghapus
-- permintaan baru (requests.delete) dan baris baru (request_items.delete),
-- sementara transaksi OUT + pengurangan stok grup yang sudah berhasil TETAP
-- ADA: stok berkurang tanpa baris permintaan yang menjelaskannya.
--
-- Perbaikan: ship_upload_groups memproses SEMUA grup kirim satu tiket dalam
-- SATU transaksi. Exception di grup mana pun (mis. qty melebihi sisa)
-- membatalkan seluruh pemanggilan ini — termasuk grup yang sudah diproses
-- di dalam pemanggilan yang sama. Klien juga tidak lagi menghapus baris yang
-- sudah terkirim (lihat decideUploadRollback di src/lib/shippingUpload.ts).
--
-- CATATAN NOMOR: prefix 20261210000001_ yang diminta tugas sudah dipakai
-- migrasi unit_barcodes (fase Kritis), jadi dipakai nomor berikutnya yang
-- masih kosong: 20261210000004_.
--
-- Bentuk p_groups (jsonb array), tiap elemen:
--   { "key": "requestId|KODE-KONDISI", "request_id": uuid,
--     "location_id": uuid,
--     "lines": [{ "request_item_id": uuid, "qty": number, "resi": text }],
--     "notes": text }
-- Kembali: jsonb array [{ "key": ..., "request_id": ..., "transaction_id": uuid }]
-- dalam urutan yang sama dengan p_groups.
CREATE OR REPLACE FUNCTION public.ship_upload_groups(
  p_groups jsonb,
  p_allow_negative boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_group  jsonb;
  v_txn_id uuid;
  v_out    jsonb := '[]'::jsonb;
BEGIN
  IF p_groups IS NULL OR jsonb_typeof(p_groups) <> 'array'
     OR jsonb_array_length(p_groups) = 0 THEN
    RAISE EXCEPTION 'ship_upload_groups: daftar grup kirim kosong';
  END IF;

  FOR v_group IN SELECT * FROM jsonb_array_elements(p_groups) LOOP
    IF (v_group->>'request_id') IS NULL OR (v_group->>'location_id') IS NULL THEN
      RAISE EXCEPTION 'ship_upload_groups: grup kirim tanpa request_id/location_id';
    END IF;
    IF v_group->'lines' IS NULL OR jsonb_typeof(v_group->'lines') <> 'array'
       OR jsonb_array_length(v_group->'lines') = 0 THEN
      RAISE EXCEPTION 'ship_upload_groups: grup kirim tanpa baris';
    END IF;

    -- Satu transaksi untuk SEMUA grup: exception di grup mana pun
    -- membatalkan seluruh pemanggilan ini (termasuk grup sebelumnya),
    -- karena fungsi ini sendiri berjalan dalam satu transaksi.
    v_txn_id := public.ship_request_items(
      (v_group->>'request_id')::uuid,
      (v_group->>'location_id')::uuid,
      v_group->'lines',
      NULLIF(btrim(COALESCE(v_group->>'notes', '')), ''),
      p_allow_negative
    );
    v_out := v_out || jsonb_build_object(
      'key', v_group->>'key',
      'request_id', v_group->>'request_id',
      'transaction_id', v_txn_id
    );
  END LOOP;

  RETURN v_out;
END;
$$;

GRANT EXECUTE ON FUNCTION public.ship_upload_groups(jsonb, boolean) TO authenticated;
