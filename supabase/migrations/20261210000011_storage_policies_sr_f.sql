-- Fase 3 (Sedang+Rendah) kelompok F — S-11 + S-19.
-- 10 Des 2026. Idempotent: semua policy di-DROP dulu sebelum dibuat ulang,
-- trigger di-DROP dulu, fungsi memakai CREATE OR REPLACE.
--
-- S-11: policy Storage bucket surat-jalan / item-photos tidak mencakup peran
-- yang justru wajib upload foto. admin_gudang hanya punya
-- inventory.receive / inventory.issue / inventory.transfer / inventory.adjust
-- (tanpa inventory.manage), sementara rute /transaksi/masuk-keluar hanya
-- mensyaratkan receive/issue dan form mewajibkan foto surat jalan.
-- Perbaikan: tambahkan inventory.receive + inventory.issue ke INSERT/UPDATE
-- bucket surat-jalan, dan inventory.receive ke INSERT bucket item-photos.
-- TIDAK dilonggarkan lebih dari itu (transfer tidak ditambahkan; DELETE
-- surat-jalan justru dipersempit di bawah, S-19).
--
-- S-19: foto Surat Jalan bisa dihapus luas tanpa jejak (policy delete lama
-- mengizinkan siapa pun dengan inventory.manage/adjust/settings.manage/
-- super admin menghapus file siapa saja; penghapusan storage.objects tidak
-- tercatat di audit_logs). Perbaikan:
--   a) policy DELETE bucket surat-jalan dipersempit menjadi super admin
--      SAJA. Dipilih super-admin-only (bukan pemilik + super admin) karena
--      aplikasi TIDAK punya alur hapus foto surat jalan sama sekali —
--      tidak ada pemanggilan storage.remove() untuk bucket surat-jalan di
--      src/ — jadi tidak ada alur gudang yang sah yang rusak.
--   b) trigger AFTER DELETE di storage.objects (bucket surat-jalan dan
--      item-photos) mencatat setiap penghapusan ke public.audit_logs
--      (action 'storage.delete', entity_type 'storage.objects', old_data
--      berisi bucket_id/name/owner/metadata). Fungsi dibungkus exception
--      handler agar pencatatan yang gagal tidak pernah menggagalkan
--      penghapusan itu sendiri.
--   Batasan yang diketahui: trigger hanya mencatat penghapusan yang lewat
--   storage.objects (API Storage / dashboard); penghapusan file langsung di
--   level object storage di luar API Supabase tidak tercatat. Foto yang
--   sudah terhapus tetap tidak bisa dipulihkan dari audit log (hanya jejak).
--
-- R-12 (TIDAK diperbaiki — trade-off yang diterima, didokumentasikan di
-- sini dan di docs/AUDIT-REMEDIATION-SUMMARY.md): resolve_login_email
-- (20261015000028) mengembalikan email asli untuk username aktif vs alamat
-- hasil konstruksi <username>@inventory.internal untuk yang tidak aktif,
-- sehingga penyerang anonim bisa memastikan username mana yang aktif.
-- Ini disengaja: login username butuh resolusi email tanpa membuka tabel
-- user_accounts ke anon (policy anon SELECT penuh sudah dicabut di migrasi
-- yang sama). Menutup celah berarti fungsi selalu mengembalikan alamat
-- konstruksi — login tetap gagal untuk username salah, tapi pesan error
-- menjadi kurang jelas dan alur login berubah. Diputuskan: diterima sebagai
-- trade-off yang diketahui; bukan prioritas. Bila nanti ingin ditutup,
-- ubah fungsi agar selalu mengembalikan alamat konstruksi dan/atau tambah
-- rate limit di jalur ini.

-- ============ S-11: surat-jalan INSERT / UPDATE ============
DROP POLICY IF EXISTS "surat-jalan authenticated write" ON storage.objects;
CREATE POLICY "surat-jalan authenticated write"
ON storage.objects FOR INSERT
WITH CHECK (
  bucket_id = 'surat-jalan'
  AND (
    public.has_permission('inventory.manage')
    OR public.has_permission('inventory.adjust')
    OR public.has_permission('inventory.receive')
    OR public.has_permission('inventory.issue')
    OR public.has_permission('settings.manage')
    OR public.is_super_admin()
  )
);

DROP POLICY IF EXISTS "surat-jalan authenticated update" ON storage.objects;
CREATE POLICY "surat-jalan authenticated update"
ON storage.objects FOR UPDATE
USING (
  bucket_id = 'surat-jalan'
  AND (
    public.has_permission('inventory.manage')
    OR public.has_permission('inventory.adjust')
    OR public.has_permission('inventory.receive')
    OR public.has_permission('inventory.issue')
    OR public.has_permission('settings.manage')
    OR public.is_super_admin()
  )
);

-- ============ S-19a: surat-jalan DELETE hanya super admin ============
DROP POLICY IF EXISTS "surat-jalan authenticated delete" ON storage.objects;
CREATE POLICY "surat-jalan authenticated delete"
ON storage.objects FOR DELETE
USING (
  bucket_id = 'surat-jalan'
  AND public.is_super_admin()
);

-- ============ S-11: item-photos INSERT (+receive) ============
-- UPDATE/DELETE item-photos TIDAK diubah: hapus foto barang hanya dipakai
-- dari alur hapus master (super-admin-only, best effort di
-- InventoryListPage.tsx), jadi tidak ada alasan melonggarkannya.
DROP POLICY IF EXISTS "item-photos authenticated write" ON storage.objects;
CREATE POLICY "item-photos authenticated write"
ON storage.objects FOR INSERT
WITH CHECK (
  bucket_id = 'item-photos'
  AND (
    public.has_permission('inventory.manage')
    OR public.has_permission('inventory.adjust')
    OR public.has_permission('inventory.receive')
    OR public.has_permission('settings.manage')
    OR public.is_super_admin()
  )
);

-- ============ S-19b: catat penghapusan file storage ke audit_logs ============
CREATE OR REPLACE FUNCTION public.log_storage_object_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
BEGIN
  BEGIN
    INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, old_data)
    VALUES (
      auth.uid(),
      'storage.delete',
      'storage.objects',
      OLD.id::text,
      jsonb_build_object(
        'bucket_id', OLD.bucket_id,
        'name', OLD.name,
        'owner', OLD.owner,
        'metadata', OLD.metadata
      )
    );
  EXCEPTION WHEN OTHERS THEN
    -- Pencatatan audit tidak boleh menggagalkan penghapusan itu sendiri.
    NULL;
  END;
  RETURN OLD;
END;
$function$;

REVOKE ALL ON FUNCTION public.log_storage_object_delete() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_log_storage_delete ON storage.objects;
CREATE TRIGGER trg_log_storage_delete
  AFTER DELETE ON storage.objects
  FOR EACH ROW
  WHEN (OLD.bucket_id IN ('surat-jalan', 'item-photos'))
  EXECUTE FUNCTION public.log_storage_object_delete();
