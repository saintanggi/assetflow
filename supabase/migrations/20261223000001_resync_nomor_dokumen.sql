-- 20261223000001
-- Perbaikan akar masalah upload dokumen gagal total 23 Des 2026:
-- "duplicate key value violates unique constraint requests_request_number_key"
-- dan "inventory_transactions_doc_number_key" untuk 41 permintaan.
--
-- Penyebab: koreksi data manual memasukkan request_number / doc_number
-- eksplisit melampaui sequence/counter penomoran (REQ s.d. 001163 saat
-- sequence 1145; OUT s.d. 001282 saat counter 1276). Generator berikutnya
-- menghasilkan nomor yang sudah dipakai -> tabrakan. Kegagalan ship
-- me-rollback kenaikan counter, jadi nomor yang sama dicoba terus dan
-- seluruh batch gagal.
--
-- Perbaikan (tanpa mengubah data yang sudah berjalan):
-- 1. Resync sequence + doc_counters ke nomor terbesar yang sudah ada.
-- 2. Generator dibuat anti-tabrakan: lewati nomor yang sudah dipakai,
--    supaya koreksi manual di masa depan tidak mengulang kegagalan ini.

-- ---------- 1a. Resync sequence nomor permintaan ----------
SELECT setval(
  'public.request_number_seq',
  GREATEST(
    (SELECT last_value FROM public.request_number_seq),
    COALESCE((
      SELECT max(substring(request_number from '^[A-Z]+-[0-9]{4}-([0-9]+)$')::bigint)
      FROM public.requests
      WHERE request_number ~ '^[A-Z]+-[0-9]{4}-[0-9]+$'
    ), 0)
  ),
  true
);

-- ---------- 1b. Resync doc_counters dari nomor dokumen yang sudah ada ----------
INSERT INTO public.doc_counters (prefix, year, last_number)
SELECT prefix, year, max(n)
FROM (
  SELECT split_part(doc_number, '-', 1) AS prefix,
         split_part(doc_number, '-', 2)::int AS year,
         split_part(doc_number, '-', 3)::int AS n
  FROM public.inventory_transactions
  WHERE doc_number ~ '^[A-Z]+-[0-9]{4}-[0-9]+$'
  UNION ALL
  SELECT split_part(doc_number, '-', 1),
         split_part(doc_number, '-', 2)::int,
         split_part(doc_number, '-', 3)::int
  FROM public.stock_counts
  WHERE doc_number ~ '^[A-Z]+-[0-9]{4}-[0-9]+$'
  UNION ALL
  SELECT split_part(po_number, '-', 1),
         split_part(po_number, '-', 2)::int,
         split_part(po_number, '-', 3)::int
  FROM public.purchase_orders
  WHERE po_number ~ '^[A-Z]+-[0-9]{4}-[0-9]+$'
) existing
GROUP BY prefix, year
ON CONFLICT (prefix, year) DO UPDATE
  SET last_number = GREATEST(public.doc_counters.last_number, EXCLUDED.last_number);

-- ---------- 2a. Generator nomor permintaan anti-tabrakan ----------
CREATE OR REPLACE FUNCTION public.next_request_number()
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_year text := to_char(now(), 'YYYY');
  v_n bigint;
  v_candidate text;
BEGIN
  LOOP
    v_n := nextval('public.request_number_seq');
    v_candidate := 'REQ-' || v_year || '-' || lpad(v_n::text, 6, '0');
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.requests WHERE request_number = v_candidate
    );
  END LOOP;
  RETURN v_candidate;
END $$;

-- ---------- 2b. Generator nomor dokumen anti-tabrakan ----------
CREATE OR REPLACE FUNCTION public.next_doc_number(p_prefix text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_year int := EXTRACT(YEAR FROM now())::int;
  v_n int;
  v_candidate text;
BEGIN
  IF p_prefix IS NULL OR btrim(p_prefix) = '' THEN
    RAISE EXCEPTION 'Prefix nomor dokumen wajib diisi';
  END IF;

  INSERT INTO public.doc_counters (prefix, year, last_number)
  VALUES (p_prefix, v_year, 0)
  ON CONFLICT DO NOTHING;

  LOOP
    -- UPDATE mengunci baris -> aman dari race condition.
    UPDATE public.doc_counters
       SET last_number = last_number + 1
     WHERE prefix = p_prefix AND year = v_year
    RETURNING last_number INTO v_n;

    v_candidate := p_prefix || '-' || v_year::text || '-' || lpad(v_n::text, 6, '0');
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.inventory_transactions WHERE doc_number = v_candidate
    ) AND NOT EXISTS (
      SELECT 1 FROM public.stock_counts WHERE doc_number = v_candidate
    ) AND NOT EXISTS (
      SELECT 1 FROM public.purchase_orders WHERE po_number = v_candidate
    );
  END LOOP;

  RETURN v_candidate;
END;
$$;
REVOKE ALL ON FUNCTION public.next_doc_number(text) FROM PUBLIC;
