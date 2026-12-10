// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPivotSeries, eachDay } from "./pivotStock";

/**
 * Tes RPC agregat export S-15 (migrasi 20261210000010).
 *
 * Menjalankan file migrasi ASLI ke PGlite dengan data seed yang angkanya
 * dihitung tangan, lalu membandingkan hasil tiap RPC dengan ekspektasi —
 * termasuk agregasi mutasi per tanggal, fallback tanggal transaksi ke
 * created_at, pengecualian lokasi gudang lain / lokasi nonaktif, dan
 * barang yang hilang dari master (dilewati di info, seperti client lama).
 * Hasil RPC pivot juga diumpankan ke buildPivotSeries yang sama dipakai
 * halaman, supaya isi file Excel terbukti identik dengan jalur lama.
 */

const W1 = "00000000-0000-0000-0000-0000000000c1";
const W2 = "00000000-0000-0000-0000-0000000000c2";
const L_BARU = "00000000-0000-0000-0000-0000000000b1";
const L_RETUR = "00000000-0000-0000-0000-0000000000b2";
const L_UNREADY = "00000000-0000-0000-0000-0000000000b3";
const L_GDG2 = "00000000-0000-0000-0000-0000000000b4";
const L_INACTIVE = "00000000-0000-0000-0000-0000000000b5";
const I1 = "00000000-0000-0000-0000-0000000000d1";
const I2 = "00000000-0000-0000-0000-0000000000d2";
const I_MISSING = "00000000-0000-0000-0000-0000000000d9";
const U_PCS = "00000000-0000-0000-0000-0000000000e2";
const T1 = "00000000-0000-0000-0000-0000000000a1";
const T2 = "00000000-0000-0000-0000-0000000000a2";
const T3 = "00000000-0000-0000-0000-0000000000a3";
const R1 = "00000000-0000-0000-0000-0000000000f1";
const R2 = "00000000-0000-0000-0000-0000000000f2";

let db: PGlite;

interface PivotPayload {
  balances: { item_id: string; location_id: string; qty: unknown; opening: unknown }[];
  moves: { item_id: string; location_id: string; txn_date: string; qty_change: unknown }[];
  info: {
    item_id: string;
    location_id: string;
    sku: string;
    name: string;
    unit: string;
    buffer: unknown;
    loc_code: string;
    loc_name: string;
  }[];
}

interface RekapPayload {
  rows: {
    request_id: string;
    qty_requested: unknown;
    qty_approved: unknown;
    qty_shipped: unknown;
    barcode: string | null;
    serial_number: string | null;
    item_type: string | null;
    status_aset: string | null;
    resi: string | null;
    item_status: string;
    notes: string | null;
    sku: string | null;
    name: string | null;
  }[];
}

async function callPivot(
  warehouseId: string,
  start: string,
  end: string
): Promise<PivotPayload> {
  const res = await db.query(
    "SELECT public.get_pivot_stock_export($1::uuid, $2::date, $3::date) AS v",
    [warehouseId, start, end]
  );
  return (res.rows[0] as { v: PivotPayload }).v;
}

async function callRekap(requestIds: string[]): Promise<RekapPayload> {
  const res = await db.query(
    "SELECT public.get_request_items_export($1::uuid[]) AS v",
    [requestIds]
  );
  return (res.rows[0] as { v: RekapPayload }).v;
}

describe("migrasi 20261210000010 — RPC agregat export S-15 (PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE TABLE public.warehouses(id uuid PRIMARY KEY, code text, name text, is_active boolean);
      CREATE TABLE public.locations(id uuid PRIMARY KEY, code text, name text, warehouse_id uuid, is_active boolean);
      CREATE TABLE public.units(id uuid PRIMARY KEY, code text, name text);
      CREATE TABLE public.inventory_items(
        id uuid PRIMARY KEY, sku text, name text, min_stock numeric,
        unit_id uuid, is_active boolean
      );
      CREATE TABLE public.inventory_balances(
        item_id uuid, location_id uuid, qty numeric, opening_qty numeric
      );
      CREATE TABLE public.inventory_transactions(
        id uuid PRIMARY KEY, doc_number text, type text, status text,
        transaction_date date, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_ledger(
        id uuid PRIMARY KEY, transaction_id uuid, item_id uuid, location_id uuid,
        qty_change numeric, qty_after numeric, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.requests(
        id uuid PRIMARY KEY, request_number text, ticket_no text, request_date date,
        branch_name text, status text
      );
      CREATE TABLE public.request_items(
        id uuid PRIMARY KEY, request_id uuid, item_id uuid, qty_requested numeric,
        qty_approved numeric, qty_shipped numeric, barcode text, serial_number text,
        item_type text, status_aset text, resi text, item_status text, notes text,
        created_at timestamptz DEFAULT now()
      );

      INSERT INTO public.warehouses VALUES
        ('${W1}', 'GDG-UTAMA', 'Gudang Utama', true),
        ('${W2}', 'GDG-2', 'Gudang 2', true);
      INSERT INTO public.locations VALUES
        ('${L_BARU}', 'STOK-BARU', 'Stok Baru', '${W1}', true),
        ('${L_RETUR}', 'STOK-RETUR', 'Stok Retur', '${W1}', true),
        ('${L_UNREADY}', 'STOK-UNREADY', 'Stok Unready', '${W1}', true),
        ('${L_GDG2}', 'GDG2-BARU', 'Gudang 2 Baru', '${W2}', true),
        ('${L_INACTIVE}', 'STOK-BARU', 'Stok Baru (nonaktif)', '${W1}', false);
      INSERT INTO public.units VALUES ('${U_PCS}', 'PCS', 'Pieces');
      INSERT INTO public.inventory_items VALUES
        ('${I1}', 'KBL-001', 'Kabel UTP', 5, '${U_PCS}', true),
        ('${I2}', 'PRN-001', 'Printer Barcode', NULL, NULL, true);
      INSERT INTO public.inventory_balances (item_id, location_id, qty, opening_qty) VALUES
        ('${I1}', '${L_BARU}', 10, 0),
        ('${I1}', '${L_RETUR}', 3, 2),
        ('${I2}', '${L_BARU}', 7, 0),
        ('${I1}', '${L_GDG2}', 99, 99),
        ('${I1}', '${L_INACTIVE}', 7, 7),
        ('${I_MISSING}', '${L_BARU}', 4, 4);
      INSERT INTO public.inventory_transactions VALUES
        ('${T1}', 'IN-001', 'in', 'posted', '2026-12-01', '2026-12-01T10:00:00+07:00'),
        ('${T2}', 'OUT-001', 'out', 'posted', '2026-12-03', '2026-12-03T10:00:00+07:00'),
        ('${T3}', 'IN-002', 'in', 'posted', NULL, '2026-12-02T10:00:00+07:00');
      INSERT INTO public.inventory_ledger VALUES
        ('00000000-0000-0000-0000-0000000000c6', '${T1}', '${I1}', '${L_BARU}', 5, 5, '2026-12-01T10:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000c7', '${T1}', '${I1}', '${L_BARU}', 3, 8, '2026-12-01T11:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000c8', '${T3}', '${I1}', '${L_BARU}', 4, 12, '2026-12-02T10:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000c9', '${T2}', '${I1}', '${L_BARU}', -2, 10, '2026-12-03T10:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000ca', '${T1}', '${I1}', '${L_RETUR}', 1, 3, '2026-12-01T10:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000cb', '${T1}', '${I2}', '${L_BARU}', 7, 7, '2026-12-01T10:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000cc', '${T1}', '${I_MISSING}', '${L_BARU}', 4, 4, '2026-12-01T10:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000cd', '${T1}', '${I1}', '${L_GDG2}', 99, 99, '2026-12-01T10:00:00+07:00'),
        ('00000000-0000-0000-0000-0000000000ce', '${T1}', '${I1}', '${L_INACTIVE}', 7, 7, '2026-12-01T10:00:00+07:00');
      INSERT INTO public.requests VALUES
        ('${R1}', 'REQ-2026-000001', 'TKT-001', '2026-12-01', 'Gerai Jatimulya', 'diajukan'),
        ('${R2}', 'REQ-2026-000002', 'TKT-002', '2026-12-02', 'Gerai Depok', 'disetujui');
      INSERT INTO public.request_items VALUES
        ('00000000-0000-0000-0000-0000000000e3', '${R1}', '${I1}', 10, NULL, 0, NULL, NULL, NULL, 'ASSET BARU', NULL, 'menunggu_stok', NULL, '2026-12-01T08:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e4', '${R1}', '${I2}', 5, 5, 2, 'BC-001', 'SN-001', 'TYPE-A', 'ASSET RETUR', 'RESI123', 'pending_sebagian', 'fragile', '2026-12-01T09:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e5', '${R2}', '${I1}', 2, 2, 2, NULL, NULL, NULL, 'ASSET BARU', NULL, 'terkirim', NULL, '2026-12-02T08:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e6', '${R1}', '${I_MISSING}', 1, NULL, 0, NULL, NULL, NULL, 'ASSET BARU', NULL, 'menunggu_stok', NULL, '2026-12-01T10:00:00+00:00');
    `);

    // Jalankan file migrasi ASLI (bukan salinan) supaya tes menguji SQL yang
    // akan diterapkan ke produksi.
    const migration = readFileSync(
      new URL(
        "../../supabase/migrations/20261210000010_export_aggregates.sql",
        import.meta.url
      ),
      "utf8"
    );
    await db.exec(migration);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("pivot: saldo + mutasi teragregasi per tanggal, lokasi lain/nonaktif dikecualikan", async () => {
    const p = await callPivot(W1, "2026-12-01", "2026-12-03");
    // Saldo: hanya lokasi aktif gudang W1 (BARU, RETUR) — GDG2 + nonaktif tidak ikut.
    expect(p.balances).toHaveLength(4);
    const bal = (item: string, loc: string) =>
      p.balances.find((b) => b.item_id === item && b.location_id === loc);
    expect(Number(bal(I1, L_BARU)?.qty)).toBe(10);
    expect(Number(bal(I1, L_BARU)?.opening)).toBe(0);
    expect(Number(bal(I1, L_RETUR)?.qty)).toBe(3);
    expect(Number(bal(I2, L_BARU)?.qty)).toBe(7);
    expect(bal(I1, L_GDG2)).toBeUndefined();
    expect(bal(I1, L_INACTIVE)).toBeUndefined();
    // Mutasi: 2 baris ledger I1/BARU di 2026-12-01 (+5, +3) dijumlah jadi 8.
    expect(p.moves).toHaveLength(6);
    const mv = (item: string, loc: string, d: string) =>
      p.moves.find(
        (m) => m.item_id === item && m.location_id === loc && m.txn_date === d
      );
    expect(Number(mv(I1, L_BARU, "2026-12-01")?.qty_change)).toBe(8);
    // T3 tanpa transaction_date -> fallback ke created_at (2026-12-02).
    expect(Number(mv(I1, L_BARU, "2026-12-02")?.qty_change)).toBe(4);
    expect(Number(mv(I1, L_BARU, "2026-12-03")?.qty_change)).toBe(-2);
    expect(Number(mv(I1, L_RETUR, "2026-12-01")?.qty_change)).toBe(1);
    expect(Number(mv(I2, L_BARU, "2026-12-01")?.qty_change)).toBe(7);
    expect(mv(I1, L_GDG2, "2026-12-01")).toBeUndefined();
    expect(mv(I1, L_INACTIVE, "2026-12-01")).toBeUndefined();
    // Info: barang yang hilang dari master tidak punya info (client lama melewatinya).
    expect(p.info).toHaveLength(3);
    const inf = (item: string, loc: string) =>
      p.info.find((f) => f.item_id === item && f.location_id === loc);
    expect(inf(I1, L_BARU)).toMatchObject({
      sku: "KBL-001",
      name: "Kabel UTP",
      unit: "PCS",
      loc_code: "STOK-BARU",
      loc_name: "Stok Baru",
    });
    expect(Number(inf(I1, L_BARU)?.buffer)).toBe(5);
    expect(inf(I2, L_BARU)).toMatchObject({ sku: "PRN-001", unit: "-", });
    expect(Number(inf(I2, L_BARU)?.buffer)).toBe(0);
    expect(inf(I_MISSING, L_BARU)).toBeUndefined();
  });

  it("pivot: deret harian dari payload RPC sama dengan hitungan tangan", async () => {
    const p = await callPivot(W1, "2026-12-01", "2026-12-03");
    const dates = eachDay("2026-12-01", "2026-12-03");
    const info = new Map(
      p.info.map((f) => [
        `${f.item_id}|${f.location_id}`,
        {
          sku: f.sku,
          name: f.name,
          unit: f.unit,
          buffer: Number(f.buffer),
          locCode: f.loc_code,
          locName: f.loc_name,
        },
      ])
    );
    const rows = buildPivotSeries(
      p.balances.map((b) => ({
        item_id: b.item_id,
        location_id: b.location_id,
        qty: Number(b.qty),
        opening: Number(b.opening),
      })),
      p.moves.map((m) => ({
        item_id: m.item_id,
        location_id: m.location_id,
        qty_change: Number(m.qty_change),
        txnDate: m.txn_date,
      })),
      dates,
      info
    );
    // Barang hilang dari master terbuang (saldo+mutasi ada, info tidak ada).
    expect(rows).toHaveLength(3);
    const row = (sku: string, locCode: string) =>
      rows.find((r) => r.sku === sku && r.locCode === locCode);
    // I1 BARU: saldo 10; mutasi setelah 12-01 = +4-2, setelah 12-02 = -2.
    expect(row("KBL-001", "STOK-BARU")).toMatchObject({
      item: "Kabel UTP",
      unit: "PCS",
      buffer: 5,
      daily: [8, 12, 10],
      reconciled: true,
    });
    expect(row("KBL-001", "STOK-RETUR")).toMatchObject({
      daily: [3, 3, 3],
      reconciled: true,
    });
    expect(row("PRN-001", "STOK-BARU")).toMatchObject({
      unit: "-",
      buffer: 0,
      daily: [7, 7, 7],
      reconciled: true,
    });
  });

  it("pivot: guard menolak tanggal terbalik & rentang > 92 hari; gudang tak dikenal kosong", async () => {
    await expect(callPivot(W1, "2026-12-03", "2026-12-01")).rejects.toThrow();
    await expect(callPivot(W1, "2026-01-01", "2026-12-31")).rejects.toThrow();
    const p = await callPivot(
      "00000000-0000-0000-0000-0000000000ff",
      "2026-12-01",
      "2026-12-03"
    );
    expect(p.balances).toEqual([]);
    expect(p.moves).toEqual([]);
    expect(p.info).toEqual([]);
  });

  it("rekap: baris item per request, urut created_at, join SKU/nama", async () => {
    const p = await callRekap([R1]);
    expect(p.rows).toHaveLength(3);
    expect(p.rows.map((r) => Number(r.qty_requested))).toEqual([10, 5, 1]);
    expect(Number(p.rows[1].qty_approved)).toBe(5);
    expect(Number(p.rows[1].qty_shipped)).toBe(2);
    expect(p.rows[1]).toMatchObject({
      request_id: R1,
      barcode: "BC-001",
      serial_number: "SN-001",
      item_type: "TYPE-A",
      status_aset: "ASSET RETUR",
      resi: "RESI123",
      item_status: "pending_sebagian",
      notes: "fragile",
      sku: "PRN-001",
      name: "Printer Barcode",
    });
    // Barang hilang dari master: sku/nama null (client menampilkan "—").
    expect(p.rows[2]).toMatchObject({ sku: null, name: null });
    const both = await callRekap([R1, R2]);
    expect(both.rows).toHaveLength(4);
    expect(both.rows.map((r) => r.request_id)).toEqual([R1, R1, R1, R2]);
  });

  it("rekap: daftar kosong -> baris kosong; > 5.000 id ditolak", async () => {
    expect((await callRekap([])).rows).toEqual([]);
    const many = Array.from(
      { length: 5001 },
      (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`
    );
    await expect(callRekap(many)).rejects.toThrow();
  });
});
