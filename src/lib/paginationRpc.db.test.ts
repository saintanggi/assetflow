// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Tes RPC agregat + paginasi server-side K-4 (migrasi 20261210000003).
 *
 * Menjalankan file migrasi ASLI ke PGlite dengan data seed yang angkanya
 * dihitung tangan, lalu membandingkan hasil tiap RPC dengan ekspektasi —
 * termasuk batas-batas yang dulu dihitung client (stok siap pakai -BARU,
 * opening fallback, sisa pending, summary barcode).
 *
 * Tanggal seed dihitung dari "hari ini WIB" supaya jendela 14 hari / bulan
 * berjalan selalu benar kapan pun tes dijalankan.
 */

const wibToday = (): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

const addDays = (iso: string, n: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const TODAY = wibToday();
const MONTH_START = `${TODAY.slice(0, 8)}01`;

const L_BARU = "00000000-0000-0000-0000-0000000000b1";
const L_RETUR = "00000000-0000-0000-0000-0000000000b2";
const L_UNREADY = "00000000-0000-0000-0000-0000000000b3";
const L_GDG2 = "00000000-0000-0000-0000-0000000000b4";
const W1 = "00000000-0000-0000-0000-0000000000c1";
const W2 = "00000000-0000-0000-0000-0000000000c2";
const I1 = "00000000-0000-0000-0000-0000000000d1";
const I2 = "00000000-0000-0000-0000-0000000000d2";
const I3 = "00000000-0000-0000-0000-0000000000d3";
const I4 = "00000000-0000-0000-0000-0000000000d4";
const I5 = "00000000-0000-0000-0000-0000000000d5";
const I6 = "00000000-0000-0000-0000-0000000000d6";

let db: PGlite;

async function call<T>(fn: string, args: unknown[] = []): Promise<T> {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
  const res = await db.query(`SELECT public.${fn}(${placeholders}) AS v`, args);
  return (res.rows[0] as { v: T }).v;
}

describe("migrasi 20261210000003 — RPC agregat & paginasi K-4 (PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE TABLE public.warehouses(id uuid PRIMARY KEY, code text, name text);
      CREATE TABLE public.locations(id uuid PRIMARY KEY, code text, name text, warehouse_id uuid);
      CREATE TABLE public.asset_categories(id uuid PRIMARY KEY, code text, name text);
      CREATE TABLE public.units(id uuid PRIMARY KEY, code text, name text);
      CREATE TABLE public.inventory_items(
        id uuid PRIMARY KEY, sku text, name text, category_id uuid, brand text,
        model text, unit_id uuid, barcode text, min_stock numeric, location_id uuid,
        supplier_id uuid, purchase_price numeric, is_active boolean, photo_url text,
        safety_stock numeric, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_balances(
        item_id uuid, location_id uuid, qty numeric, opening_qty numeric,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.assets(
        id uuid PRIMARY KEY, asset_code text, public_code text, name text,
        category_id uuid, brand text, model text, serial_number text,
        purchase_date date, purchase_price numeric, location_id uuid,
        department_id uuid, custodian text, condition text, status text,
        photo_url text, is_published boolean, published_at timestamptz,
        published_by uuid, archived boolean, created_by uuid,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_transactions(
        id uuid PRIMARY KEY, doc_number text, type text, status text,
        transaction_date date, source_location_id uuid, dest_location_id uuid,
        reference text, notes text, idempotency_key text, created_by uuid,
        posted_at timestamptz, reversed_at timestamptz, reversal_of uuid,
        reversal_reason text, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now(), surat_jalan_url text
      );
      CREATE TABLE public.inventory_transaction_items(
        id uuid PRIMARY KEY, transaction_id uuid, item_id uuid, qty numeric,
        unit_price numeric, notes text, resi text, gerai text, status_aset text,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_ledger(
        id uuid PRIMARY KEY, transaction_id uuid, item_id uuid, location_id uuid,
        qty_change numeric, qty_after numeric, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.requests(
        id uuid PRIMARY KEY, request_number text, ticket_no text, request_date date,
        branch_name text, branch_code text, status text, requested_by uuid,
        reviewed_by uuid, reviewed_at timestamptz, rejection_reason text,
        notes text, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.request_items(
        id uuid PRIMARY KEY, request_id uuid, item_id uuid, qty_requested numeric,
        qty_approved numeric, qty_shipped numeric, barcode text, serial_number text,
        item_type text, status_aset text, resi text, item_status text, notes text,
        processed_by uuid, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_unit_barcodes(
        id uuid PRIMARY KEY, barcode text, item_id uuid, kondisi text, status text,
        masuk_transaction_id uuid, keluar_transaction_id uuid, gerai_terakhir text,
        referensi text, created_at timestamptz DEFAULT now()
      );

      INSERT INTO public.warehouses VALUES
        ('${W1}', 'GDG-UTAMA', 'Gudang Utama'),
        ('${W2}', 'GDG-2', 'Gudang 2');
      INSERT INTO public.locations VALUES
        ('${L_BARU}', 'STOK-BARU', 'Stok Baru', '${W1}'),
        ('${L_RETUR}', 'STOK-RETUR', 'Stok Retur', '${W1}'),
        ('${L_UNREADY}', 'STOK-UNREADY', 'Stok Unready', '${W1}'),
        ('${L_GDG2}', 'GDG2-BARU', 'Gudang 2 Baru', '${W2}');
      INSERT INTO public.asset_categories VALUES
        ('00000000-0000-0000-0000-0000000000e1', 'ELK', 'Elektronik');
      INSERT INTO public.units VALUES
        ('00000000-0000-0000-0000-0000000000e2', 'PCS', 'Pieces');
      INSERT INTO public.inventory_items VALUES
        ('${I1}', 'KBL-001', 'Kabel UTP', '00000000-0000-0000-0000-0000000000e1', 'Belden', NULL, '00000000-0000-0000-0000-0000000000e2', NULL, 10, NULL, NULL, 10000, true, NULL, 5, now(), now()),
        ('${I2}', 'PRN-001', 'Printer Barcode', '00000000-0000-0000-0000-0000000000e1', 'Zebra', NULL, '00000000-0000-0000-0000-0000000000e2', NULL, 5, NULL, NULL, 500000, true, 'http://x/p.jpg', 3, now(), now()),
        ('${I3}', 'KPS-001', 'Kipas Angin', '00000000-0000-0000-0000-0000000000e1', 'Regency', NULL, '00000000-0000-0000-0000-0000000000e2', NULL, 2, NULL, NULL, 150000, true, NULL, 1, now(), now()),
        ('${I4}', 'MOU-001', 'Mouse Wireless', '00000000-0000-0000-0000-0000000000e1', 'Logitech', NULL, '00000000-0000-0000-0000-0000000000e2', NULL, NULL, NULL, NULL, 50000, true, NULL, 0, now(), now()),
        ('${I5}', 'OLD-001', 'Barang Lama', '00000000-0000-0000-0000-0000000000e1', NULL, NULL, '00000000-0000-0000-0000-0000000000e2', NULL, 1, NULL, NULL, 1000, false, NULL, 0, now(), now()),
        ('${I6}', 'AC_Indoor_1.5_PK', 'AC Indoor 1.5 PK', '00000000-0000-0000-0000-0000000000e1', 'Daikin', NULL, '00000000-0000-0000-0000-0000000000e2', NULL, 0, NULL, NULL, 2000000, true, NULL, 0, now(), now());
      INSERT INTO public.inventory_balances (item_id, location_id, qty, opening_qty) VALUES
        ('${I1}', '${L_BARU}', 8, 10),
        ('${I1}', '${L_RETUR}', 2, 2),
        ('${I2}', '${L_BARU}', 3, 5),
        ('${I2}', '${L_RETUR}', 0, 0),
        ('${I3}', '${L_BARU}', 1, 1),
        ('${I3}', '${L_GDG2}', 1, 1),
        ('${I4}', '${L_RETUR}', 4, 4),
        ('${I5}', '${L_BARU}', 100, 100);
      INSERT INTO public.assets VALUES
        ('00000000-0000-0000-0000-0000000000f1', 'AST-001', 'PUB-001', 'AC Split', '00000000-0000-0000-0000-0000000000e1', 'Daikin', NULL, NULL, NULL, 1000000, '${L_BARU}', NULL, NULL, 'baik', 'tersedia', NULL, false, NULL, NULL, false, NULL, now(), now()),
        ('00000000-0000-0000-0000-0000000000f2', 'AST-002', 'PUB-002', 'Meja Kerja', '00000000-0000-0000-0000-0000000000e1', NULL, NULL, NULL, NULL, 2000000, '${L_BARU}', NULL, NULL, 'baik', 'digunakan', NULL, false, NULL, NULL, false, NULL, now(), now()),
        ('00000000-0000-0000-0000-0000000000f3', 'AST-003', 'PUB-003', 'Kursi', '00000000-0000-0000-0000-0000000000e1', NULL, NULL, NULL, NULL, 500000, '${L_BARU}', NULL, NULL, 'baik', 'tersedia', NULL, false, NULL, NULL, false, NULL, now(), now()),
        ('00000000-0000-0000-0000-0000000000f4', 'AST-004', 'PUB-004', 'Printer Rusak', '00000000-0000-0000-0000-0000000000e1', NULL, NULL, NULL, NULL, 300000, '${L_BARU}', NULL, NULL, 'rusak_berat', 'rusak', NULL, false, NULL, NULL, false, NULL, now(), now()),
        ('00000000-0000-0000-0000-0000000000f5', 'AST-005', 'PUB-005', 'Arsip Lama', '00000000-0000-0000-0000-0000000000e1', NULL, NULL, NULL, NULL, 99999999, '${L_BARU}', NULL, NULL, 'baik', 'dipensiunkan', NULL, false, NULL, NULL, true, NULL, now(), now());
      INSERT INTO public.inventory_transactions VALUES
        ('00000000-0000-0000-0000-0000000000a1', 'IN-001', 'in', 'posted', '${TODAY}', '${L_BARU}', '${L_GDG2}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '${TODAY}T10:00:00+00:00', now(), NULL),
        ('00000000-0000-0000-0000-0000000000a2', 'OUT-001', 'out', 'reversed', '${TODAY}', '${L_BARU}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '${TODAY}T11:00:00+00:00', now(), NULL),
        ('00000000-0000-0000-0000-0000000000a3', 'IN-002', 'in', 'posted', '${TODAY}', '${L_BARU}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '${TODAY}T12:00:00+00:00', now(), NULL),
        ('00000000-0000-0000-0000-0000000000a4', 'OUT-002', 'out', 'posted', '${addDays(TODAY, -13)}', '${L_BARU}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '${addDays(TODAY, -13)}T09:00:00+00:00', now(), NULL),
        ('00000000-0000-0000-0000-0000000000a5', 'TRF-001', 'transfer', 'posted', '${addDays(TODAY, -14)}', '${L_BARU}', '${L_RETUR}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '${addDays(TODAY, -14)}T08:00:00+00:00', now(), NULL),
        ('00000000-0000-0000-0000-0000000000a6', 'IN-003', 'in', 'posted', '${TODAY}', '${L_BARU}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '${TODAY}T13:00:00+00:00', now(), NULL);
      INSERT INTO public.inventory_transaction_items VALUES
        ('00000000-0000-0000-0000-0000000000b6', '00000000-0000-0000-0000-0000000000a1', '${I1}', 10, NULL, NULL, 'R-1', 'GJ', 'ASSET BARU', '${TODAY}T10:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000b7', '00000000-0000-0000-0000-0000000000a1', '${I2}', 1, NULL, NULL, NULL, NULL, 'ASSET BARU', '${TODAY}T10:05:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000b8', '00000000-0000-0000-0000-0000000000a2', '${I1}', 3, NULL, NULL, 'R-2', 'GD', 'ASSET BARU', '${TODAY}T11:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000b9', '00000000-0000-0000-0000-0000000000a3', '${I2}', 5, NULL, NULL, NULL, NULL, 'ASSET BARU', '${TODAY}T12:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000ba', '00000000-0000-0000-0000-0000000000a4', '${I2}', 2, NULL, NULL, NULL, NULL, 'ASSET BARU', '${addDays(TODAY, -13)}T09:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000bb', '00000000-0000-0000-0000-0000000000a6', '${I3}', 7, NULL, NULL, 'R-6', NULL, 'ASSET BARU', '${TODAY}T13:00:00+00:00', now());
      INSERT INTO public.inventory_ledger VALUES
        ('00000000-0000-0000-0000-0000000000c6', '00000000-0000-0000-0000-0000000000a1', '${I1}', '${L_BARU}', 10, 10, '${TODAY}T10:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000c7', '00000000-0000-0000-0000-0000000000a2', '${I1}', '${L_BARU}', -3, 7, '${TODAY}T11:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000c8', '00000000-0000-0000-0000-0000000000a3', '${I2}', '${L_BARU}', 5, 5, '${TODAY}T12:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000c9', '00000000-0000-0000-0000-0000000000a4', '${I2}', '${L_BARU}', -2, 3, '${addDays(TODAY, -13)}T09:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000ca', '00000000-0000-0000-0000-0000000000a6', '${I3}', '${L_BARU}', 7, 7, '${TODAY}T13:00:00+00:00');
      INSERT INTO public.requests VALUES
        ('00000000-0000-0000-0000-0000000000d7', 'REQ-2026-000001', 'TKT-001', '${TODAY}', 'Gerai Jatimulya', 'GJ-01', 'diajukan', NULL, NULL, NULL, NULL, NULL, '${TODAY}T08:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000d8', 'REQ-2026-000002', 'TKT-002', '${addDays(TODAY, -2)}', 'Gerai Depok', 'GD-01', 'disetujui', NULL, NULL, NULL, NULL, NULL, '${addDays(TODAY, -2)}T08:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000d9', 'REQ-2026-000003', 'TKT-003', '${TODAY}', 'HO Pusat', NULL, 'selesai', NULL, NULL, NULL, NULL, NULL, '${TODAY}T09:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000da', 'REQ-2026-000004', 'TKT-004', '${addDays(TODAY, -1)}', 'Gerai Bekasi', 'GB-01', 'ditolak', NULL, NULL, NULL, NULL, NULL, '${addDays(TODAY, -1)}T08:00:00+00:00', now()),
        ('00000000-0000-0000-0000-0000000000db', 'REQ-2026-000005', 'TKT-005', '${TODAY}', 'Gerai Jatimulya', 'GJ-02', 'diproses', NULL, NULL, NULL, NULL, NULL, '${TODAY}T09:30:00+00:00', now());
      INSERT INTO public.request_items VALUES
        ('00000000-0000-0000-0000-0000000000e3', '00000000-0000-0000-0000-0000000000d7', '${I1}', 10, NULL, 0, NULL, NULL, NULL, 'ASSET BARU', NULL, 'menunggu_stok', NULL, NULL, '${TODAY}T08:00:00+00:00', '${TODAY}T08:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e4', '00000000-0000-0000-0000-0000000000d8', '${I2}', 5, 5, 2, NULL, NULL, NULL, 'ASSET BARU', NULL, 'pending_sebagian', NULL, NULL, '${TODAY}T08:00:00+00:00', '${TODAY}T08:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e5', '00000000-0000-0000-0000-0000000000d8', '${I3}', 4, 4, 4, NULL, NULL, NULL, 'ASSET BARU', NULL, 'pending_sebagian', NULL, NULL, '${TODAY}T08:00:00+00:00', '${TODAY}T08:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e6', '00000000-0000-0000-0000-0000000000d9', '${I1}', 2, 2, 2, NULL, NULL, NULL, 'ASSET BARU', NULL, 'terkirim', NULL, NULL, '${TODAY}T08:00:00+00:00', '${TODAY}T08:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e7', '00000000-0000-0000-0000-0000000000db', '${I4}', 3, NULL, 0, NULL, NULL, NULL, 'ASSET BARU', NULL, 'pending_sebagian', NULL, NULL, '${TODAY}T08:00:00+00:00', '${TODAY}T08:00:00+00:00'),
        ('00000000-0000-0000-0000-0000000000e8', '00000000-0000-0000-0000-0000000000d7', '${I2}', 1, 1, 0, 'BC-001', 'SN-001', NULL, 'ASSET BARU', 'RESI123', 'menunggu_stok', 'fragile', NULL, '${TODAY}T08:00:00+00:00', '${TODAY}T08:00:00+00:00');
      INSERT INTO public.inventory_unit_barcodes VALUES
        ('00000000-0000-0000-0000-0000000000f6', 'A100', '${I1}', 'BARU', 'di_gudang', NULL, NULL, NULL, 'PO-1', now()),
        ('00000000-0000-0000-0000-0000000000f7', 'A101', '${I1}', 'BARU', 'di_gudang', NULL, NULL, NULL, 'PO-1', now()),
        ('00000000-0000-0000-0000-0000000000f8', 'A102', '${I1}', 'BARU', 'terkirim', NULL, NULL, 'Gerai Depok', 'PO-2', now()),
        ('00000000-0000-0000-0000-0000000000f9', 'A200', '${I1}', 'RETUR', 'di_gudang', NULL, NULL, NULL, NULL, now()),
        ('00000000-0000-0000-0000-0000000000fa', 'B100', '${I2}', 'BARU', 'terkirim', NULL, NULL, NULL, 'PO-3', now()),
        ('00000000-0000-0000-0000-0000000000fb', 'C100', '${I3}', 'BARU', 'di_gudang', NULL, NULL, NULL, NULL, now()),
        ('00000000-0000-0000-0000-0000000000fc', 'B200', '${I2}', 'RETUR', 'di_gudang', NULL, NULL, NULL, NULL, now()),
        ('00000000-0000-0000-0000-0000000000fd', 'D100', '${I4}', 'UNREADY', 'di_gudang', NULL, NULL, NULL, NULL, now());
    `);

    // Jalankan file migrasi ASLI (bukan salinan) supaya tes menguji SQL yang
    // akan diterapkan ke produksi.
    const migration = readFileSync(
      new URL("../../supabase/migrations/20261210000003_pagination_aggregates.sql", import.meta.url),
      "utf8"
    );
    await db.exec(migration);
    // R-5: status stok dari Baru + Retur saja (migrasi 20261210000014).
    const migrationR5 = readFileSync(
      new URL("../../supabase/migrations/20261210000014_inventory_status_shippable.sql", import.meta.url),
      "utf8"
    );
    await db.exec(migrationR5);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it("dashboard: total, nilai, stok menipis, status, lokasi, hari ini, 14 hari", async () => {
    const s = await call<{
      total_stock: string; total_sku: string; total_value: string;
      low_stock_count: string; review_count: string; active_count: string;
      pending_count: string; inbound_today: string; outbound_today: string;
      tx14: { date: string; count: number }[];
      by_status: { status: string; count: number }[];
      recent: { doc_number: string }[];
      loc_stock: { code: string; qty: string }[];
    }>("get_dashboard_stats");
    // total_stock = semua saldo (8+2+3+0+1+1+4+100 = 119, termasuk item nonaktif).
    expect(Number(s.total_stock)).toBe(119);
    expect(Number(s.total_sku)).toBe(5);
    // total_value hanya item aktif: 10*10000 + 3*500000 + 2*150000 + 4*50000 = 2.100.000.
    expect(Number(s.total_value)).toBe(2100000);
    // Stok siap pakai: I1 8 < 10, I2 3 < 5; I3 1+1=2 tidak < 2; I6 min 0.
    expect(Number(s.low_stock_count)).toBe(2);
    expect(Number(s.review_count)).toBe(1);
    expect(Number(s.active_count)).toBe(2);
    // pending_count TANPA filter sisa>0: 5 baris pending (termasuk sisa 0).
    expect(Number(s.pending_count)).toBe(5);
    expect(Number(s.inbound_today)).toBe(3);
    expect(Number(s.outbound_today)).toBe(1);
    expect(s.tx14).toHaveLength(14);
    const byDate = new Map(s.tx14.map((d) => [d.date, d.count]));
    expect(byDate.get(TODAY)).toBe(4);
    expect(byDate.get(addDays(TODAY, -13))).toBe(1);
    expect(byDate.get(addDays(TODAY, -14))).toBeUndefined();
    expect(byDate.get(addDays(TODAY, -1))).toBe(0);
    // by_status: tersedia 2, digunakan 1, rusak 1 — urut kemunculan id.
    expect(s.by_status.map((b) => [b.status, b.count])).toEqual([
      ["tersedia", 2],
      ["digunakan", 1],
      ["rusak", 1],
    ]);
    // recent: 6 transaksi, terbaru dulu (IN-003 13:00).
    expect(s.recent.map((r) => r.doc_number)).toEqual([
      "IN-003", "IN-002", "OUT-001", "IN-001", "OUT-002", "TRF-001",
    ]);
    // loc_stock: STOK-BARU 112, STOK-RETUR 6, GDG2-BARU 1.
    expect(s.loc_stock.map((l) => [l.code, Number(l.qty)])).toEqual([
      ["STOK-BARU", 112],
      ["STOK-RETUR", 6],
      ["GDG2-BARU", 1],
    ]);
  });

  it("gudang digital: kondisi, kritis, pending, mutasi bulan ini", async () => {
    const s = await call<{
      total_baru: string; total_retur: string; total_unready: string;
      total_stock: string; active_items: string; critical_count: string;
      critical_top: { name: string; stock: string; buffer: string }[];
      pending_items: string; pending_tickets: string;
      inbound_month: string; outbound_month: string; tickets_done_month: string;
    }>("get_gudang_digital_stats");
    // Kondisi hanya lokasi STOK-* (GDG2-BARU tidak masuk): 112 / 6 / 0.
    expect(Number(s.total_baru)).toBe(112);
    expect(Number(s.total_retur)).toBe(6);
    expect(Number(s.total_unready)).toBe(0);
    expect(Number(s.total_stock)).toBe(118);
    expect(Number(s.active_items)).toBe(5);
    expect(Number(s.critical_count)).toBe(2);
    // critical_top urut stok siap terkecil: Printer (3), Kabel (8).
    expect(s.critical_top.map((c) => [c.name, Number(c.stock), Number(c.buffer)])).toEqual([
      ["Printer Barcode", 3, 5],
      ["Kabel UTP", 8, 10],
    ]);
    expect(Number(s.pending_items)).toBe(5);
    expect(Number(s.pending_tickets)).toBe(3);
    // Mutasi bulan ini: masuk 10+5+7=22 (semua bertanggal hari ini);
    // keluar 3 (OUT-001 hari ini) + 2 bila OUT-002 (hari ini - 13) masih
    // dalam bulan berjalan.
    const inMonth = (d: string) => d >= MONTH_START && d <= TODAY;
    expect(Number(s.inbound_month)).toBe(22);
    expect(Number(s.outbound_month)).toBe(3 + (inMonth(addDays(TODAY, -13)) ? 2 : 0));
    expect(Number(s.tickets_done_month)).toBe(1);
  });

  it("master: total, stok per kondisi, opening fallback, status, cari, foto, halaman", async () => {
    type Row = {
      name: string; sku: string; total_stock: number; stock_baru: number;
      stock_retur: number; opening_baru: number; opening_retur: number;
      stock_status: string; photo_url: string | null;
    };
    type Res = { rows: Row[]; total_count: number };
    const all = await call<Res>("get_inventory_items_page", ["", false, 1, 50]);
    expect(all.total_count).toBe(6);
    const byName = new Map(all.rows.map((r) => [r.name, r]));
    // I1: total 10, baru 8 (opening 10), retur 2 (opening 2), aman.
    expect(byName.get("Kabel UTP")).toMatchObject({
      total_stock: 10, stock_baru: 8, stock_retur: 2,
      opening_baru: 10, opening_retur: 2, stock_status: "aman",
    });
    // I2: total 3 < min 5 -> menipis.
    expect(byName.get("Printer Barcode")).toMatchObject({
      total_stock: 3, stock_baru: 3, stock_status: "menipis",
    });
    // I3: baru hanya lokasi STOK-BARU (GDG2-BARU tidak dihitung sbg baru);
    // total 2 (semua lokasi), opening_baru 1.
    // R-5: status dari Baru+Retur = 1 < min 2 → menipis (unit GDG2-BARU
    // tidak dihitung sebagai stok siap kirim).
    expect(byName.get("Kipas Angin")).toMatchObject({
      total_stock: 2, stock_baru: 1, stock_retur: 0,
      opening_baru: 1, opening_retur: 0, stock_status: "menipis",
    });
    // I4: tanpa baris BARU -> opening_baru fallback = stock_baru = 0.
    expect(byName.get("Mouse Wireless")).toMatchObject({
      total_stock: 4, stock_baru: 0, stock_retur: 4,
      opening_baru: 0, opening_retur: 4, stock_status: "aman",
    });
    // I6: tanpa saldo -> habis.
    expect(byName.get("AC Indoor 1.5 PK")).toMatchObject({
      total_stock: 0, stock_status: "habis",
    });

    // Pencarian toleran: "ac indoor" cocok dgn SKU AC_Indoor_1.5_PK.
    const ac = await call<Res>("get_inventory_items_page", ["ac indoor", false, 1, 50]);
    expect(ac.total_count).toBe(1);
    expect(ac.rows[0]?.name).toBe("AC Indoor 1.5 PK");
    // Cari status "menipis" -> Printer + Kipas (R-5: Kipas Baru+Retur 1 < min 2).
    const tipis = await call<Res>("get_inventory_items_page", ["menipis", false, 1, 50]);
    expect(tipis.rows.map((r) => r.name)).toEqual(["Kipas Angin", "Printer Barcode"]);
    // Toggle tanpa foto: semua kecuali Printer (satu-satunya berfoto).
    const noPhoto = await call<Res>("get_inventory_items_page", ["", true, 1, 50]);
    expect(noPhoto.total_count).toBe(5);
    expect(noPhoto.rows.some((r) => r.name === "Printer Barcode")).toBe(false);
    // Paginasi: urut nama ASC — halaman 1 (2 baris) & 2.
    const p1 = await call<Res>("get_inventory_items_page", ["", false, 1, 2]);
    expect(p1.rows.map((r) => r.name)).toEqual(["AC Indoor 1.5 PK", "Barang Lama"]);
    const p2 = await call<Res>("get_inventory_items_page", ["", false, 2, 2]);
    expect(p2.rows.map((r) => r.name)).toEqual(["Kabel UTP", "Kipas Angin"]);
    // Halaman di luar jangkauan: baris kosong, total tetap 6.
    const p99 = await call<Res>("get_inventory_items_page", ["", false, 99, 50]);
    expect(p99.rows).toEqual([]);
    expect(p99.total_count).toBe(6);
  });

  it("permintaan: lacak, cari tabel, tanggal, tab + counts, halaman, export", async () => {
    type Row = { request_number: string; ticket_no: string; status: string };
    type Res = {
      rows: Row[]; total_count: number;
      tab_counts: { semua: number; diajukan: number; aktif: number; selesai: number; ditolak: number };
    };
    const all = await call<Res>("get_requests_page", ["", "", null, null, "semua", 1, 50, false]);
    expect(all.total_count).toBe(5);
    expect(all.tab_counts).toEqual({ semua: 5, diajukan: 1, aktif: 2, selesai: 1, ditolak: 1 });
    // Urut request_date ASC, created_at ASC: REQ-...002 (hari ini-2) dulu.
    expect(all.rows.map((r) => r.request_number)).toEqual([
      "REQ-2026-000002", "REQ-2026-000004",
      "REQ-2026-000001", "REQ-2026-000003", "REQ-2026-000005",
    ]);
    // Tab aktif: disetujui + diproses.
    const aktif = await call<Res>("get_requests_page", ["", "", null, null, "aktif", 1, 50, false]);
    expect(aktif.total_count).toBe(2);
    expect(aktif.rows.map((r) => r.request_number).sort()).toEqual([
      "REQ-2026-000002", "REQ-2026-000005",
    ]);
    // Tab counts TIDAK berubah oleh tab (dihitung dari himpunan terfilter).
    expect(aktif.tab_counts).toEqual({ semua: 5, diajukan: 1, aktif: 2, selesai: 1, ditolak: 1 });
    // Lacak via resi di request_items -> REQ-...001.
    const resi = await call<Res>("get_requests_page", ["RESI123", "", null, null, "semua", 1, 50, false]);
    expect(resi.rows.map((r) => r.request_number)).toEqual(["REQ-2026-000001"]);
    // Lacak via gerai -> dua permintaan Jatimulya.
    const gerai = await call<Res>("get_requests_page", ["Jatimulya", "", null, null, "semua", 1, 50, false]);
    expect(gerai.total_count).toBe(2);
    // Cari tabel (toleran) "jatimulya" -> sama.
    const cari = await call<Res>("get_requests_page", ["", "jatimulya", null, null, "semua", 1, 50, false]);
    expect(cari.total_count).toBe(2);
    // Cari tabel "diproses" -> satu.
    const cariStatus = await call<Res>("get_requests_page", ["", "diproses", null, null, "semua", 1, 50, false]);
    expect(cariStatus.rows.map((r) => r.request_number)).toEqual(["REQ-2026-000005"]);
    // Filter tanggal kemarin s.d. hari ini -> 4 (kecuali REQ-...002).
    const tgl = await call<Res>("get_requests_page", [
      "", "", addDays(TODAY, -1), TODAY, "semua", 1, 50, false,
    ]);
    expect(tgl.total_count).toBe(4);
    // Export: semua baris terfilter tanpa paginasi.
    const exp = await call<Res>("get_requests_page", ["", "", null, null, "semua", 1, 2, true]);
    expect(exp.total_count).toBe(5);
    expect(exp.rows).toHaveLength(5);
    // Paginasi biasa: halaman 1 size 2 -> 2 baris.
    const pg = await call<Res>("get_requests_page", ["", "", null, null, "semua", 1, 2, false]);
    expect(pg.rows).toHaveLength(2);
    expect(pg.total_count).toBe(5);
  });

  it("sisa: sisa>0 saja, jenis, cari, halaman, export", async () => {
    type Row = {
      request_number: string; name: string; sisa: number; jenis: string;
      qty_requested: number; qty_approved: number | null; qty_shipped: number;
    };
    type Res = { rows: Row[]; total_count: number };
    const all = await call<Res>("get_pending_items_page", ["", 1, 50, false]);
    // RI3 sisa 0 terbuang; RI4 terkirim bukan pending. Tersisa 4.
    expect(all.total_count).toBe(4);
    const byReq = new Map(all.rows.map((r) => [`${r.request_number}|${r.name}`, r]));
    // RI1 menunggu_stok: dasar = requested 10, sisa 10.
    expect(byReq.get("REQ-2026-000001|Kabel UTP")).toMatchObject({
      sisa: 10, jenis: "Menunggu Stok",
    });
    // RI2 pending_sebagian: dasar = approved 5, sisa 3.
    expect(byReq.get("REQ-2026-000002|Printer Barcode")).toMatchObject({
      sisa: 3, jenis: "Belum Terkirim",
    });
    // RI5 pending_sebagian approved NULL: dasar = requested 3, sisa 3.
    expect(byReq.get("REQ-2026-000005|Mouse Wireless")).toMatchObject({
      sisa: 3, jenis: "Belum Terkirim",
    });
    // Cari "menunggu stok" -> dua baris jenis itu.
    const cari = await call<Res>("get_pending_items_page", ["menunggu stok", 1, 50, false]);
    expect(cari.total_count).toBe(2);
    // Cari SKU "PRN" -> dua baris pending Printer Barcode (RI2 & RI6).
    const sku = await call<Res>("get_pending_items_page", ["PRN", 1, 50, false]);
    expect(sku.rows.map((r) => r.name)).toEqual(["Printer Barcode", "Printer Barcode"]);
    expect(sku.total_count).toBe(2);
    // Export mengembalikan semua (bukan 1 halaman).
    const exp = await call<Res>("get_pending_items_page", ["", 1, 1, true]);
    expect(exp.rows).toHaveLength(4);
  });

  it("daftar barcode: pasangan, hitung, summary, cari barcode/PO, filter", async () => {
    type Row = {
      item_id: string; item_name: string; kondisi: string; stok_live: number;
      di_gudang: number; terkirim: number; perlu_barcode: boolean;
    };
    type Res = {
      rows: Row[]; total_count: number;
      summary: { total_terdaftar: number; total_di_gudang: number; total_terkirim: number; perlu_barcode: number };
    };
    const all = await call<Res>("get_daftar_barcode_rows", ["", "SEMUA", "SEMUA", 1, 50]);
    // 5 item aktif x 2 kondisi = 10 baris (item nonaktif tidak masuk).
    expect(all.total_count).toBe(10);
    expect(all.summary).toEqual({
      total_terdaftar: 7, total_di_gudang: 5, total_terkirim: 2, perlu_barcode: 2,
    });
    const key = (r: Row) => `${r.item_name}|${r.kondisi}`;
    const m = new Map(all.rows.map((r) => [key(r), r]));
    expect(m.get("Kabel UTP|BARU")).toMatchObject({
      stok_live: 8, di_gudang: 2, terkirim: 1, perlu_barcode: false,
    });
    expect(m.get("Printer Barcode|BARU")).toMatchObject({
      stok_live: 3, di_gudang: 0, terkirim: 1, perlu_barcode: true,
    });
    expect(m.get("Mouse Wireless|RETUR")).toMatchObject({
      stok_live: 4, di_gudang: 0, terkirim: 0, perlu_barcode: true,
    });
    // Barcode kondisi UNREADY (D100) diabaikan: Mouse BARU tetap 0/0.
    expect(m.get("Mouse Wireless|BARU")).toMatchObject({
      stok_live: 0, di_gudang: 0, terkirim: 0,
    });
    // Cari barcode "A10" -> hanya pasangan Kabel BARU.
    const bc = await call<Res>("get_daftar_barcode_rows", ["A10", "SEMUA", "SEMUA", 1, 50]);
    expect(bc.rows.map(key)).toEqual(["Kabel UTP|BARU"]);
    // Cari referensi PO-1 -> pasangan yang sama.
    const po = await call<Res>("get_daftar_barcode_rows", ["PO-1", "SEMUA", "SEMUA", 1, 50]);
    expect(po.rows.map(key)).toEqual(["Kabel UTP|BARU"]);
    // Filter kondisi RETUR -> 5 baris; status PERLU_BARCODE -> 2 baris.
    const retur = await call<Res>("get_daftar_barcode_rows", ["", "RETUR", "SEMUA", 1, 50]);
    expect(retur.total_count).toBe(5);
    const perlu = await call<Res>("get_daftar_barcode_rows", ["", "SEMUA", "PERLU_BARCODE", 1, 50]);
    expect(perlu.rows.map(key).sort()).toEqual([
      "Mouse Wireless|RETUR", "Printer Barcode|BARU",
    ]);
    // Paginasi 20: halaman 1 berisi semua (10 baris), urut nama + BARU dulu.
    expect(all.rows[0]).toMatchObject({ item_name: "AC Indoor 1.5 PK", kondisi: "BARU" });
    expect(all.rows[1]).toMatchObject({ item_name: "AC Indoor 1.5 PK", kondisi: "RETUR" });
  });

  it("peringatan stok: kritis vs waspada, stok siap pakai, lokasi", async () => {
    type Row = {
      name: string; level: string; ready_stock: number; total_stock: number;
      safety_stock: number; reorder_point: number; locations: string;
    };
    const s = await call<{ rows: Row[] }>("get_stock_alerts");
    // Kritis dulu (Printer: ready 3 <= safety 3), lalu waspada stok terkecil.
    expect(s.rows.map((r) => [r.name, r.level, Number(r.ready_stock)])).toEqual([
      ["Printer Barcode", "kritis", 3],
      ["Kipas Angin", "waspada", 2],
      ["Kabel UTP", "waspada", 8],
    ]);
    const printer = s.rows[0]!;
    expect(printer).toMatchObject({
      total_stock: 3, safety_stock: 3, reorder_point: 5,
      locations: "Gudang Utama — Stok Baru",
    });
    // Kipas: siap pakai mencakup GDG2-BARU (1+1=2); lokasi keduanya.
    expect(s.rows[1]).toMatchObject({
      total_stock: 2,
      locations: "Gudang 2 — Gudang 2 Baru, Gudang Utama — Stok Baru",
    });
  });

  it("super admin: total nilai aset + 5 stok terendah vs minimum", async () => {
    const s = await call<{
      total_value: string;
      low_stock: { name: string; balance: string; min_stock: string }[];
    }>("get_super_admin_stats");
    // Aset non-arsip: 1.000.000 + 2.000.000 + 500.000 + 300.000.
    expect(Number(s.total_value)).toBe(3800000);
    // Selisih (saldo - min): Printer -2, lalu 0 (Kabel, Kipas, AC) urut id.
    expect(s.low_stock.map((r) => [r.name, Number(r.balance), Number(r.min_stock)])).toEqual([
      ["Printer Barcode", 3, 5],
      ["Kabel UTP", 10, 10],
      ["Kipas Angin", 2, 2],
      ["AC Indoor 1.5 PK", 0, 0],
    ]);
  });

  it("riwayat transaksi: dokumen + baris, nama barang, lokasi, cari, filter", async () => {
    type DocRow = {
      doc_number: string; item_names: string; location_text: string;
      type: string; status: string;
    };
    type DocRes = { rows: DocRow[]; total_count: number };
    const docs = await call<DocRes>("get_transaction_history_page", [
      "dokumen", "", "", "", 1, 10, false,
    ]);
    expect(docs.total_count).toBe(6);
    const byDoc = new Map(docs.rows.map((r) => [r.doc_number, r]));
    // item_names urut created_at DESC: Printer dulu, lalu Kabel.
    expect(byDoc.get("IN-001")?.item_names).toBe(
      "Printer Barcode (PRN-001), Kabel UTP (KBL-001)"
    );
    expect(byDoc.get("IN-001")?.location_text).toBe(
      "Gudang Utama — Stok Baru → Gudang 2 — Gudang 2 Baru"
    );
    // Tanpa lokasi tujuan -> "—".
    expect(byDoc.get("IN-002")?.location_text).toBe(
      "Gudang Utama — Stok Baru → —"
    );
    // Cari "kabel" -> dokumen yang barangnya Kabel (IN-001, OUT-001).
    const cari = await call<DocRes>("get_transaction_history_page", [
      "dokumen", "", "", "kabel", 1, 10, false,
    ]);
    expect(cari.rows.map((r) => r.doc_number).sort()).toEqual(["IN-001", "OUT-001"]);
    // Filter tipe in + status posted -> IN-001, IN-002, IN-003.
    const filt = await call<DocRes>("get_transaction_history_page", [
      "dokumen", "in", "posted", "", 1, 10, false,
    ]);
    expect(filt.rows.map((r) => r.doc_number).sort()).toEqual(["IN-001", "IN-002", "IN-003"]);
    // Paginasi dokumen: halaman 1 (2 baris) = IN-003, IN-002.
    const pg = await call<DocRes>("get_transaction_history_page", [
      "dokumen", "", "", "", 1, 2, false,
    ]);
    expect(pg.rows.map((r) => r.doc_number)).toEqual(["IN-003", "IN-002"]);

    type LineRow = {
      doc_number: string; item_name: string; type_label: string; resi: string | null;
    };
    type LineRes = { rows: LineRow[]; total_count: number };
    const lines = await call<LineRes>("get_transaction_history_page", [
      "baris", "", "", "", 1, 10, false,
    ]);
    expect(lines.total_count).toBe(6);
    // Cari label tipe "barang masuk" -> 4 baris (IN-001 x2, IN-002, IN-003).
    const masuk = await call<LineRes>("get_transaction_history_page", [
      "baris", "", "", "barang masuk", 1, 10, false,
    ]);
    expect(masuk.total_count).toBe(4);
    // Cari resi R-2 -> satu baris.
    const resi = await call<LineRes>("get_transaction_history_page", [
      "baris", "", "", "R-2", 1, 10, false,
    ]);
    expect(resi.rows.map((r) => r.doc_number)).toEqual(["OUT-001"]);
    // Filter tipe out -> 2 baris.
    const out = await call<LineRes>("get_transaction_history_page", [
      "baris", "out", "", "", 1, 10, false,
    ]);
    expect(out.total_count).toBe(2);
    // Export baris: semua baris walau page_size 1.
    const exp = await call<LineRes>("get_transaction_history_page", [
      "baris", "", "", "", 1, 1, true,
    ]);
    expect(exp.rows).toHaveLength(6);
  });

  it("R-5: barang yang hanya punya stok Unready berstatus habis (bukan aman)", async () => {
    type Row = {
      name: string; total_stock: number; stock_baru: number;
      stock_retur: number; stock_status: string;
    };
    type Res = { rows: Row[]; total_count: number };
    // Item baru I7: 10 unit HANYA di STOK-UNREADY, min_stock 5.
    await db.exec(`
      INSERT INTO public.inventory_items
        (id, sku, name, category_id, brand, model, unit_id, barcode,
         min_stock, location_id, supplier_id, purchase_price, is_active,
         photo_url, safety_stock, created_at, updated_at)
        VALUES ('00000000-0000-0000-0000-0000000000d7', 'UNR-001',
          'Timbangan Unready', '00000000-0000-0000-0000-0000000000e1', NULL,
          NULL, '00000000-0000-0000-0000-0000000000e2', NULL, 5, NULL, NULL,
          1000, true, NULL, 0, now(), now());
      INSERT INTO public.inventory_balances (item_id, location_id, qty, opening_qty)
        VALUES ('00000000-0000-0000-0000-0000000000d7', '${L_UNREADY}', 10, 10);
    `);
    const all = await call<Res>("get_inventory_items_page", ["Timbangan Unready", false, 1, 50]);
    expect(all.total_count).toBe(1);
    // total tetap 10 (kolom tampilan tidak berubah), tapi status habis.
    expect(all.rows[0]).toMatchObject({
      total_stock: 10, stock_baru: 0, stock_retur: 0, stock_status: "habis",
    });
    // Cari status "habis" ikut menemukannya.
    const habis = await call<Res>("get_inventory_items_page", ["habis", false, 1, 50]);
    expect(habis.rows.map((r) => r.name)).toContain("Timbangan Unready");
  });
});
