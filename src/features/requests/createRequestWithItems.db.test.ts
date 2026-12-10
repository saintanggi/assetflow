// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * R-4: pembuatan permintaan + item harus atomik (migrasi 20261210000013).
 *
 * Menjalankan file migrasi ASLI ke PGlite di atas stub minimal (tabel +
 * trigger penomoran request_number + has_permission/auth.uid) lalu
 * membuktikan: sukses membuat header + semua item sekaligus, dan gagal di
 * satu baris membatalkan SELURUH permintaan (tidak ada header yatim).
 */

const migration = readFileSync(
  new URL(
    "../../../supabase/migrations/20261210000013_create_request_with_items.sql",
    import.meta.url
  ),
  "utf8"
);

const ITEM_A = "00000000-0000-0000-0000-000000000011";
const ITEM_B = "00000000-0000-0000-0000-000000000012";
const ITEM_UNKNOWN = "00000000-0000-0000-0000-000000000099";

let db: PGlite;

async function createReq(lines: unknown[], ticket = "TKT-001") {
  const res = await db.query<{ create_request_with_items: { id: string; request_number: string } }>(
    `SELECT public.create_request_with_items($1::text, CURRENT_DATE, 'Gerai Jatimulya', NULL::text, NULL::text, $2::jsonb) AS create_request_with_items`,
    [ticket, JSON.stringify(lines)]
  );
  return res.rows[0]?.create_request_with_items as { id: string; request_number: string };
}

async function counts(): Promise<{ req: number; items: number }> {
  const r = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.requests`);
  const i = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.request_items`);
  return { req: Number(r.rows[0]?.n ?? 0), items: Number(i.rows[0]?.n ?? 0) };
}

describe("migrasi 20261210000013 — create_request_with_items atomik (PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
        SELECT '00000000-0000-0000-0000-000000000001'::uuid $$;
      CREATE OR REPLACE FUNCTION public.has_permission(p_code text)
        RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;

      CREATE TABLE public.inventory_items(id uuid PRIMARY KEY, name text);
      CREATE TABLE public.requests(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_number text,
        ticket_no text, request_date date, branch_name text, branch_code text,
        status text NOT NULL DEFAULT 'diajukan', requested_by uuid,
        reviewed_by uuid, reviewed_at timestamptz, rejection_reason text,
        notes text, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.request_items(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid,
        item_id uuid, qty_requested numeric, qty_approved numeric,
        qty_shipped numeric NOT NULL DEFAULT 0, barcode text,
        serial_number text, item_type text, status_aset text, resi text,
        item_status text NOT NULL DEFAULT 'menunggu', notes text,
        processed_by uuid, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );

      -- Penomoran request_number (salinan ringkas trigger migrasi 000007).
      CREATE SEQUENCE IF NOT EXISTS public.request_number_seq START 1;
      CREATE OR REPLACE FUNCTION public.next_request_number()
      RETURNS text LANGUAGE plpgsql AS $$
      DECLARE v_year text := to_char(now(), 'YYYY'); v_n bigint;
      BEGIN
        v_n := nextval('public.request_number_seq');
        RETURN 'REQ-' || v_year || '-' || lpad(v_n::text, 6, '0');
      END $$;
      CREATE OR REPLACE FUNCTION public.requests_set_number()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.request_number IS NULL OR NEW.request_number = '' THEN
          NEW.request_number := public.next_request_number();
        END IF;
        NEW.updated_at := now();
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS trg_requests_set_number ON public.requests;
      CREATE TRIGGER trg_requests_set_number
        BEFORE INSERT OR UPDATE ON public.requests
        FOR EACH ROW EXECUTE FUNCTION public.requests_set_number();

      INSERT INTO public.inventory_items VALUES
        ('${ITEM_A}', 'MONITOR'),
        ('${ITEM_B}', 'Printer Barcode');
    `);

    // Jalankan file migrasi ASLI (bukan salinan).
    await db.exec(migration);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("sukses: header + 2 item terbentuk, nomor permintaan terisi", async () => {
    const out = await createReq([
      { item_id: ITEM_A, qty: 5, item_type: null, status_aset: "ASSET BARU", serial_number: null, notes: "Status request: Pinjam" },
      { item_id: ITEM_B, qty: 2, item_type: null, status_aset: "ASSET RETUR", serial_number: "SN-1", notes: null },
    ]);
    expect(out.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(out.request_number).toMatch(/^REQ-\d{4}-000001$/);
    expect(await counts()).toEqual({ req: 1, items: 2 });
    const items = await db.query<{ item_id: string; qty_requested: string }>(
      `SELECT item_id, qty_requested FROM public.request_items WHERE request_id = $1 ORDER BY qty_requested DESC`,
      [out.id]
    );
    expect(items.rows).toEqual([
      { item_id: ITEM_A, qty_requested: "5" },
      { item_id: ITEM_B, qty_requested: "2" },
    ]);
  });

  it("gagal di baris ke-2 (barang tak dikenal): TIDAK ada header yatim", async () => {
    await expect(
      createReq([
        { item_id: ITEM_A, qty: 1, status_aset: "ASSET BARU" },
        { item_id: ITEM_UNKNOWN, qty: 1, status_aset: "ASSET BARU" },
      ], "TKT-002")
    ).rejects.toThrow(/Barang tidak ditemukan/);
    expect(await counts()).toEqual({ req: 1, items: 2 });
  });

  it("barang ganda di baris yang sama: ditolak dengan nama barang, tanpa header yatim", async () => {
    await expect(
      createReq([
        { item_id: ITEM_B, qty: 1, status_aset: "ASSET BARU" },
        { item_id: ITEM_B, qty: 3, status_aset: "ASSET BARU" },
      ], "TKT-003")
    ).rejects.toThrow(/Barang "Printer Barcode" dipilih dua kali/);
    expect(await counts()).toEqual({ req: 1, items: 2 });
  });

  it("qty 0: ditolak dengan nama barang, tanpa header yatim", async () => {
    await expect(
      createReq([{ item_id: ITEM_A, qty: 0, status_aset: "ASSET BARU" }], "TKT-004")
    ).rejects.toThrow(/Qty barang "MONITOR" harus lebih dari 0/);
    expect(await counts()).toEqual({ req: 1, items: 2 });
  });

  it("tanpa izin requests.create: ditolak sebelum insert apa pun", async () => {
    await db.exec(
      `CREATE OR REPLACE FUNCTION public.has_permission(p_code text) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;`
    );
    await expect(
      createReq([{ item_id: ITEM_A, qty: 1, status_aset: "ASSET BARU" }], "TKT-005")
    ).rejects.toThrow(/Tidak punya izin membuat permintaan/);
    expect(await counts()).toEqual({ req: 1, items: 2 });
  });
});
