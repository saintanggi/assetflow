-- =============================================================================
-- MIGRASI: RATE LIMIT /api/chat — T-6 (audit 10 Des 2026)
-- Sifat : 100% ADDITIVE, IDEMPOTEN, NON-BREAKING.
--
-- Masalah (T-6): endpoint /api/chat tidak membatasi jumlah panggilan per
-- user/IP/waktu; akun login mana pun bisa memanggil berulang-ulang dan
-- menghabiskan kuota/kredit NVIDIA NIM.
--
-- Perbaikan: counter per user per jendela jam di Supabase (bukan layanan
-- berbayar baru seperti Upstash/Vercel KV, bukan in-memory yang tidak jalan
-- antar instance serverless) + SATU fungsi RPC atomik cek-dan-tambah
-- (check_chat_rate_limit) sehingga tidak ada race antar instance.
-- api/chat.ts memanggil RPC ini sebelum memanggil NVIDIA; bila limit
-- tercapai, kembalikan 429 dan NVIDIA tidak dipanggil.
--
-- Batas: 30 panggilan per user per jam (ujung atas rekomendasi audit 20-30;
-- pemakaian normal Tanya Agent jauh di bawah itu, sementara 30 masih
-- menahan pengurasan kredit bila satu akun disalahgunakan).
--
-- Keamanan:
-- - Fungsi SECURITY DEFINER memakai auth.uid() dari JWT pemanggil, jadi
--   user_id tidak bisa dipalsukan lewat parameter (tidak ada parameter
--   user_id sama sekali).
-- - RLS AKTIF di chat_rate_limits TANPA policy apa pun: user tidak bisa
--   baca/tulis counter langsung (bahkan barisnya sendiri); hanya
--   service_role dan fungsi SECURITY DEFINER ini yang bisa menyentuh tabel.
-- - GRANT EXECUTE hanya ke authenticated (anon tidak bisa memanggil).
-- - Fungsi tidak pernah mencatat isi pesan — hanya hitungan per user.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Tabel counter: satu baris per (user, jendela jam).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.chat_rate_limits (
  user_id uuid NOT NULL,
  window_start timestamptz NOT NULL,
  count integer NOT NULL DEFAULT 1 CHECK (count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, window_start)
);

COMMENT ON TABLE public.chat_rate_limits IS
  'Counter rate limit Tanya Agent (T-6): jumlah panggilan /api/chat per user per jendela jam. Ditulis hanya oleh fungsi SECURITY DEFINER check_chat_rate_limit; RLS aktif tanpa policy sehingga user tidak bisa membaca/mengubahnya langsung.';

-- RLS aktif TANPA policy: tolak semua akses langsung (SELECT/INSERT/
-- UPDATE/DELETE) dari peran user; service_role dan fungsi SECURITY DEFINER
-- tetap bisa karena keduanya melewati RLS.
ALTER TABLE public.chat_rate_limits ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- 2. RPC atomik cek-dan-tambah: check_chat_rate_limit(p_limit, p_window_minutes)
--    RETURNS jsonb { allowed, remaining, count, limit, reset_at }.
--    Satu statement INSERT ... ON CONFLICT ... RETURNING, jadi hitungan
--    tidak bisa balapan antar instance serverless.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_chat_rate_limit(
  p_limit integer DEFAULT 30,
  p_window_minutes integer DEFAULT 60
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id uuid;
  v_window_seconds double precision;
  v_window_start timestamptz;
  v_count integer;
BEGIN
  -- User diambil dari JWT pemanggil (auth.uid), bukan dari parameter,
  -- sehingga pemanggil tidak bisa mengklaim user_id orang lain.
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'remaining', 0,
      'count', 0,
      'limit', GREATEST(COALESCE(p_limit, 30), 1),
      'reset_at', NULL
    );
  END IF;

  p_limit := GREATEST(COALESCE(p_limit, 30), 1);
  p_window_minutes := GREATEST(COALESCE(p_window_minutes, 60), 1);
  v_window_seconds := p_window_minutes * 60;
  -- Jendela sejajar jam (60 mnt) atau kelipatan menitnya, dihitung dari epoch.
  v_window_start := to_timestamp(
    floor(extract(epoch FROM now()) / v_window_seconds) * v_window_seconds
  );

  -- Prune baris jendela lama (> 7 hari) agar tabel tetap kecil:
  -- satu baris per user per jam, jadi prune berkala sudah cukup.
  DELETE FROM public.chat_rate_limits
  WHERE window_start < now() - interval '7 days';

  INSERT INTO public.chat_rate_limits (user_id, window_start, count, updated_at)
  VALUES (v_user_id, v_window_start, 1, now())
  ON CONFLICT (user_id, window_start)
  DO UPDATE SET
    count = public.chat_rate_limits.count + 1,
    updated_at = now()
  RETURNING count INTO v_count;

  RETURN jsonb_build_object(
    'allowed', v_count <= p_limit,
    'remaining', GREATEST(p_limit - v_count, 0),
    'count', v_count,
    'limit', p_limit,
    'reset_at', v_window_start + make_interval(mins => p_window_minutes)
  );
END;
$$;

COMMENT ON FUNCTION public.check_chat_rate_limit(integer, integer) IS
  'T-6: cek-dan-tambah atomik rate limit /api/chat. Mengembalikan allowed=false bila panggilan ke-ini melewati p_limit dalam jendela p_window_minutes (default 30/jam). Dipakai api/chat.ts sebelum memanggil NVIDIA.';

-- Hanya user login yang boleh memanggil (anon ditolak PostgREST).
GRANT EXECUTE ON FUNCTION public.check_chat_rate_limit(integer, integer) TO authenticated;
