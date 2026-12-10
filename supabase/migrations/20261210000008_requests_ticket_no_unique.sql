-- =============================================================================
-- MIGRASI: S-4 — CEGAH DUPLIKAT NOMOR TIKET DI PERMINTAAN (audit 10 Des 2026)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING (bila tidak ada tiket ganda).
--
-- Masalah (S-4): requests.ticket_no tidak punya UNIQUE, dan form Buat
-- Permintaan (RequestFormPage.tsx) insert header + item tanpa cek tiket
-- yang sama. Tiket yang sama bisa dibuat dua kali dari form manual; dua
-- header manual dengan tiket sama membuat loadPendingForTickets dan rencana
-- pelunasan menggabung pending dari dua permintaan berbeda.
--
-- Perbaikan lapis 1 (aplikasi): RequestFormPage mengecek duplikat
-- ticket_no (case-insensitive) sebelum insert dan menolak dengan pesan
-- yang menyebut nomor tiketnya.
-- Perbaikan lapis 2 (DB, file ini): UNIQUE index atas lower(ticket_no).
--
-- PENGAMAN — GAGAL DENGAN AMAN: bila di produksi SUDAH terlanjur ada
-- ticket_no ganda (case-insensitive), blok DO di bawah MELEMPAR EXCEPTION
-- dan seluruh migrasi di-rollback — index TIDAK dibuat, data TIDAK
-- dihapus/digabung/diubah apa pun. Bersihkan dulu tiket gandanya (keputusan
-- manual: gabung/edit permintaan), baru jalankan ulang file ini.
-- Per 10 Des 2026 dicek di produksi: 803 baris, 726 lower(ticket_no) unik
-- → 27 kelompok ganda (77 baris lebih), di antaranya placeholder "email
-- hse" (32x), "email hsse" (14x), "email" (6x) dan tiket-A ganda seperti
-- a2611020136 (3x), a2610261707 (3x), a2610261716 (3x), a2610301982 (3x).
-- Karena itu migrasi ini BELUM diterapkan ke produksi — menunggu
-- pembersihan tiket ganda. Jangan paksa terapkan sebelum itu.
-- =============================================================================

DO $$
DECLARE
  v_dup_count int;
  v_dup_list text;
BEGIN
  SELECT count(*), string_agg(tiket || ' (' || jml || 'x)', ', ' ORDER BY jml DESC, tiket)
    INTO v_dup_count, v_dup_list
    FROM (
      SELECT lower(ticket_no) AS tiket, count(*) AS jml
      FROM public.requests
      GROUP BY lower(ticket_no)
      HAVING count(*) > 1
    ) d;

  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'S-4: % nomor tiket ganda di requests — index unik TIDAK dibuat, bersihkan dulu (tanpa hapus/gabung otomatis): %', v_dup_count, v_dup_list;
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS uq_requests_ticket_no_lower
    ON public.requests (lower(ticket_no));
  RAISE NOTICE 'S-4: index unik uq_requests_ticket_no_lower dibuat (0 tiket ganda).';
END $$;

COMMENT ON INDEX public.uq_requests_ticket_no_lower IS
  'S-4: cegah duplikat nomor tiket (case-insensitive) di requests — lapis DB dari cek duplikat di RequestFormPage.';
