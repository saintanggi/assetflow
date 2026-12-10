// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Tes kebijakan arsip audit log T-11 (migrasi 20261210000007).
 *
 * Menjalankan file migrasi ASLI ke PGlite dengan stub minimal (auth.uid(),
 * is_super_admin() versi produksi Fase 3, tabel audit_logs), lalu memeriksa:
 *  1. Idempotensi migrasi.
 *  2. Tabel arsip ada dengan kolom yang sama seperti audit_logs (+ archived_at).
 *  3. Bukan super admin ditolak & tidak ada baris yang bergerak.
 *  4. Cutoff masa depan ditolak.
 *  5. Cutoff '2000-01-01' mengembalikan 0 dan jumlah baris tidak berubah
 *     (cermin uji aman di produksi).
 *  6. Super admin mengarsipkan baris lama: jumlah benar, isi arsip identik,
 *     baris hilang dari tabel aktif, baris baru tetap; run kedua = 0.
 *  7. Sifat append-only tetap: DELETE/UPDATE langsung pada audit_logs dan
 *     audit_logs_archive tetap ditolak (satu-satunya jalan keluar adalah
 *     RPC arsip itu sendiri).
 *  8. Fungsi SECURITY DEFINER baru terkunci search_path.
 */

const migrationSql = readFileSync(
  new URL(
    "../../supabase/migrations/20261210000007_audit_log_archive.sql",
    import.meta.url
  ),
  "utf8"
);

const UID_SA = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const UID_USER = "dddddddd-dddd-dddd-dddd-dddddddddddd";
const ROLE_SA = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const ROLE_USER = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";

const OLD_1 = "11111111-1111-1111-1111-111111111111";
const OLD_2 = "22222222-2222-2222-2222-222222222222";
const NEW_1 = "33333333-3333-3333-3333-333333333333";
const NEW_2 = "44444444-4444-4444-4444-444444444444";

let db: PGlite;

async function setUid(uid: string | null): Promise<void> {
  await db.query(`SELECT set_config('test.uid', $1, false)`, [uid ?? ""]);
}

async function counts(): Promise<{ active: number; archive: number }> {
  const res = await db.query<{ active: string; archive: string }>(`
    SELECT
      (SELECT count(*) FROM public.audit_logs) AS active,
      (SELECT count(*) FROM public.audit_logs_archive) AS archive
  `);
  return {
    active: Number(res.rows[0].active),
    archive: Number(res.rows[0].archive),
  };
}

async function archive(pBefore: string | null): Promise<number> {
  const res = await db.query<{ v: string }>(
    `SELECT public.archive_audit_logs($1::date) AS v`,
    [pBefore]
  );
  return Number(res.rows[0].v);
}

describe("T-11 arsip audit log (PostgreSQL/PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE SCHEMA IF NOT EXISTS auth;
      DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;

      CREATE TABLE public.roles (id uuid PRIMARY KEY, name text UNIQUE NOT NULL);
      CREATE TABLE public.profiles (id uuid PRIMARY KEY, role_id uuid REFERENCES public.roles(id), is_active boolean DEFAULT true);
      CREATE TABLE public.user_accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), auth_user_id uuid UNIQUE, role text, is_active boolean DEFAULT true);
      CREATE TABLE public.audit_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_id uuid,
        action text NOT NULL,
        entity_type text NOT NULL,
        entity_id text,
        old_data jsonb,
        new_data jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      -- Salinan is_super_admin() produksi (Fase 3): cek user_accounts dulu,
      -- fallback ke profiles + roles.
      CREATE OR REPLACE FUNCTION public.is_super_admin()
      RETURNS boolean
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = public, extensions
      AS $fn$
      DECLARE
        v_user   uuid := auth.uid();
        v_role   text;
        v_active boolean;
      BEGIN
        IF v_user IS NULL THEN
          RETURN false;
        END IF;
        SELECT ua.role, ua.is_active INTO v_role, v_active
          FROM public.user_accounts ua
         WHERE ua.auth_user_id = v_user
         LIMIT 1;
        IF FOUND THEN
          RETURN COALESCE(v_active, false) AND v_role = 'super_admin';
        END IF;
        RETURN EXISTS (
          SELECT 1
            FROM public.profiles p
            JOIN public.roles r ON r.id = p.role_id
           WHERE p.id = v_user
             AND r.name = 'super_admin'
             AND COALESCE(p.is_active, false)
        );
      END;
      $fn$;

      INSERT INTO public.roles (id, name) VALUES
        ('${ROLE_SA}', 'super_admin'),
        ('${ROLE_USER}', 'admin_gudang');
      INSERT INTO public.profiles (id, role_id, is_active) VALUES
        ('${UID_SA}', '${ROLE_SA}', true),
        ('${UID_USER}', '${ROLE_USER}', true);

      -- 2 baris lama (2020 & 2025) + 2 baris baru (hari ini).
      INSERT INTO public.audit_logs (id, actor_id, action, entity_type, entity_id, old_data, new_data, created_at) VALUES
        ('${OLD_1}', '${UID_SA}', 'INSERT', 'requests', 'req-lama-1', NULL, '{"a": 1}'::jsonb, '2020-06-15 10:00:00+00'),
        ('${OLD_2}', '${UID_USER}', 'UPDATE', 'inventory_items', 'item-lama-2', '{"qty": 1}'::jsonb, '{"qty": 2}'::jsonb, '2025-03-01 08:30:00+00'),
        ('${NEW_1}', '${UID_SA}', 'INSERT', 'requests', 'req-baru-1', NULL, '{"a": 2}'::jsonb, now()),
        ('${NEW_2}', '${UID_USER}', 'DELETE', 'assets', 'aset-baru-2', '{"x": true}'::jsonb, NULL, now());
    `);

    await db.exec(migrationSql);
  });

  afterAll(async () => {
    await db.close();
  });

  it("1. migrasi T-11 bersifat idempoten", async () => {
    await expect(db.exec(migrationSql)).resolves.not.toThrow();
    const c = await counts();
    expect(c).toEqual({ active: 4, archive: 0 });
  });

  it("2. tabel arsip punya kolom yang sama seperti audit_logs (+ archived_at)", async () => {
    const cols = await db.query<{ table: string; col: string }>(`
      SELECT table_name AS "table", column_name AS col
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('audit_logs', 'audit_logs_archive')
       ORDER BY table_name, ordinal_position
    `);
    const active = cols.rows
      .filter((r) => r.table === "audit_logs")
      .map((r) => r.col);
    const archived = cols.rows
      .filter((r) => r.table === "audit_logs_archive")
      .map((r) => r.col);
    expect(active).toEqual([
      "id",
      "actor_id",
      "action",
      "entity_type",
      "entity_id",
      "old_data",
      "new_data",
      "created_at",
    ]);
    expect(archived).toEqual([...active, "archived_at"]);
  });

  it("3. bukan super admin ditolak dan tidak ada baris yang bergerak", async () => {
    await setUid(UID_USER);
    await expect(archive("2026-01-01")).rejects.toThrow(/super admin/i);
    await setUid(null);
    await expect(archive("2026-01-01")).rejects.toThrow(/super admin/i);
    expect(await counts()).toEqual({ active: 4, archive: 0 });
  });

  it("4. cutoff di masa depan ditolak", async () => {
    await setUid(UID_SA);
    await expect(archive("2999-01-01")).rejects.toThrow(/masa depan/i);
    expect(await counts()).toEqual({ active: 4, archive: 0 });
  });

  it("5. cutoff '2000-01-01' mengembalikan 0 dan jumlah baris tidak berubah", async () => {
    await setUid(UID_SA);
    await expect(archive("2000-01-01")).resolves.toBe(0);
    expect(await counts()).toEqual({ active: 4, archive: 0 });
  });

  it("6. super admin mengarsipkan baris lama; isi identik; run kedua = 0", async () => {
    await setUid(UID_SA);
    await expect(archive("2026-01-01")).resolves.toBe(2);

    // Baris lama pindah ke arsip dengan isi yang sama persis.
    const archived = await db.query<{
      id: string;
      action: string;
      entity_type: string;
      entity_id: string;
      old_data: unknown;
      new_data: unknown;
    }>(`
      SELECT id, action, entity_type, entity_id, old_data, new_data
        FROM public.audit_logs_archive ORDER BY created_at ASC
    `);
    expect(archived.rows).toEqual([
      {
        id: OLD_1,
        action: "INSERT",
        entity_type: "requests",
        entity_id: "req-lama-1",
        old_data: null,
        new_data: { a: 1 },
      },
      {
        id: OLD_2,
        action: "UPDATE",
        entity_type: "inventory_items",
        entity_id: "item-lama-2",
        old_data: { qty: 1 },
        new_data: { qty: 2 },
      },
    ]);

    // Tabel aktif: 2 baris baru + 1 baris jejak ARCHIVE dari run ini.
    const active = await db.query<{ id: string; action: string }>(`
      SELECT id, action FROM public.audit_logs
       WHERE action <> 'ARCHIVE' ORDER BY created_at ASC
    `);
    expect(active.rows.map((r) => r.id).sort()).toEqual(
      [NEW_1, NEW_2].sort()
    );
    // Jejak run tercatat sebagai baris ARCHIVE terpisah.
    const trace = await db.query<{ new_data: { archived_rows: number } }>(`
      SELECT new_data FROM public.audit_logs WHERE action = 'ARCHIVE'
    `);
    expect(trace.rows).toHaveLength(1);
    expect(trace.rows[0].new_data.archived_rows).toBe(2);

    // Idempoten: run kedua dengan cutoff sama tidak memindahkan apa pun.
    await expect(archive("2026-01-01")).resolves.toBe(0);
    expect(await counts()).toEqual({ active: 3, archive: 2 });
  });

  it("7. append-only tetap: DELETE/UPDATE langsung pada kedua tabel ditolak", async () => {
    await expect(
      db.query(`DELETE FROM public.audit_logs WHERE id = $1`, [NEW_1])
    ).rejects.toThrow(/permanen/i);
    await expect(
      db.query(`UPDATE public.audit_logs SET action = 'TAMPERED' WHERE id = $1`, [
        NEW_1,
      ])
    ).rejects.toThrow(/permanen/i);
    await expect(
      db.query(`DELETE FROM public.audit_logs_archive WHERE id = $1`, [OLD_1])
    ).rejects.toThrow(/permanen/i);
    await expect(
      db.query(
        `UPDATE public.audit_logs_archive SET action = 'TAMPERED' WHERE id = $1`,
        [OLD_1]
      )
    ).rejects.toThrow(/permanen/i);
    expect(await counts()).toEqual({ active: 3, archive: 2 });
  });

  it("8. fungsi SECURITY DEFINER baru terkunci search_path", async () => {
    const unpinned = await db.query<{ sig: string }>(`
      SELECT p.oid::regprocedure::text AS sig
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.prosecdef = true
         AND p.proname IN ('archive_audit_logs', 'guard_audit_logs_immutable', 'guard_audit_logs_archive_immutable')
         AND NOT EXISTS (
           SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
            WHERE cfg LIKE 'search_path=%'
         )
    `);
    expect(unpinned.rows).toEqual([]);
  });
});
