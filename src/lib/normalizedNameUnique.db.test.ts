// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const UNIT_ID = "00000000-0000-0000-0000-0000000000a1";

const MIGRATION_SQL = readFileSync(
  new URL(
    "../../supabase/migrations/20261210000004_normalized_name_unique.sql",
    import.meta.url
  ),
  "utf8"
);

let db: PGlite;

describe("migrasi 20261210000004 — T-3 nama ternormalisasi unik (PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE authenticated;
      CREATE TABLE public.units (id uuid PRIMARY KEY, code text NOT NULL UNIQUE);
      INSERT INTO public.units VALUES ('${UNIT_ID}', 'unit');

      CREATE TABLE public.inventory_items (
        id             uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
        sku            text          NOT NULL UNIQUE,
        name           text          NOT NULL,
        unit_id        uuid          NOT NULL REFERENCES public.units(id),
        barcode        text          UNIQUE,
        min_stock      numeric(15,3) NOT NULL DEFAULT 0,
        is_active      boolean       NOT NULL DEFAULT true
      );
    `);
    await db.exec(MIGRATION_SQL);
  }, 30_000);

  afterAll(async () => {
    await db?.close();
  });

  it("normalized_item_name() sama dengan normalizeItemName() JS (kapital/spasi/underscore/strip)", async () => {
    const res = await db.query<{ v: string }>(`
      SELECT public.normalized_item_name('  Scanner   Wireless_WC220SWG ') AS v;
    `);
    expect(res.rows[0].v).toBe("SCANNER WIRELESS WC220SWG");

    const res2 = await db.query<{ v: string }>(`
      SELECT public.normalized_item_name('Kabel-UTP_Cat6') AS v;
    `);
    expect(res2.rows[0].v).toBe("KABEL UTP CAT6");
  });

  it("menolak insert nama yang sama setelah dinormalisasi, menerima nama yang beda", async () => {
    await db.query(
      `INSERT INTO public.inventory_items (sku, name, unit_id) VALUES ('KBL-001', 'kabel_utp', '${UNIT_ID}');`
    );

    await expect(
      db.query(
        `INSERT INTO public.inventory_items (sku, name, unit_id) VALUES ('KBL-002', 'Kabel UTP', '${UNIT_ID}');`
      )
    ).rejects.toThrow(/uq_inventory_items_name_norm/);

    await expect(
      db.query(
        `INSERT INTO public.inventory_items (sku, name, unit_id) VALUES ('KBL-003', 'KABEL-UTP', '${UNIT_ID}');`
      )
    ).rejects.toThrow(/uq_inventory_items_name_norm/);

    const ok = await db.query<{ sku: string }>(
      `INSERT INTO public.inventory_items (sku, name, unit_id) VALUES ('KBL-004', 'Kabel UTP Cat6', '${UNIT_ID}') RETURNING sku;`
    );
    expect(ok.rows[0].sku).toBe("KBL-004");
  });

  it("find_item_by_normalized_name() mengembalikan barang yang sudah ada (nama apa adanya)", async () => {
    const res = await db.query<{ sku: string; name: string }>(
      `SELECT sku, name FROM public.find_item_by_normalized_name('KABEL_UTP');`
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toEqual({ sku: "KBL-001", name: "kabel_utp" });

    const none = await db.query(
      `SELECT * FROM public.find_item_by_normalized_name('Barang Yang Belum Ada');`
    );
    expect(none.rows).toHaveLength(0);
  });

  it("migrasi idempotent — dijalankan kedua kali tanpa error", async () => {
    await expect(db.exec(MIGRATION_SQL)).resolves.not.toThrow();
    // Index tetap ada dan tetap menolak duplikat setelah jalan ulang.
    await expect(
      db.query(
        `INSERT INTO public.inventory_items (sku, name, unit_id) VALUES ('KBL-005', 'kabel utp', '${UNIT_ID}');`
      )
    ).rejects.toThrow(/uq_inventory_items_name_norm/);
  });
});
