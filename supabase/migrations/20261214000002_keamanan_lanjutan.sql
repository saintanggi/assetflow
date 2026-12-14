-- Perbaikan keamanan lanjutan 14 Des 2026 (temuan S-1, S-2, R-1, R-4
-- dari Uji_Keamanan_AssetFlow_20261214.md + filter kategori katalog publik).
--
-- STATUS: SUDAH diterapkan ke database produksi 14 Des 2026 sore
-- (atas Gas Anggi) dan terverifikasi probe anon: kategori aktif terbaca,
-- kolom description ditolak, app_settings anon kosong. Pengujian sebelum
-- penerapan dilakukan di transaksi ROLLBACK (simulasi peran
-- admin_ho/helper/admin_gudang/anon), tanpa mengubah data produksi.
--
-- Isi:
-- 1. S-1 app_settings: SELECT tidak lagi untuk semua authenticated,
--    hanya super admin / pemegang settings.manage (halaman Pengaturan).
--    Policy tulis tidak diubah (tetap super admin saja).
-- 2. S-2 request_items: trigger guard diperluas ke INSERT+UPDATE.
--    - review/approve/super admin tetap bypass penuh (koreksi baris
--      terminal oleh admin gudang tetap bisa; RPC admin terpisah yang
--      SECURITY DEFINER juga tetap jalan karena current_user=postgres).
--    - request_id (dan id) tidak bisa dipindah oleh create/process.
--    - Baris terminal (terkirim/ditolak) tidak bisa diubah substantif
--      (item, qty, status, tipe, status aset) oleh create/process;
--      barcode/SN/resi/notes/processed_by masih boleh (tandai barcode
--      & resi sesudah terkirim adalah alur sah).
--    - Process-only (helper) tidak bisa INSERT baris terminal atau
--      qty_shipped>0, dan UPDATE-nya tetap hanya status diproses/siap
--      + barcode/SN/resi (kini qty_requested/tipe/status aset juga dikunci).
--    - Create (admin_ho/admin_gudang) tetap bisa INSERT baris terkirim
--      dan UPDATE baris belum-terminal menjadi terkirim / ganti item_id
--      baris pending: itu alur sah upload dokumen & ganti barang, yang
--      memang menggabungkan baris ke request lama milik orang lain.
--    RESIDUAL RISK (disadari, dipertahankan demi alur upload): pemegang
--    requests.create masih bisa INSERT/UPDATE baris BELUM terminal pada
--    request orang lain (termasuk menjadikannya terkirim). Menutup ini
--    butuh ownership/status di policy dan akan mematahkan upload merge;
--    yang ditutup di sini adalah perusakan riwayat terminal & pemindahan
--    antar-request.
-- 3. R-1/R-4 user_accounts: policy "self read" & "superadmin all" dari
--    peran public -> authenticated (semantik sama; anon memang selalu
--    false karena auth.uid() null). "staff read" dipersempit ke baris
--    aktif saja, selaras profiles_select. Trade-off: nama akun nonaktif
--    tidak lagi terbaca staf lewat tabel langsung (fallback nama bisa
--    kosong di tampilan); RPC log transaksi SECURITY DEFINER tidak
--    terpengaruh RLS. profiles tidak diubah (sudah self/super/staf+aktif).
-- 4. asset_categories untuk katalog publik: anon boleh SELECT baris
--    aktif saja, dan hanya kolom id/code/name/is_active (description &
--    timestamp tidak dibuka). Grant tulis anon di tabel ini dicabut
--    (sebelumnya hanya ditahan RLS tanpa policy). Authenticated tetap.

-- ---------- 1) S-1: app_settings ----------
DROP POLICY IF EXISTS app_settings_select ON public.app_settings;
CREATE POLICY app_settings_select ON public.app_settings
  FOR SELECT TO authenticated
  USING (public.is_super_admin() OR public.has_permission('settings.manage'));

-- ---------- 2) S-2: guard request_items INSERT+UPDATE ----------
CREATE OR REPLACE FUNCTION public.guard_request_items_workflow()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_create boolean;
BEGIN
  -- Jalur sistem/RPC SECURITY DEFINER (current_user = pemilik fungsi)
  -- dan service role tidak dijaga di sini; penjagaannya di fungsi itu.
  IF auth.uid() IS NULL OR current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;

  -- Review/approve/super admin: bypass penuh (termasuk koreksi terminal).
  IF public.is_super_admin()
     OR public.has_permission('requests.review')
     OR public.has_permission('requests.approve') THEN
    RETURN NEW;
  END IF;

  v_create := public.has_permission('requests.create');

  IF TG_OP = 'INSERT' THEN
    -- Process-only tidak boleh menciptakan baris terminal/terkirim.
    -- Create boleh: upload dokumen memasukkan baris terkirim/pending.
    IF NOT v_create
       AND (NEW.item_status IN ('terkirim', 'ditolak')
            OR COALESCE(NEW.qty_shipped, 0) > 0) THEN
      RAISE EXCEPTION 'Izin ditolak: peran Anda tidak dapat membuat baris terkirim/ditolak';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE oleh create/process: baris tidak bisa dipindah antar-request.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.request_id IS DISTINCT FROM OLD.request_id THEN
    RAISE EXCEPTION 'Izin ditolak: baris item tidak dapat dipindah ke request lain';
  END IF;

  -- Baris terminal: hanya barcode/SN/resi/notes/processed_by yang boleh
  -- berubah; sisanya riwayat yang tidak boleh diutak-atik create/process.
  IF OLD.item_status IN ('terkirim', 'ditolak') THEN
    IF NEW.item_id IS DISTINCT FROM OLD.item_id
       OR NEW.qty_requested IS DISTINCT FROM OLD.qty_requested
       OR NEW.qty_approved IS DISTINCT FROM OLD.qty_approved
       OR NEW.qty_shipped IS DISTINCT FROM OLD.qty_shipped
       OR NEW.item_status IS DISTINCT FROM OLD.item_status
       OR NEW.item_type IS DISTINCT FROM OLD.item_type
       OR NEW.status_aset IS DISTINCT FROM OLD.status_aset THEN
      RAISE EXCEPTION 'Izin ditolak: baris terkirim/ditolak tidak dapat diubah; hubungi admin gudang untuk koreksi';
    END IF;
    RETURN NEW;
  END IF;

  -- Process-only pada baris belum terminal: hanya status proses +
  -- barcode/SN/resi (notes/processed_by ikut boleh).
  IF NOT v_create THEN
    IF NEW.qty_requested IS DISTINCT FROM OLD.qty_requested
       OR NEW.qty_approved IS DISTINCT FROM OLD.qty_approved
       OR NEW.qty_shipped IS DISTINCT FROM OLD.qty_shipped
       OR NEW.item_id IS DISTINCT FROM OLD.item_id
       OR NEW.item_type IS DISTINCT FROM OLD.item_type
       OR NEW.status_aset IS DISTINCT FROM OLD.status_aset
       OR (NEW.item_status IS DISTINCT FROM OLD.item_status
           AND NEW.item_status NOT IN ('diproses', 'siap')) THEN
      RAISE EXCEPTION 'Izin ditolak: peran Anda hanya dapat memperbarui status proses (diproses/siap) dan barcode/SN/resi';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_guard_request_items_workflow ON public.request_items;
CREATE TRIGGER trg_guard_request_items_workflow
  BEFORE INSERT OR UPDATE ON public.request_items
  FOR EACH ROW EXECUTE FUNCTION public.guard_request_items_workflow();

-- Fungsi trigger tidak perlu bisa dipanggil langsung (selaras hardening
-- 20261214000001; trigger tetap jalan tanpa grant EXECUTE pemanggil).
REVOKE EXECUTE ON FUNCTION public.guard_request_items_workflow()
  FROM PUBLIC, anon, authenticated;

-- ---------- 3) R-1/R-4: user_accounts ----------
DROP POLICY IF EXISTS "user_accounts self read" ON public.user_accounts;
CREATE POLICY "user_accounts self read"
  ON public.user_accounts FOR SELECT TO authenticated
  USING (auth_user_id = auth.uid());

DROP POLICY IF EXISTS "user_accounts superadmin all" ON public.user_accounts;
CREATE POLICY "user_accounts superadmin all"
  ON public.user_accounts FOR ALL TO authenticated
  USING (public.has_permission('users.manage'))
  WITH CHECK (public.has_permission('users.manage'));

DROP POLICY IF EXISTS "user_accounts staff read" ON public.user_accounts;
CREATE POLICY "user_accounts staff read"
  ON public.user_accounts FOR SELECT TO authenticated
  USING (public.is_staff() AND is_active);

-- ---------- 4) asset_categories: katalog publik anon ----------
DROP POLICY IF EXISTS asset_categories_select_anon ON public.asset_categories;
CREATE POLICY asset_categories_select_anon ON public.asset_categories
  FOR SELECT TO anon
  USING (is_active);

-- Anon hanya kolom yang dipakai filter katalog; description/timestamp
-- tertutup, dan tidak ada grant tulis anon di tabel ini.
REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.asset_categories FROM anon;
GRANT SELECT (id, code, name, is_active) ON TABLE public.asset_categories TO anon;
