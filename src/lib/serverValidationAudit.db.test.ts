// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Tes integrasi PostgreSQL (PGlite) untuk migrasi
 * `20261210000009_server_validation_audit_trail.sql` (fase 3 kelompok C).
 *
 * Menjalankan file migrasi ASLI ke PGlite dengan schema minimal + stub
 * helper (auth.uid, is_super_admin, has_permission, next_doc_number,
 * _apply_posted_effects, today_wib), lalu memverifikasi tiap perbaikan:
 *   1. S-9  post_inventory_transaction menolak qty <= 0 (in/out/transfer/
 *      return) dan qty = 0 (adjust/opname) dengan pesan MENYEBUT NAMA
 *      BARANG; qty negatif untuk adjust/opname tetap lolos (delta bertanda).
 *   2. S-12 post_inventory_transaction menolak in/out tanpa Foto Surat
 *      Jalan bila p_require_proof (default true); lolos bila
 *      p_require_proof = false (jalur sah: Gas template / Kartu Stok)
 *      dan untuk tipe transfer (aturan foto tidak berlaku).
 *   3. R-15 delete_inventory_item menolak barang yang masih punya barcode
 *      unit, pesannya menyebut jumlah barcode.
 *   4. S-17 tiap RPC hapus menulis satu baris audit_logs ringkasan:
 *      delete_inventory_item, _admin_purge_inventory_transactions,
 *      admin_delete_request_item, cancel_pending_request_item (DELETE bila
 *      baris dihapus, UPDATE bila hanya ditutup sebagian).
 *   5. R-8  search_public_inventory meng-clamp p_limit ke maks 100 dan
 *      p_offset ke >= 0.
 *   6. R-9 + S-20 get_transaction_log meng-clamp p_page_size ke maks 200
 *      (total_count tetap menghitung semua baris) dan mengembalikan flag
 *      export_truncated saat export.
 *
 * TIDAK diuji di sini: void_inventory_transaction — migrasi ini TIDAK
 * mengubahnya karena versi live-nya (20261126000001) SUDAH menulis baris
 * audit 'VOID' lengkap; diverifikasi langsung di produksi via psql.
 */

const migrationSql = readFileSync(
  new URL(
    "../../supabase/migrations/20261210000009_server_validation_audit_trail.sql",
    import.meta.url
  ),
  "utf8"
);

const UID_SUPER = "11111111-1111-1111-1111-111111111111";

const WH = "00000000-0000-0000-0000-0000000000a1";
const L_BARU = "00000000-0000-0000-0000-0000000000b1";
const L_RETUR = "00000000-0000-0000-0000-0000000000b2";
const L_UNREADY = "00000000-0000-0000-0000-0000000000b3";
const ITEM_A = "00000000-0000-0000-0000-0000000000c1";
const ITEM_B = "00000000-0000-0000-0000-0000000000c2";
const ITEM_C = "00000000-0000-0000-0000-0000000000c3";
const ITEM_D = "00000000-0000-0000-0000-0000000000c4";
const TX_1 = "00000000-0000-0000-0000-0000000000e1";
const TX_LOG = "00000000-0000-0000-0000-0000000000e3";
const REQ_1 = "00000000-0000-0000-0000-0000000000f1";
const REQ_2 = "00000000-0000-0000-0000-0000000000f3";
const REQ_3 = "00000000-0000-0000-0000-0000000000f6";
const REQ_4 = "00000000-0000-0000-0000-0000000000f9";
const REQ_5 = "00000000-0000-0000-0000-0000000000fb";
const RI_1 = "00000000-0000-0000-0000-0000000000f2";
const RI_9 = "00000000-0000-0000-0000-0000000000f0";
const RI_2 = "00000000-0000-0000-0000-0000000000f4";
const RI_7 = "00000000-0000-0000-0000-0000000000f5";
const RI_5 = "00000000-0000-0000-0000-0000000000f7";
const RI_6 = "00000000-0000-0000-0000-0000000000f8";
const RI_8 = "00000000-0000-0000-0000-0000000000fa";
const RI_3 = "00000000-0000-0000-0000-0000000000fc";

let db: PGlite;

async function setSuperAdmin() {
  await db.query(`SELECT set_config('test.uid', $1, false)`, [UID_SUPER]);
  await db.query(`SELECT set_config('test.role', 'super_admin', false)`);
}

async function callJson<T>(sql: string, args: unknown[] = []): Promise<T> {
  const res = await db.query(sql, args);
  return (res.rows[0] as { v: T }).v;
}

async function rows<T>(sql: string, args: unknown[] = []): Promise<T[]> {
  return (await db.query(sql, args)).rows as T[];
}

describe("migrasi 20261210000009 — validasi server & jejak audit (PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE SCHEMA IF NOT EXISTS auth;
      DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
      CREATE FUNCTION public.is_service_role() RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT COALESCE(current_setting('test.service', true), '') = 'true' $$;
      CREATE FUNCTION public.is_super_admin() RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT COALESCE(current_setting('test.role', true), '') = 'super_admin' $$;
      CREATE FUNCTION public.has_permission(p_code text) RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT COALESCE(current_setting('test.role', true), '') = 'super_admin' $$;
      CREATE FUNCTION public._txn_required_permission(p_type text) RETURNS text LANGUAGE sql STABLE AS $$
        SELECT CASE p_type
          WHEN 'in' THEN 'inventory.receive'
          WHEN 'out' THEN 'inventory.issue'
          WHEN 'transfer' THEN 'inventory.transfer'
          WHEN 'adjust' THEN 'inventory.adjust'
          WHEN 'opname' THEN 'inventory.adjust'
          ELSE 'inventory.receive' END
      $$;
      CREATE SEQUENCE public.doc_seq START 1;
      CREATE FUNCTION public.next_doc_number(p_prefix text) RETURNS text LANGUAGE sql AS
        $$ SELECT p_prefix || '-' || lpad(nextval('public.doc_seq')::text, 4, '0') $$;
      CREATE FUNCTION public.today_wib() RETURNS date LANGUAGE sql STABLE AS
        $$ SELECT CURRENT_DATE $$;
      CREATE FUNCTION public._apply_posted_effects(p_transaction_id uuid) RETURNS void LANGUAGE plpgsql AS
        $$ BEGIN RETURN; END $$;
      CREATE FUNCTION public._apply_posted_effects(p_transaction_id uuid, p_allow_negative boolean) RETURNS void LANGUAGE plpgsql AS
        $$ BEGIN RETURN; END $$;

      CREATE TABLE public.warehouses(id uuid PRIMARY KEY, code text, name text);
      CREATE TABLE public.locations(id uuid PRIMARY KEY, code text, name text, warehouse_id uuid, is_active boolean DEFAULT true);
      CREATE TABLE public.asset_categories(id uuid PRIMARY KEY, code text, name text);
      CREATE TABLE public.units(id uuid PRIMARY KEY, code text, name text);
      CREATE TABLE public.inventory_items(
        id uuid PRIMARY KEY, sku text, name text, category_id uuid, brand text,
        model text, unit_id uuid, barcode text, min_stock numeric, is_active boolean,
        photo_url text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_balances(item_id uuid, location_id uuid, qty numeric, opening_qty numeric, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), PRIMARY KEY (item_id, location_id));
      CREATE TABLE public.inventory_transactions(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), doc_number text, type text, status text,
        transaction_date date, source_location_id uuid, dest_location_id uuid,
        reference text, notes text, idempotency_key text, created_by uuid,
        posted_at timestamptz, reversal_of uuid, created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now(), surat_jalan_url text
      );
      CREATE TABLE public.inventory_transaction_items(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), transaction_id uuid, item_id uuid, qty numeric,
        unit_price numeric, notes text, resi text, gerai text, status_aset text,
        created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_ledger(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), transaction_id uuid, item_id uuid, location_id uuid,
        qty_change numeric, qty_after numeric, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.requests(
        id uuid PRIMARY KEY, request_number text, ticket_no text, request_date date,
        status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.request_items(
        id uuid PRIMARY KEY, request_id uuid, item_id uuid, qty_requested numeric,
        qty_approved numeric, qty_shipped numeric, status_aset text, item_status text,
        notes text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_unit_barcodes(
        id uuid PRIMARY KEY, barcode text, item_id uuid, kondisi text, status text,
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.purchase_order_items(id uuid PRIMARY KEY, item_id uuid);
      CREATE TABLE public.stock_count_items(id uuid PRIMARY KEY, item_id uuid);
      CREATE TABLE public.qr_label_batches(id uuid PRIMARY KEY, item_id uuid);
      CREATE TABLE public.audit_logs(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid, action text,
        entity_type text, entity_id text, old_data jsonb, new_data jsonb,
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.profiles(id uuid PRIMARY KEY, full_name text);
      CREATE TABLE public.user_accounts(id uuid PRIMARY KEY, auth_user_id uuid, display_name text);

      INSERT INTO public.warehouses VALUES ('${WH}', 'GDG-UTAMA', 'Gudang Utama');
      INSERT INTO public.locations VALUES
        ('${L_BARU}', 'STOK-BARU', 'Stok Baru', '${WH}', true),
        ('${L_RETUR}', 'STOK-RETUR', 'Stok Retur', '${WH}', true),
        ('${L_UNREADY}', 'STOK-UNREADY', 'Stok Unready', '${WH}', true);
      INSERT INTO public.inventory_items (id, sku, name, is_active) VALUES
        ('${ITEM_A}', 'KPS-001', 'Kipas Angin Regency', true),
        ('${ITEM_B}', 'CPU-001', 'CPU Rakitan', true),
        ('${ITEM_C}', 'HPS-001', 'Barang Hapus Bersih', true),
        ('${ITEM_D}', 'BRC-001', 'Barang Barcode Saja', true);
      INSERT INTO public.inventory_balances (item_id, location_id, qty) VALUES
        ('${ITEM_A}', '${L_BARU}', 10);
      INSERT INTO public.inventory_unit_barcodes (id, barcode, item_id, kondisi, status) VALUES
        ('00000000-0000-0000-0000-0000000000d1', 'A0800000001', '${ITEM_D}', 'BARU', 'di_gudang');
      INSERT INTO public.inventory_transactions (id, doc_number, type, status, transaction_date, reference) VALUES
        ('${TX_1}', 'IN-0001', 'in', 'posted', '2026-12-09', 'TEST/1'),
        ('${TX_LOG}', 'IN-LOG', 'in', 'posted', '2026-12-10', 'TEST/LOG');
      INSERT INTO public.inventory_transaction_items (transaction_id, item_id, qty) VALUES
        ('${TX_1}', '${ITEM_A}', 5);
      INSERT INTO public.inventory_ledger (transaction_id, item_id, location_id, qty_change, qty_after, created_at) VALUES
        ('${TX_1}', '${ITEM_A}', '${L_BARU}', 5, 10, '2026-12-09 10:00:00+00');
      -- 250 baris ledger untuk uji clamp paginasi + flag export (R-9/S-20).
      INSERT INTO public.inventory_ledger (transaction_id, item_id, location_id, qty_change, qty_after, created_at)
      SELECT '${TX_LOG}', '${ITEM_A}', '${L_BARU}', 1, 10 + g,
        '2026-12-10 00:00:00+00'::timestamptz + (g || ' seconds')::interval
      FROM generate_series(1, 250) g;
      -- 105 barang katalog untuk uji clamp p_limit (R-8).
      INSERT INTO public.inventory_items (id, sku, name, is_active)
      SELECT gen_random_uuid(), 'KAT-' || lpad(g::text, 3, '0'), 'Barang Katalog ' || lpad(g::text, 3, '0'), true
      FROM generate_series(1, 105) g;
      INSERT INTO public.requests (id, request_number, ticket_no, status) VALUES
        ('${REQ_1}', 'REQ-2026-000001', 'TKT-1', 'disetujui'),
        ('${REQ_2}', 'REQ-2026-000002', 'TKT-2', 'disetujui'),
        ('${REQ_3}', 'REQ-2026-000003', 'TKT-3', 'diproses'),
        ('${REQ_4}', 'REQ-2026-000004', 'TKT-4', 'disetujui'),
        ('${REQ_5}', 'REQ-2026-000005', 'TKT-5', 'disetujui');
      INSERT INTO public.request_items (id, request_id, item_id, qty_requested, qty_approved, qty_shipped, item_status, status_aset) VALUES
        ('${RI_1}', '${REQ_1}', '${ITEM_A}', 5, 5, 0, 'pending_sebagian', 'ASSET BARU'),
        ('${RI_9}', '${REQ_1}', '${ITEM_B}', 2, 2, 0, 'pending_sebagian', 'ASSET BARU'),
        ('${RI_2}', '${REQ_2}', '${ITEM_B}', 4, 4, 0, 'menunggu_stok', 'ASSET BARU'),
        ('${RI_7}', '${REQ_2}', '${ITEM_A}', 1, 1, 0, 'pending_sebagian', 'ASSET BARU'),
        ('${RI_5}', '${REQ_3}', '${ITEM_A}', 3, 3, 3, 'terkirim', 'ASSET BARU'),
        ('${RI_6}', '${REQ_3}', '${ITEM_B}', 2, 2, 0, 'pending_sebagian', 'ASSET BARU'),
        ('${RI_8}', '${REQ_4}', '${ITEM_A}', 1, 1, 0, 'pending_sebagian', 'ASSET BARU'),
        ('${RI_3}', '${REQ_5}', '${ITEM_B}', 5, 5, 2, 'pending_sebagian', 'ASSET BARU');
    `);

    // Migrasi ASLI yang diuji — harus bisa jalan dua kali (idempotent).
    await db.exec(migrationSql);
    await db.exec(migrationSql);
    await setSuperAdmin();
  });

  afterAll(async () => {
    await db.close();
  });

  const post = (key: string, type: string, items: unknown[], opts: { proof?: string | null; requireProof?: boolean; src?: string | null; dst?: string | null } = {}) =>
    callJson<string>(
      `SELECT public.post_inventory_transaction($1, $2, '2026-12-10'::date, $3, $4, NULL, NULL, $5::jsonb, $6, $7) AS v`,
      [
        key, type,
        opts.src ?? (type === "out" || type === "transfer" || type === "adjust" ? L_BARU : null),
        opts.dst ?? (type === "in" || type === "transfer" ? L_BARU : type === "adjust" ? null : null),
        JSON.stringify(items),
        opts.proof ?? null,
        opts.requireProof ?? true,
      ]
    );

  describe("S-9 — validasi qty di server menyebut nama barang", () => {
    it("menolak qty 0 untuk Barang Masuk dengan nama barang", async () => {
      await expect(
        post("k-s9-1", "in", [{ item_id: ITEM_A, qty: 0 }], { proof: "https://x/sj.jpg" })
      ).rejects.toThrow(/Qty harus lebih dari 0 untuk barang Kipas Angin Regency/);
    });

    it("menolak qty negatif untuk Barang Keluar dengan nama barang", async () => {
      await expect(
        post("k-s9-2", "out", [{ item_id: ITEM_A, qty: -5 }], { proof: "https://x/sj.jpg" })
      ).rejects.toThrow(/Qty harus lebih dari 0 untuk barang Kipas Angin Regency/);
    });

    it("menolak qty 0 untuk adjust (delta tidak boleh 0)", async () => {
      await expect(
        post("k-s9-3", "adjust", [{ item_id: ITEM_A, qty: 0 }], { src: L_BARU })
      ).rejects.toThrow(/Qty tidak boleh 0 untuk barang Kipas Angin Regency/);
    });

    it("qty negatif untuk adjust TETAP lolos (delta bertanda, semantik _apply_posted_effects)", async () => {
      const doc = await post("k-s9-4", "adjust", [{ item_id: ITEM_A, qty: -3 }], { src: L_BARU });
      expect(doc).toMatch(/^ADJ-/);
    });

    it("qty positif untuk Barang Masuk lolos", async () => {
      const doc = await post("k-s9-5", "in", [{ item_id: ITEM_A, qty: 2 }], { proof: "https://x/sj.jpg" });
      expect(doc).toMatch(/^IN-/);
    });
  });

  describe("S-12 — Foto Surat Jalan wajib di server untuk in/out", () => {
    it("menolak Barang Masuk tanpa foto (p_require_proof default true)", async () => {
      await expect(
        post("k-s12-1", "in", [{ item_id: ITEM_A, qty: 1 }])
      ).rejects.toThrow(/Foto Surat Jalan wajib dilampirkan untuk Barang Masuk/);
    });

    it("menolak Barang Keluar tanpa foto", async () => {
      await expect(
        post("k-s12-2", "out", [{ item_id: ITEM_A, qty: 1 }])
      ).rejects.toThrow(/Foto Surat Jalan wajib dilampirkan untuk Barang Keluar/);
    });

    it("lolos tanpa foto bila p_require_proof = false (jalur sah: Gas template / Kartu Stok)", async () => {
      const doc = await post("k-s12-3", "in", [{ item_id: ITEM_A, qty: 1 }], { requireProof: false });
      expect(doc).toMatch(/^IN-/);
    });

    it("transfer tanpa foto lolos (aturan foto hanya untuk in/out)", async () => {
      const doc = await post("k-s12-4", "transfer", [{ item_id: ITEM_A, qty: 1 }], { src: L_BARU, dst: L_RETUR });
      expect(doc).toMatch(/^TRF-/);
    });
  });

  describe("R-8 — search_public_inventory di-clamp", () => {
    it("p_limit 500 dikembalikan maks 100 baris", async () => {
      const res = await rows("SELECT * FROM public.search_public_inventory(NULL, NULL, 500, 0)");
      expect(res).toHaveLength(100);
    });

    it("p_limit 5 tetap 5 baris; p_offset negatif diperlakukan sebagai 0", async () => {
      const a = await rows<{ sku: string }>("SELECT sku FROM public.search_public_inventory(NULL, NULL, 5, 0)");
      const b = await rows<{ sku: string }>("SELECT sku FROM public.search_public_inventory(NULL, NULL, 5, -10)");
      expect(a).toHaveLength(5);
      expect(b).toEqual(a);
    });
  });

  describe("R-9 + S-20 — get_transaction_log: clamp halaman + flag export", () => {
    it("p_page_size 10000 di-clamp ke 200 baris, total_count tetap 251", async () => {
      const res = await callJson<{ rows: unknown[]; total_count: number; export_truncated: boolean }>(
        `SELECT public.get_transaction_log(NULL, NULL, '', '', '', 1, 10000, false) AS v`
      );
      expect(res.rows).toHaveLength(200);
      expect(res.total_count).toBe(251);
    });

    it("p_page_size 50 tetap 50 baris", async () => {
      const res = await callJson<{ rows: unknown[]; total_count: number }>(
        `SELECT public.get_transaction_log(NULL, NULL, '', '', '', 1, 50, false) AS v`
      );
      expect(res.rows).toHaveLength(50);
      expect(res.total_count).toBe(251);
    });

    it("mode export mengembalikan semua 251 baris + export_truncated false", async () => {
      const res = await callJson<{ rows: unknown[]; total_count: number; export_truncated: boolean }>(
        `SELECT public.get_transaction_log(NULL, NULL, '', '', '', 1, 50, true) AS v`
      );
      expect(res.rows).toHaveLength(251);
      expect(res.total_count).toBe(251);
      expect(res.export_truncated).toBe(false);
    });
  });

  describe("R-15 + S-17 — delete_inventory_item: cek barcode + jejak audit", () => {
    it("menolak barang yang masih punya barcode unit, menyebut jumlahnya", async () => {
      await expect(
        callJson(`SELECT public.delete_inventory_item($1) AS v`, [ITEM_D])
      ).rejects.toThrow(/1 barcode unit/);
    });

    it("menolak barang yang masih ada stok (perilaku lama dipertahankan)", async () => {
      await expect(
        callJson(`SELECT public.delete_inventory_item($1) AS v`, [ITEM_A])
      ).rejects.toThrow(/masih ada stok/);
    });

    it("barang bersih terhapus + satu baris audit_logs ringkasan tertulis", async () => {
      const res = await callJson<{ deleted: boolean; name: string }>(
        `SELECT public.delete_inventory_item($1) AS v`, [ITEM_C]
      );
      expect(res.deleted).toBe(true);
      expect(res.name).toBe("Barang Hapus Bersih");
      const audit = await rows<{ action: string; old_data: { name: string; balances_deleted: number } }>(
        `SELECT action, old_data FROM public.audit_logs WHERE entity_type = 'inventory_items' AND entity_id = $1`,
        [ITEM_C]
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe("DELETE");
      expect(audit[0].old_data.name).toBe("Barang Hapus Bersih");
    });
  });

  describe("S-17 — _admin_purge_inventory_transactions menulis jejak audit", () => {
    it("purge menghapus transaksi + ledger, memulihkan saldo, dan menulis audit", async () => {
      const res = await callJson<{ transactions_deleted: number; ledger_rows_deleted: number }>(
        `SELECT public._admin_purge_inventory_transactions(ARRAY[$1]::uuid[]) AS v`, [TX_1]
      );
      expect(res.transactions_deleted).toBe(1);
      expect(res.ledger_rows_deleted).toBe(1);
      const bal = await rows<{ qty: string }>(
        `SELECT qty FROM public.inventory_balances WHERE item_id = $1 AND location_id = $2`,
        [ITEM_A, L_BARU]
      );
      expect(Number(bal[0].qty)).toBe(5); // 10 - 5 (efek ledger TX-1 dipulihkan)
      const audit = await rows<{ action: string; old_data: { transactions_deleted: number; ledger_rows_deleted: number; doc_numbers: string[] } }>(
        `SELECT action, old_data FROM public.audit_logs WHERE entity_type = 'inventory_transactions'`
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe("DELETE");
      expect(audit[0].old_data.transactions_deleted).toBe(1);
      expect(audit[0].old_data.ledger_rows_deleted).toBe(1);
      expect(audit[0].old_data.doc_numbers).toContain("IN-0001");
    });
  });

  describe("S-17 — admin_delete_request_item menulis jejak audit", () => {
    it("hapus baris belum terkirim: baris hilang + audit DELETE menyebut tiket", async () => {
      const res = await callJson<{ ok: boolean; qty_restored: number }>(
        `SELECT public.admin_delete_request_item($1, 'salah input') AS v`, [RI_1]
      );
      expect(res.ok).toBe(true);
      expect(res.qty_restored).toBe(0);
      const gone = await rows(`SELECT id FROM public.request_items WHERE id = $1`, [RI_1]);
      expect(gone).toHaveLength(0);
      const audit = await rows<{ action: string; old_data: { ticket_no: string; item: string; reason: string } }>(
        `SELECT action, old_data FROM public.audit_logs WHERE entity_type = 'request_items' AND entity_id = $1`,
        [RI_1]
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe("DELETE");
      expect(audit[0].old_data.ticket_no).toBe("TKT-1");
      expect(audit[0].old_data.item).toBe("Kipas Angin Regency");
      expect(audit[0].old_data.reason).toBe("salah input");
    });

    it("hapus baris sudah terkirim: stok dikembalikan + audit mencatat qty", async () => {
      const res = await callJson<{ ok: boolean; qty_restored: number }>(
        `SELECT public.admin_delete_request_item($1, NULL) AS v`, [RI_5]
      );
      expect(res.ok).toBe(true);
      expect(res.qty_restored).toBe(3);
      const audit = await rows<{ old_data: { qty_restored: number; item: string } }>(
        `SELECT old_data FROM public.audit_logs WHERE entity_type = 'request_items' AND entity_id = $1`,
        [RI_5]
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].old_data.qty_restored).toBe(3);
      expect(audit[0].old_data.item).toBe("Kipas Angin Regency");
    });
  });

  describe("S-17 — cancel_pending_request_item menulis jejak audit", () => {
    it("batalkan sisa pending: baris dihapus + audit DELETE", async () => {
      const res = await callJson<{ request_deleted: boolean; closed_partial: boolean }>(
        `SELECT public.cancel_pending_request_item($1) AS v`, [RI_2]
      );
      expect(res.request_deleted).toBe(false);
      expect(res.closed_partial).toBe(false);
      const audit = await rows<{ action: string; old_data: { ticket_no: string; request_deleted: boolean } }>(
        `SELECT action, old_data FROM public.audit_logs WHERE entity_type = 'request_items' AND entity_id = $1`,
        [RI_2]
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe("DELETE");
      expect(audit[0].old_data.ticket_no).toBe("TKT-2");
      expect(audit[0].old_data.request_deleted).toBe(false);
    });

    it("batalkan baris terakhir: permintaan ikut terhapus + audit mencatatnya", async () => {
      const res = await callJson<{ request_deleted: boolean }>(
        `SELECT public.cancel_pending_request_item($1) AS v`, [RI_8]
      );
      expect(res.request_deleted).toBe(true);
      const reqGone = await rows(`SELECT id FROM public.requests WHERE id = $1`, [REQ_4]);
      expect(reqGone).toHaveLength(0);
      const audit = await rows<{ old_data: { request_deleted: boolean } }>(
        `SELECT old_data FROM public.audit_logs WHERE entity_type = 'request_items' AND entity_id = $1`,
        [RI_8]
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].old_data.request_deleted).toBe(true);
    });

    it("batalkan sisa yang sebagian terkirim: baris DITUTUP (bukan dihapus) + audit UPDATE", async () => {
      const res = await callJson<{ closed_partial: boolean; request_deleted: boolean }>(
        `SELECT public.cancel_pending_request_item($1) AS v`, [RI_3]
      );
      expect(res.closed_partial).toBe(true);
      expect(res.request_deleted).toBe(false);
      const row = await rows<{ item_status: string; qty_approved: string }>(
        `SELECT item_status, qty_approved FROM public.request_items WHERE id = $1`, [RI_3]
      );
      expect(row).toHaveLength(1);
      expect(row[0].item_status).toBe("terkirim");
      expect(Number(row[0].qty_approved)).toBe(2);
      const audit = await rows<{ action: string; old_data: { closed_partial: boolean; qty_shipped: number } }>(
        `SELECT action, old_data FROM public.audit_logs WHERE entity_type = 'request_items' AND entity_id = $1`,
        [RI_3]
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].action).toBe("UPDATE");
      expect(audit[0].old_data.closed_partial).toBe(true);
      expect(audit[0].old_data.qty_shipped).toBe(2);
    });
  });
});
