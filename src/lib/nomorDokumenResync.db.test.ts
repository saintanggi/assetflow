// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Regresi 23 Des 2026: upload 41 permintaan gagal SEMUA dengan
 * duplicate key "requests_request_number_key" / "inventory_transactions_doc_number_key".
 *
 * Akar masalah: koreksi data manual memasukkan request_number/doc_number
 * eksplisit melampaui sequence/counter (REQ s.d. 001163 saat sequence 1145;
 * OUT s.d. 001282 saat counter 1276). Generator berikutnya menghasilkan nomor
 * yang sudah dipakai -> tabrakan; kegagalan ship me-rollback kenaikan counter
 * sehingga nomor yang sama dicoba terus.
 *
 * Tes ini meniru keadaan itu, menerapkan migrasi perbaikan ASLI, lalu
 * memasukkan batch 41 permintaan + 41 transaksi OUT: semuanya harus berhasil
 * dengan nomor unik.
 */

const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261223000001_resync_nomor_dokumen.sql",
    import.meta.url
  ),
  "utf8"
);

let db: PGlite;

describe("resync nomor dokumen — batch upload 41 permintaan (PostgreSQL/PGlite)", () => {
  beforeAll(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE public.requests(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        request_number text UNIQUE,
        ticket_no text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.inventory_transactions(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        doc_number text UNIQUE,
        type text NOT NULL
      );
      CREATE TABLE public.stock_counts(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        doc_number text UNIQUE
      );
      CREATE TABLE public.purchase_orders(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        po_number text UNIQUE
      );
      CREATE TABLE public.doc_counters(
        prefix text NOT NULL,
        year integer NOT NULL,
        last_number integer NOT NULL DEFAULT 0,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (prefix, year)
      );
      CREATE SEQUENCE public.request_number_seq START 1;

      -- Generator LAMA (persis migrasi awal).
      CREATE OR REPLACE FUNCTION public.next_request_number()
      RETURNS text LANGUAGE plpgsql AS $fn$
      DECLARE v_year text := to_char(now(), 'YYYY'); v_n bigint;
      BEGIN
        v_n := nextval('public.request_number_seq');
        RETURN 'REQ-' || v_year || '-' || lpad(v_n::text, 6, '0');
      END $fn$;
      CREATE OR REPLACE FUNCTION public.requests_set_number()
      RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.request_number IS NULL OR NEW.request_number = '' THEN
          NEW.request_number := public.next_request_number();
        END IF;
        NEW.updated_at := now();
        RETURN NEW;
      END $fn$;
      CREATE TRIGGER trg_requests_set_number
        BEFORE INSERT OR UPDATE ON public.requests
        FOR EACH ROW EXECUTE FUNCTION public.requests_set_number();

      CREATE OR REPLACE FUNCTION public.next_doc_number(p_prefix text)
      RETURNS text LANGUAGE plpgsql AS $fn$
      DECLARE v_year int := EXTRACT(YEAR FROM now())::int; v_n int;
      BEGIN
        INSERT INTO public.doc_counters (prefix, year, last_number)
        VALUES (p_prefix, v_year, 0) ON CONFLICT DO NOTHING;
        UPDATE public.doc_counters SET last_number = last_number + 1
         WHERE prefix = p_prefix AND year = v_year
        RETURNING last_number INTO v_n;
        RETURN p_prefix || '-' || v_year::text || '-' || lpad(v_n::text, 6, '0');
      END $fn$;
      CREATE OR REPLACE FUNCTION public.set_doc_number()
      RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN
        IF NEW.doc_number IS NULL OR btrim(NEW.doc_number) = '' THEN
          NEW.doc_number := public.next_doc_number(
            CASE NEW.type WHEN 'out' THEN 'OUT' WHEN 'in' THEN 'IN' ELSE 'TXN' END);
        END IF;
        RETURN NEW;
      END $fn$;
      CREATE TRIGGER trg_txn_doc_number
        BEFORE INSERT ON public.inventory_transactions
        FOR EACH ROW EXECUTE FUNCTION public.set_doc_number();

      -- Keadaan produksi 23 Des: nomor manual melampaui sequence/counter.
      SELECT setval('public.request_number_seq', 1145, true);
      INSERT INTO public.requests(request_number, ticket_no)
      SELECT 'REQ-' || to_char(now(),'YYYY') || '-' || lpad(g::text,6,'0'), 'MANUAL-' || g
      FROM generate_series(1146, 1163) g;
      INSERT INTO public.doc_counters(prefix, year, last_number)
      VALUES ('OUT', EXTRACT(YEAR FROM now())::int, 1276);
      INSERT INTO public.inventory_transactions(doc_number, type)
      SELECT 'OUT-' || to_char(now(),'YYYY') || '-' || lpad(g::text,6,'0'), 'out'
      FROM generate_series(1277, 1282) g;
    `);
  });

  afterAll(async () => {
    await db.close();
  });

  it("REPRODUKSI: sebelum perbaikan, insert permintaan + transaksi OUT bertabrakan", async () => {
    await expect(
      db.query(`INSERT INTO public.requests(ticket_no) VALUES ('A2612171472')`)
    ).rejects.toThrow(/duplicate key|unique/i);
    await expect(
      db.query(`INSERT INTO public.inventory_transactions(type) VALUES ('out')`)
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it("sesudah migrasi: batch 41 permintaan + 41 transaksi OUT semua berhasil, nomor unik", async () => {
    await db.exec(migration);
    for (let i = 1; i <= 41; i++) {
      await db.query(`INSERT INTO public.requests(ticket_no) VALUES ($1)`, [
        `BATCH-${i}`,
      ]);
      await db.query(`INSERT INTO public.inventory_transactions(type) VALUES ('out')`);
    }
    const req = await db.query<{ n: string; u: string }>(
      `SELECT count(*)::text n, count(DISTINCT request_number)::text u
       FROM public.requests WHERE ticket_no LIKE 'BATCH-%'`
    );
    expect(Number(req.rows[0].n)).toBe(41);
    expect(Number(req.rows[0].u)).toBe(41);
    const txn = await db.query<{ n: string; u: string }>(
      `SELECT count(*)::text n, count(DISTINCT doc_number)::text u
       FROM public.inventory_transactions WHERE doc_number LIKE 'OUT-%'`
    );
    // 6 manual + 41 batch
    expect(Number(txn.rows[0].n)).toBe(47);
    expect(Number(txn.rows[0].u)).toBe(47);
  });

  it("generator tetap aman bila nomor manual melampaui lagi sesudah migrasi", async () => {
    const year = new Date().getFullYear();
    await db.query(
      `INSERT INTO public.requests(request_number, ticket_no) VALUES ($1, 'MANUAL-LAGI')`,
      [`REQ-${year}-009999`]
    );
    // Paksa sequence mundur ke bawah nomor manual itu.
    await db.query(`SELECT setval('public.request_number_seq', 9998, true)`);
    const r = await db.query<{ request_number: string }>(
      `INSERT INTO public.requests(ticket_no) VALUES ('SESUDAH-MANUAL')
       RETURNING request_number`
    );
    expect(r.rows[0].request_number).toBe(`REQ-${year}-010000`);
  });
});
