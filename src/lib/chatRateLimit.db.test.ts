// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Tes integrasi PostgreSQL (PGlite) untuk migrasi
 * `20261210000005_chat_rate_limit.sql` (T-6, audit 10 Des 2026).
 *
 * Memverifikasi pada engine database asli:
 *  1. Idempotensi migrasi (aman dijalankan ulang).
 *  2. Counter naik per panggilan & menolak setelah batas (limit kecil).
 *  3. Counter terpisah per user.
 *  4. Jendela baru me-reset hitungan.
 *  5. Tanpa JWT (auth.uid() NULL) ditolak.
 *  6. RLS aktif di chat_rate_limits tanpa policy (akses langsung tertutup).
 */

const migrationSql = readFileSync(
  new URL(
    "../../supabase/migrations/20261210000005_chat_rate_limit.sql",
    import.meta.url
  ),
  "utf8"
);

const UID_A = "11111111-1111-1111-1111-111111111111";
const UID_B = "22222222-2222-2222-2222-222222222222";

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  count: number;
  limit: number;
  reset_at: string | null;
}

let db: PGlite;

async function setActor(uid: string | null) {
  await db.query(`SELECT set_config('test.uid', $1, false)`, [uid ?? ""]);
}

async function callLimit(
  limit = 3,
  windowMinutes = 60
): Promise<RateLimitResult> {
  const rows = await db.query<{ r: RateLimitResult }>(
    `SELECT public.check_chat_rate_limit($1, $2) AS r`,
    [limit, windowMinutes]
  );
  return rows.rows[0].r;
}

describe("rate limit /api/chat — check_chat_rate_limit (PostgreSQL/PGlite)", () => {
  // PGlite init + eksekusi migrasi bisa >10 detik saat suite penuh jalan
  // paralel (VM 1,5 CPU); beri hook timeout 60 detik supaya tidak gugur
  // karena antrean, bukan karena gagal.
  beforeAll(async () => {
    db = new PGlite();

    // Bootstrap minimal: skema auth + stub auth.uid() seperti harness
    // auditP0Fixes.db.test.ts (di produksi auth.uid() berasal dari JWT).
    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS auth;

      DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
      GRANT USAGE ON SCHEMA auth TO authenticated;
      GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
    `);

    await db.exec(migrationSql);
  }, 60000);

  afterAll(async () => {
    await db.close();
  });

  it("1. migrasi idempotent: dijalankan ulang tanpa error, tabel tetap ada", async () => {
    await expect(db.exec(migrationSql)).resolves.not.toThrow();
    const tables = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_tables WHERE schemaname = 'public' AND tablename = 'chat_rate_limits'`
    );
    expect(tables.rows[0].n).toBe("1");
  });

  it("2. counter naik per panggilan & menolak setelah batas (limit 3)", async () => {
    await setActor(UID_A);
    const r1 = await callLimit(3, 60);
    expect(r1).toMatchObject({ allowed: true, count: 1, remaining: 2, limit: 3 });
    const r2 = await callLimit(3, 60);
    expect(r2).toMatchObject({ allowed: true, count: 2, remaining: 1 });
    const r3 = await callLimit(3, 60);
    expect(r3).toMatchObject({ allowed: true, count: 3, remaining: 0 });
    // Panggilan ke-4 melewati batas: ditolak, counter tetap tercatat.
    const r4 = await callLimit(3, 60);
    expect(r4).toMatchObject({ allowed: false, count: 4, remaining: 0 });
    expect(typeof r4.reset_at).toBe("string");
  });

  it("3. counter terpisah per user: user lain mulai dari 1", async () => {
    await setActor(UID_B);
    const r = await callLimit(3, 60);
    expect(r).toMatchObject({ allowed: true, count: 1, remaining: 2 });
  });

  it("4. jendela baru me-reset hitungan", async () => {
    await setActor(UID_A);
    // Geser baris user A ke jendela satu jam lalu, lalu panggil lagi:
    // harus masuk jendela baru dengan count 1 dan allowed true.
    await db.query(
      `UPDATE public.chat_rate_limits SET window_start = window_start - interval '2 hours' WHERE user_id = $1`,
      [UID_A]
    );
    const r = await callLimit(3, 60);
    expect(r).toMatchObject({ allowed: true, count: 1, remaining: 2 });
  });

  it("5. tanpa JWT (auth.uid() NULL) ditolak tanpa menulis counter", async () => {
    await setActor(null);
    const before = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.chat_rate_limits`
    );
    const r = await callLimit(3, 60);
    expect(r).toMatchObject({ allowed: false, count: 0, remaining: 0 });
    const after = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.chat_rate_limits`
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("6. RLS aktif di chat_rate_limits dan tanpa policy (akses langsung tertutup)", async () => {
    const rel = await db.query<{ rls: boolean }>(
      `SELECT relrowsecurity AS rls FROM pg_class WHERE relname = 'chat_rate_limits'`
    );
    expect(rel.rows[0].rls).toBe(true);
    const policies = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_policies WHERE tablename = 'chat_rate_limits'`
    );
    expect(policies.rows[0].n).toBe("0");
    // Sebagai authenticated, SELECT langsung DITOLAK mentah-mentah:
    // tidak ada GRANT apa pun ke tabel ini (bukan sekadar 0 baris) —
    // satu-satunya jalur adalah RPC SECURITY DEFINER.
    await setActor(UID_A);
    await db.exec(`SET ROLE authenticated`);
    try {
      await expect(
        db.query(`SELECT * FROM public.chat_rate_limits`)
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await db.exec(`RESET ROLE`);
    }
  });
});
