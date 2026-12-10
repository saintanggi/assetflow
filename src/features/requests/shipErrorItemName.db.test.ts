// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * R-2: pesan error RPC kirim menyebut nama barang (migrasi 20261210000012).
 *
 * Menjalankan file migrasi ASLI ke PGlite di atas stub minimal (tabel +
 * has_permission/is_super_admin/_apply_posted_effects/auth.uid) lalu
 * membuktikan pesan errornya menyebut nama barang, bukan UUID mentah —
 * termasuk jalur sukses yang tidak boleh berubah perilakunya.
 */

const migration = readFileSync(
  new URL(
    "../../../supabase/migrations/20261210000012_ship_error_item_name.sql",
    import.meta.url
  ),
  "utf8"
);

const REQ = "00000000-0000-0000-0000-000000000001";
const LOC_BARU = "00000000-0000-0000-0000-0000000000b1";
const LOC_RETUR = "00000000-0000-0000-0000-0000000000b2";
const LOC_UNREADY = "00000000-0000-0000-0000-0000000000b3";
const ITEM_A = "00000000-0000-0000-0000-000000000011";
const ITEM_B = "00000000-0000-0000-0000-000000000012";
const RI_A = "00000000-0000-0000-0000-000000000021";
const RI_B = "00000000-0000-0000-0000-000000000022";
const RI_C = "00000000-0000-0000-0000-000000000023";

let db: PGlite;

async function ship(requestId: string, lines: unknown[]) {
  const res = await db.query<{ ship_request_items: string }>(
    `SELECT public.ship_request_items($1::uuid, NULL::uuid, $2::jsonb, 'tes', false) AS ship_request_items`,
    [requestId, JSON.stringify(lines)]
  );
  return res.rows[0]?.ship_request_items as string;
}

async function syncShip(requestId: string, lines: unknown[]) {
  const res = await db.query<{ sync_ship_request_items: string }>(
    `SELECT public.sync_ship_request_items($1::uuid, NULL::uuid, $2::jsonb, 'tes', false) AS sync_ship_request_items`,
    [requestId, JSON.stringify(lines)]
  );
  return res.rows[0]?.sync_ship_request_items as string;
}

async function quickShip(requestId: string, lines: unknown[]) {
  const res = await db.query<{ quick_ship_request: string }>(
    `SELECT public.quick_ship_request($1::uuid, $2::jsonb, 'tes', NULL::uuid[]) AS quick_ship_request`,
    [requestId, JSON.stringify(lines)]
  );
  return res.rows[0]?.quick_ship_request as string;
}

async function shippedOf(itemId: string): Promise<number> {
  const r = await db.query<{ qty_shipped: string }>(
    `SELECT qty_shipped FROM public.request_items WHERE id = $1`,
    [itemId]
  );
  return Number(r.rows[0]?.qty_shipped ?? 0);
}

describe("migrasi 20261210000012 — pesan error RPC kirim menyebut nama barang (PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE ROLE anon;
      CREATE ROLE service_role;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
        SELECT '00000000-0000-0000-0000-000000000001'::uuid $$;
      CREATE OR REPLACE FUNCTION public.has_permission(p_code text)
        RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE OR REPLACE FUNCTION public.is_super_admin()
        RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE OR REPLACE FUNCTION public.is_service_role()
        RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
      CREATE OR REPLACE FUNCTION public._apply_posted_effects(p_txn uuid, p_allow boolean)
        RETURNS void LANGUAGE plpgsql AS $$ BEGIN RETURN; END $$;

      CREATE TABLE public.inventory_items(id uuid PRIMARY KEY, name text);
      CREATE TABLE public.locations(id uuid PRIMARY KEY, code text, is_active boolean);
      CREATE TABLE public.requests(
        id uuid PRIMARY KEY, request_number text, ticket_no text,
        request_date date, branch_name text, branch_code text, status text,
        requested_by uuid, reviewed_by uuid, reviewed_at timestamptz,
        rejection_reason text, notes text,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.request_items(
        id uuid PRIMARY KEY, request_id uuid, item_id uuid,
        qty_requested numeric, qty_approved numeric, qty_shipped numeric,
        barcode text, serial_number text, item_type text, status_aset text,
        resi text, item_status text, notes text, processed_by uuid,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_transactions(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), doc_number text,
        type text, status text, transaction_date date,
        source_location_id uuid, dest_location_id uuid, reference text,
        notes text, created_by uuid, posted_at timestamptz,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_transaction_items(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), transaction_id uuid,
        item_id uuid, qty numeric, notes text, resi text, gerai text,
        status_aset text
      );

      INSERT INTO public.inventory_items VALUES
        ('${ITEM_A}', 'MONITOR'),
        ('${ITEM_B}', 'Printer Barcode');
      INSERT INTO public.locations VALUES
        ('${LOC_BARU}', 'STOK-BARU', true),
        ('${LOC_RETUR}', 'STOK-RETUR', true),
        ('${LOC_UNREADY}', 'STOK-UNREADY', true);
      INSERT INTO public.requests
        (id, request_number, ticket_no, request_date, branch_name, status)
        VALUES ('${REQ}', 'REQ-2026-000001', 'TKT-001', CURRENT_DATE, 'Gerai Jatimulya', 'disetujui');
      INSERT INTO public.request_items
        (id, request_id, item_id, qty_requested, qty_approved, qty_shipped, item_status, status_aset)
        VALUES
        ('${RI_A}', '${REQ}', '${ITEM_A}', 5, 5, 0, 'disetujui', 'ASSET BARU'),
        ('${RI_B}', '${REQ}', '${ITEM_B}', 3, NULL, 0, 'menunggu', 'ASSET BARU'),
        ('${RI_C}', '${REQ}', '${ITEM_A}', 2, 2, 2, 'terkirim', 'ASSET BARU');
    `);

    // Jalankan file migrasi ASLI (bukan salinan).
    await db.exec(migration);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("ship: qty melebihi sisa menyebut nama barang", async () => {
    await expect(
      ship(REQ, [{ request_item_id: RI_A, qty: 6, resi: "R1" }])
    ).rejects.toThrow(/Qty kirim 6 untuk "MONITOR" melebihi sisa 5/);
    expect(await shippedOf(RI_A)).toBe(0);
  });

  it("ship: item belum di-approve menyebut nama barang, bukan UUID", async () => {
    await expect(
      ship(REQ, [{ request_item_id: RI_B, qty: 1, resi: "R1" }])
    ).rejects.toThrow(/Item "Printer Barcode" belum di-approve/);
    await expect(
      ship(REQ, [{ request_item_id: RI_B, qty: 1, resi: "R1" }])
    ).rejects.not.toThrow(RI_B);
  });

  it("sync_ship: qty melebihi sisa menyebut nama barang", async () => {
    await expect(
      syncShip(REQ, [{ request_item_id: RI_A, qty: 9, resi: "R1" }])
    ).rejects.toThrow(/Qty kirim 9 untuk "MONITOR" melebihi sisa 5/);
  });

  it("quick_ship: item sudah terkirim menyebut nama barang", async () => {
    await expect(
      quickShip(REQ, [{ request_item_id: RI_C, qty: 1, resi: "R1", barcode: "BC-1" }])
    ).rejects.toThrow(/Item "MONITOR" sudah terkirim/);
  });

  it("ship sukses tetap jalan dan mengembalikan id transaksi", async () => {
    const txn = await ship(REQ, [{ request_item_id: RI_A, qty: 2, resi: "R1" }]);
    expect(typeof txn).toBe("string");
    expect(txn).toMatch(/^[0-9a-f-]{36}$/);
    expect(await shippedOf(RI_A)).toBe(2);
  });
});
