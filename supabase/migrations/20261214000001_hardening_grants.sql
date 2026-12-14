-- Hardening keamanan 14 Des 2026 (hasil uji keamanan, pengganti ARTEX).
-- SUDAH diterapkan langsung ke database produksi 14 Des 2026 sore;
-- file ini catatan migrasinya supaya repo = keadaan database.
--
-- Temuan yang ditutup:
-- 1. KRITIS: _change_balance & _apply_posted_effects (SECURITY DEFINER,
--    tanpa cek otorisasi) bisa dipanggil anon/authenticated — stok bisa
--    diubah melewati RLS.
-- 2. TINGGI: grant bawaan Supabase memberi TRUNCATE/TRIGGER/REFERENCES
--    ke anon/authenticated di semua tabel public (TRUNCATE tidak tunduk RLS).
--
-- PENTING untuk migrasi berikutnya: fungsi BARU tidak lagi otomatis bisa
-- dipanggil anon/authenticated. Fungsi yang memang dipanggil aplikasi
-- wajib diberi GRANT EXECUTE eksplisit di migrasinya, mis.:
--   GRANT EXECUTE ON FUNCTION public.nama_fungsi(...) TO authenticated;
-- Fungsi publik (katalog/login) beri GRANT ... TO anon, authenticated.

-- 1) Kunci penuh fungsi internal (tanpa cek otorisasi / hanya dipanggil
--    fungsi lain / trigger). service_role & pemilik tetap bisa.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN (
        '_change_balance','_apply_posted_effects','next_doc_number','promote_first_super_admin',
        'asset_movements_before_insert','assets_before_write','guard_profile_privilege',
        'guard_publish_grant','handle_new_user','inventory_items_before_insert','log_audit',
        'log_storage_object_delete','set_doc_number','stock_counts_before_insert',
        'sync_user_account_to_profile')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated', r.proname, r.args);
  END LOOP;
END $$;

-- 2) Cabut EXECUTE anon dari semua fungsi public lain, kecuali yang memang
--    publik (katalog, resolve login) dan helper policy RLS.
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname NOT IN (
        'get_public_asset','search_public_assets','search_public_inventory',
        'resolve_login_email','has_permission','is_staff','is_super_admin')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%I(%s) FROM PUBLIC, anon', r.proname, r.args);
  END LOOP;
END $$;

-- 3) Cabut hak berbahaya di tabel dari anon/authenticated
--    (RLS tetap mengatur SELECT/INSERT/UPDATE/DELETE).
REVOKE TRUNCATE, TRIGGER, REFERENCES ON ALL TABLES IN SCHEMA public FROM anon, authenticated;

-- 4) Sequence: anon tidak perlu UPDATE.
REVOKE UPDATE ON ALL SEQUENCES IN SCHEMA public FROM anon;

-- 5) Hak bawaan objek baru tidak mewarisi celah yang sama.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE TRUNCATE, TRIGGER, REFERENCES ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE UPDATE ON SEQUENCES FROM anon;
