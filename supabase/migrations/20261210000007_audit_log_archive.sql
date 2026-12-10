-- =============================================================================
-- MIGRASI T-11: KEBIJAKAN ARSIP AUDIT LOG (temuan Tinggi, audit 10 Des 2026)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING, aman untuk data produksi.
--
-- Masalah (audit T-11): audit_logs tumbuh ~260 baris/hari (4.951 baris di
-- backup 7 Des -> 5.737 di backup 10 Des; ~40% seluruh baris database) tanpa
-- kebijakan retensi/arsip. Penghapusan audit dilarang di level RLS + trigger
-- guard_audit_logs_immutable() (Fase 3) — bagus untuk integritas, tapi
-- berarti tidak ada jalan keluar tanpa migrasi arsip yang dirancang.
--
-- Kebijakan yang diterapkan di sini (lihat docs/AUDIT_LOG_RETENTION.md):
--   * Tabel aktif audit_logs menyimpan 1 tahun terakhir.
--   * Baris yang lebih tua dipindah ke audit_logs_archive (SELAMANYA, tidak
--     pernah dihapus) lewat RPC archive_audit_logs() — insert ke arsip DULU,
--     baru delete dari tabel aktif, dalam SATU transaksi.
--   * Hanya super admin yang boleh menjalankan pengarsipan (cek
--     is_super_admin() di dalam fungsi; fungsi SECURITY DEFINER).
--   * Cutoff default: CURRENT_DATE - INTERVAL '1 year' (p_before NULL).
--   * Arsip bersifat append-only sama seperti tabel aktif: REVOKE
--     UPDATE/DELETE/TRUNCATE + trigger guard yang menolak UPDATE/DELETE.
--
-- Satu-satunya pengecualian pada kekekalan audit_logs: guard
-- trg_audit_logs_immutable diizinkan melewatkan DELETE yang dilakukan OLEH
-- archive_audit_logs() — dan hanya itu. Caranya: fungsi arsip menyalakan
-- flag transaksi lokal `app.audit_archive_active = 'on'` (SET LOCAL, hanya
-- berlaku di transaksi itu) sebelum DELETE; guard memeriksa flag tersebut.
-- UPDATE tetap selalu ditolak. Flag ini TIDAK membuka celah bagi pengguna
-- aplikasi: DELETE langsung tetap mustahil karena (a) REVOKE DELETE dari
-- anon/authenticated dan (b) tidak ada kebijakan RLS DELETE pada audit_logs
-- — hanya pemilik tabel / fungsi SECURITY DEFINER ini yang bisa menghapus,
-- dan fungsi itu sendiri hanya jalan untuk super admin.
--
-- JANGAN menjalankan pengarsipan nyata (cutoff yang memindahkan baris)
-- tanpa persetujuan Anggi. Uji aman: SELECT archive_audit_logs('2000-01-01')
-- harus mengembalikan 0 dan jumlah baris audit_logs tidak berubah.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Tabel arsip — kolom SAMA seperti audit_logs + archived_at (kapan baris
--    dipindah ke arsip). Tidak ada trigger log_audit() di tabel ini: baris
--    arsip ditulis HANYA oleh archive_audit_logs(), bukan oleh aktivitas app.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_logs_archive (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id    uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  action      text        NOT NULL,
  entity_type text        NOT NULL,
  entity_id   text,
  old_data    jsonb,
  new_data    jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz NOT NULL DEFAULT now()
);

-- Indeks yang sama seperti audit_logs (schema + Fase 3) + archived_at.
CREATE INDEX IF NOT EXISTS idx_audit_archive_entity
  ON public.audit_logs_archive (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_archive_actor
  ON public.audit_logs_archive (actor_id);
CREATE INDEX IF NOT EXISTS idx_audit_archive_created
  ON public.audit_logs_archive (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_archive_archived_at
  ON public.audit_logs_archive (archived_at DESC);

-- ---------------------------------------------------------------------------
-- 2. RLS tabel arsip — cerminan audit_logs: baca hanya super_admin.
--    Tidak ada kebijakan INSERT/UPDATE/DELETE untuk authenticated: tulis
--    hanya lewat RPC SECURITY DEFINER archive_audit_logs().
-- ---------------------------------------------------------------------------
ALTER TABLE public.audit_logs_archive ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'audit_logs_archive'
      AND policyname = 'audit_logs_archive_select'
  ) THEN
    CREATE POLICY audit_logs_archive_select ON public.audit_logs_archive
      FOR SELECT TO authenticated USING (public.is_super_admin());
  END IF;
END $$;

-- Arsip append-only di level hak akses, sama seperti audit_logs (Fase 3).
REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs_archive FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Guard append-only tabel arsip: UPDATE/DELETE selalu ditolak.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_audit_logs_archive_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
BEGIN
  RAISE EXCEPTION 'Arsip audit log bersifat permanen (append-only) dan tidak boleh diubah atau dihapus';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_archive_immutable ON public.audit_logs_archive;
CREATE TRIGGER trg_audit_logs_archive_immutable
  BEFORE UPDATE OR DELETE ON public.audit_logs_archive
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_audit_logs_archive_immutable();

-- ---------------------------------------------------------------------------
-- 4. Buka SATU jalan keluar yang dirancang pada guard audit_logs:
--    DELETE diizinkan hanya bila flag transaksi lokal
--    app.audit_archive_active = 'on' — flag yang hanya dinyalakan oleh
--    archive_audit_logs() (SET LOCAL, berlaku di transaksi itu saja).
--    UPDATE tetap selalu ditolak. Tanpa perubahan ini, pengarsipan mustahil
--    karena trigger akan menolak DELETE dari tabel aktif.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_audit_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
BEGIN
  IF TG_OP = 'DELETE'
    AND current_setting('app.audit_archive_active', true) = 'on' THEN
    RETURN OLD; -- penghapusan oleh archive_audit_logs(): diizinkan
  END IF;
  RAISE EXCEPTION 'Audit log bersifat permanen (append-only) dan tidak boleh diubah atau dihapus';
END;
$$;

-- Pastikan trigger-nya ada (dibuat pertama kali oleh migrasi Fase 3;
-- dibuat ulang di sini supaya migrasi ini lengkap dan dapat diuji sendiri).
DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON public.audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_audit_logs_immutable();

-- ---------------------------------------------------------------------------
-- 5. RPC archive_audit_logs(p_before date) RETURNS bigint
--    Memindahkan baris audit_logs dengan created_at < 00:00 UTC tanggal
--    p_before ke audit_logs_archive, lalu menghapusnya dari tabel aktif.
--    Urutan dijamin: INSERT ke arsip DULU, baru DELETE — dan jumlah baris
--    yang dihapus HARUS sama dengan yang diarsipkan, kalau tidak transaksi
--    dibatalkan (tidak ada baris audit yang hilang tanpa jejak).
--    p_before NULL = kebijakan default: CURRENT_DATE - INTERVAL '1 year'.
--    Cutoff di masa depan ditolak (tidak ada alasan sah mengarsipkan
--    baris yang belum berumur 1 tahun, apalagi baris hari ini).
--    Setiap pengarsipan nyata (n > 0) meninggalkan SATU baris jejak di
--    audit_logs (action 'ARCHIVE', new_data berisi jumlah + cutoff) supaya
--    pengarsipan itu sendiri tercatat; baris jejak ini dibuat SETELAH
--    DELETE sehingga tidak ikut terarsip di run yang sama.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_audit_logs(p_before date DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_cutoff    date := COALESCE(p_before, CURRENT_DATE - INTERVAL '1 year');
  v_cutoff_ts timestamptz := v_cutoff::timestamptz;
  v_archived  bigint := 0;
  v_deleted   bigint := 0;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Hanya super admin yang boleh mengarsipkan audit log';
  END IF;

  IF v_cutoff > CURRENT_DATE THEN
    RAISE EXCEPTION 'Cutoff arsip % tidak boleh di masa depan', v_cutoff;
  END IF;

  -- Nyalakan jalan keluar guard (SET LOCAL: hanya transaksi ini).
  PERFORM set_config('app.audit_archive_active', 'on', true);

  -- (a) Insert ke arsip DULU — tidak ada baris yang hilang tanpa jejak.
  INSERT INTO public.audit_logs_archive
    (id, actor_id, action, entity_type, entity_id, old_data, new_data, created_at)
  SELECT id, actor_id, action, entity_type, entity_id, old_data, new_data, created_at
    FROM public.audit_logs
   WHERE created_at < v_cutoff_ts;
  GET DIAGNOSTICS v_archived = ROW_COUNT;

  -- (b) Baru hapus dari tabel aktif — guard mengizinkan karena flag menyala.
  DELETE FROM public.audit_logs
   WHERE created_at < v_cutoff_ts;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF v_deleted <> v_archived THEN
    RAISE EXCEPTION 'Pengarsipan dibatalkan: % baris diarsipkan tapi % baris terhapus',
      v_archived, v_deleted;
  END IF;

  -- (c) Jejak run ini di log aktif (hanya bila ada yang dipindah).
  IF v_archived > 0 THEN
    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, new_data)
    VALUES (
      auth.uid(),
      'ARCHIVE',
      'audit_logs',
      NULL,
      jsonb_build_object(
        'archived_rows', v_archived,
        'cutoff', v_cutoff,
        'archived_at', now()
      )
    );
  END IF;

  RETURN v_archived;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_audit_logs(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.archive_audit_logs(date) TO authenticated;
