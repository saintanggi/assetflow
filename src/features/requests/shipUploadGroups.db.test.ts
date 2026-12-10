// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * T-1: upload dokumen harus atomik per grup tiket.
 *
 * Sebelum perbaikan, halaman Upload Dokumen memanggil ship_request_items
 * PER GRUP secara berurutan (satu transaksi per grup); bila grup ke-2 gagal,
 * grup ke-1 sudah commit (stok terpotong) lalu catch menghapus baris
 * permintaannya — transaksi OUT jadi yatim.
 *
 * Tes ini menjalankan file migrasi ASLI ship_upload_groups ke PGlite di atas
 * tiruan ship_request_items yang meniru aturan intinya (validasi qty terhadap
 * sisa, naikkan qty_shipped, catat transaksi OUT) lalu membuktikan:
 *  - gagal di grup ke-2 membatalkan SEMUA grup (grup ke-1 ikut rollback),
 *  - sukses mengirim semua grup sekaligus dan mengembalikan id transaksi
 *    tiap grup.
 */

const migration = readFileSync(
  new URL(
    "../../../supabase/migrations/20261210000006_ship_upload_groups.sql",
    import.meta.url
  ),
  "utf8"
);

const REQ = "00000000-0000-0000-0000-000000000001";
const LOC = "00000000-0000-0000-0000-0000000000aa";
const ITEM_A = "00000000-0000-0000-0000-000000000011";
const ITEM_B = "00000000-0000-0000-0000-000000000012";
const RI_A = "00000000-0000-0000-0000-000000000021";
const RI_B = "00000000-0000-0000-0000-000000000022";

let db: PGlite;

async function shipGroups(groups: unknown[]) {
  return db.query<{ ship_upload_groups: unknown }>(
    `SELECT public.ship_upload_groups($1::jsonb, true) AS ship_upload_groups`,
    [JSON.stringify(groups)]
  );
}

async function shippedOf(itemId: string): Promise<number> {
  const r = await db.query<{ qty_shipped: string }>(
    `SELECT qty_shipped FROM public.request_items WHERE id = $1`,
    [itemId]
  );
  return Number(r.rows[0]?.qty_shipped ?? 0);
}

async function txnCount(): Promise<number> {
  const r = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM public.inventory_transactions`
  );
  return Number(r.rows[0]?.n ?? 0);
}

function group(requestId: string, itemId: string, qty: number, key: string) {
  return {
    key,
    request_id: requestId,
    location_id: LOC,
    lines: [{ request_item_id: itemId, qty, resi: "" }],
    notes: `Upload dokumen pengiriman (${key})`,
  };
}

describe("ship_upload_groups — atomik per grup tiket (PostgreSQL/PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE ROLE authenticated;

      CREATE TABLE public.requests(
        id uuid PRIMARY KEY,
        request_number text,
        ticket_no text,
        request_date date,
        branch_name text,
        status text NOT NULL DEFAULT 'disetujui',
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.request_items(
        id uuid PRIMARY KEY,
        request_id uuid NOT NULL,
        item_id uuid,
        qty_requested numeric NOT NULL,
        qty_approved numeric,
        qty_shipped numeric NOT NULL DEFAULT 0,
        item_status text NOT NULL DEFAULT 'disetujui',
        status_aset text,
        resi text,
        updated_at timestamptz DEFAULT now()
      );
      CREATE TABLE public.inventory_transactions(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        type text,
        status text,
        transaction_date date,
        source_location_id uuid,
        notes text,
        reference text,
        created_by uuid,
        posted_at timestamptz
      );
      CREATE TABLE public.inventory_transaction_items(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        transaction_id uuid,
        item_id uuid,
        qty numeric,
        notes text,
        resi text,
        gerai text,
        status_aset text
      );

      -- Tiruan ship_request_items: aturan inti yang sama dengan aslinya
      -- (tolak qty melebihi sisa, naikkan qty_shipped, catat transaksi OUT).
      CREATE FUNCTION public.ship_request_items(
        p_request_id uuid,
        p_location_id uuid,
        p_lines jsonb,
        p_notes text DEFAULT NULL,
        p_allow_negative boolean DEFAULT false
      ) RETURNS uuid LANGUAGE plpgsql AS $$
      DECLARE
        v_txn_id uuid;
        v_line jsonb;
        v_ri_id uuid;
        v_qty numeric;
        v_approved numeric;
        v_shipped numeric;
        v_item_id uuid;
        v_status text;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM public.requests WHERE id = p_request_id AND status IN ('disetujui', 'disetujui_sebagian', 'diproses', 'selesai')) THEN
          RAISE EXCEPTION 'Permintaan tidak ditemukan';
        END IF;
        INSERT INTO public.inventory_transactions (type, status, transaction_date, source_location_id, notes, reference, posted_at)
        VALUES ('out', 'posted', CURRENT_DATE, p_location_id, p_notes, 'REQ-KIRIM/TES', now())
        RETURNING id INTO v_txn_id;
        FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
          v_ri_id := (v_line->>'request_item_id')::uuid;
          v_qty := (v_line->>'qty')::numeric;
          SELECT item_id, qty_approved, qty_shipped, item_status
            INTO v_item_id, v_approved, v_shipped, v_status
            FROM public.request_items WHERE id = v_ri_id AND request_id = p_request_id;
          IF v_item_id IS NULL THEN RAISE EXCEPTION 'Item permintaan tidak valid'; END IF;
          IF v_approved IS NULL THEN RAISE EXCEPTION 'Item belum di-approve (id %) ', v_ri_id; END IF;
          IF v_qty <= 0 OR v_qty > (v_approved - v_shipped) THEN
            RAISE EXCEPTION 'Qty kirim % melebihi sisa %', v_qty, (v_approved - v_shipped);
          END IF;
          UPDATE public.request_items
             SET qty_shipped = qty_shipped + v_qty,
                 item_status = CASE WHEN qty_shipped + v_qty >= qty_approved THEN 'terkirim' ELSE 'pending_sebagian' END
           WHERE id = v_ri_id;
          INSERT INTO public.inventory_transaction_items (transaction_id, item_id, qty)
          VALUES (v_txn_id, v_item_id, v_qty);
        END LOOP;
        RETURN v_txn_id;
      END;
      $$;
    `);
    // Migrasi ASLI yang diuji.
    await db.exec(migration);
    await db.exec(`
      INSERT INTO public.requests (id, request_number, ticket_no, request_date, branch_name, status)
      VALUES ('${REQ}', 'REQ-1', 'A2612050001', '2026-12-05', 'G', 'disetujui');
      INSERT INTO public.request_items (id, request_id, item_id, qty_requested, qty_approved, qty_shipped, item_status, status_aset)
      VALUES
        ('${RI_A}', '${REQ}', '${ITEM_A}', 5, 5, 0, 'disetujui', 'ASSET BARU'),
        ('${RI_B}', '${REQ}', '${ITEM_B}', 5, 5, 0, 'disetujui', 'ASSET RETUR');
    `);
  });

  afterAll(async () => {
    await db.close();
  });

  it("gagal di grup ke-2 membatalkan grup ke-1: tidak ada stok terpotong, tidak ada transaksi OUT", async () => {
    await expect(
      shipGroups([
        group(REQ, RI_A, 5, `${REQ}|STOK-BARU`),
        // Grup ke-2 minta 6 padahal sisa hanya 5 -> harus gagal.
        group(REQ, RI_B, 6, `${REQ}|STOK-RETUR`),
      ])
    ).rejects.toThrow(/melebihi sisa/);
    // Bukti atomik: grup ke-1 ikut rollback.
    expect(await shippedOf(RI_A)).toBe(0);
    expect(await shippedOf(RI_B)).toBe(0);
    expect(await txnCount()).toBe(0);
  });

  it("semua grup valid: kedua grup terkirim dan mengembalikan id transaksi tiap grup", async () => {
    const res = await shipGroups([
      group(REQ, RI_A, 5, `${REQ}|STOK-BARU`),
      group(REQ, RI_B, 3, `${REQ}|STOK-RETUR`),
    ]);
    const out = res.rows[0]?.ship_upload_groups as { key: string; request_id: string; transaction_id: string }[];
    expect(out).toHaveLength(2);
    expect(out.map((o) => o.key)).toEqual([`${REQ}|STOK-BARU`, `${REQ}|STOK-RETUR`]);
    expect(out[0].transaction_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(out[1].transaction_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(out[0].transaction_id).not.toBe(out[1].transaction_id);
    expect(await shippedOf(RI_A)).toBe(5);
    expect(await shippedOf(RI_B)).toBe(3);
    expect(await txnCount()).toBe(2);
  });

  it("daftar grup kosong ditolak sebelum menulis apa pun", async () => {
    await expect(shipGroups([])).rejects.toThrow(/daftar grup kirim kosong/);
    expect(await txnCount()).toBe(2); // tetap 2 dari tes sukses sebelumnya
  });
});
