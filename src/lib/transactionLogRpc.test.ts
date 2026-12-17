import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildTransactionLogRpcArgs,
  classifyJenisStok,
  displayResi,
  fetchTransactionDetailRows,
  fetchTransactionLog,
  mapLedgerRowToLogRow,
  mapTransactionLogRpcRow,
} from "./transactionLogRpc";

/** Stub query builder ala supabase-js: chainable + thenable (factory, bukan class). */
function makeQuery(result: { data: unknown[] | null; error: { message: string } | null }) {
  const q = {
    select() { return q; },
    eq() { return q; },
    in() { return q; },
    order() { return q; },
    range() { return q; },
    // Stub ini SENGAJA thenable supaya meniru PostgrestFilterBuilder supabase-js.
    // eslint-disable-next-line unicorn/no-thenable
    then(
      resolve: (v: { data: unknown[] | null; error: { message: string } | null }) => void,
      reject?: (e: unknown) => void
    ) {
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return q;
}

const makeClient = (tables: Record<string, unknown[]>, rpcImpl?: (...args: unknown[]) => Promise<unknown>) =>
  ({
    rpc: vi.fn(rpcImpl ?? (async () => ({ data: null, error: null }))),
    from: (table: string) => makeQuery({ data: (tables[table] ?? []) as unknown[], error: null }),
  }) as unknown as SupabaseClient;

const filters = {
  dateFrom: "2026-12-01",
  dateTo: "2026-12-09",
  jenis: "in" as const,
  jenisStok: "baru" as const,
  search: "kipas",
};

describe("buildTransactionLogRpcArgs", () => {
  it("meneruskan filter + halaman 1-based + p_export=false", () => {
    expect(buildTransactionLogRpcArgs(filters, 2, 50)).toEqual({
      p_date_from: "2026-12-01",
      p_date_to: "2026-12-09",
      p_jenis: "in",
      p_jenis_stok: "baru",
      p_search: "kipas",
      p_page: 2,
      p_page_size: 50,
      p_export: false,
    });
  });

  it("tanggal kosong jadi null, filter kosong jadi string kosong", () => {
    expect(
      buildTransactionLogRpcArgs({ dateFrom: "", dateTo: "", jenis: "", jenisStok: "", search: "" }, 1, 50, true)
    ).toEqual({
      p_date_from: null,
      p_date_to: null,
      p_jenis: "",
      p_jenis_stok: "",
      p_search: "",
      p_page: 1,
      p_page_size: 50,
      p_export: true,
    });
  });
});

describe("mapTransactionLogRpcRow", () => {
  it("memetakan semua field + koersi qty string numerik + corrected boolean", () => {
    const row = mapTransactionLogRpcRow({
      id: "1",
      transactionId: "tx-1",
      itemId: "it-1",
      qtyChange: "5",
      qtyAfter: "105",
      createdAt: "2026-12-09T10:00:00Z",
      txnDate: "2026-12-09",
      docNumber: "DOC-1",
      txnType: "out",
      reference: "REQ-KIRIM/REQ-1",
      ticket: "T-1",
      notes: "catatan",
      sku: "SKU-1",
      barcode: "123",
      itemName: "Kipas",
      resi: "R1",
      gerai: "Bekasi",
      suratJalanUrl: "https://x/sj.jpg",
      location: "Gudang — Rak Baru",
      locationCode: "BARU-A1",
      jenisStokLabel: "Baru",
      statusAset: "ASSET BARU",
      requestStatusAset: "ASSET BARU",
      corrected: true,
      userName: "Anggi",
    });
    expect(row.qtyChange).toBe(5);
    expect(row.qtyAfter).toBe(105);
    expect(row.corrected).toBe(true);
    expect(row.itemName).toBe("Kipas");
    expect(row.ticket).toBe("T-1");
  });

  it("null/undefined jadi string kosong, qty null jadi 0, corrected non-true jadi false", () => {
    const row = mapTransactionLogRpcRow({ id: "2", qtyChange: null, qtyAfter: undefined, corrected: "ya" });
    expect(row.qtyChange).toBe(0);
    expect(row.qtyAfter).toBe(0);
    expect(row.corrected).toBe(false);
    expect(row.itemName).toBe("");
    expect(row.userName).toBe("");
    expect(row.transactionId).toBe("");
  });

  it("qtyChange negatif dari string tetap negatif", () => {
    expect(mapTransactionLogRpcRow({ qtyChange: "-3" }).qtyChange).toBe(-3);
  });
});

describe("classifyJenisStok", () => {
  it("Retur/Unready/Baru dari kode lokasi (case-insensitive)", () => {
    expect(classifyJenisStok("rak-retur-1")?.label).toBe("Retur");
    expect(classifyJenisStok("UNREADY-A")?.label).toBe("Unready");
    expect(classifyJenisStok("gudang-baru")?.label).toBe("Baru");
    expect(classifyJenisStok("LAIN") ).toBeNull();
  });
});

describe("fetchTransactionLog", () => {
  it("memanggil rpc dengan argumen yang dibangun + memetakan hasil + total server", async () => {
    const client = makeClient({}, async () => ({
      data: {
        rows: [
          { id: "1", transactionId: "tx-1", qtyChange: "5", qtyAfter: "10", txnDate: "2026-12-09", itemName: "Kipas" },
          { id: "2", transactionId: "tx-2", qtyChange: "-2", qtyAfter: "8", txnDate: "2026-12-08", itemName: "CPU" },
        ],
        total_count: 123,
        total_in: "40",
        total_out: "17",
      },
      error: null,
    }));
    const res = await fetchTransactionLog(client, filters, 1, 50);
    expect((client.rpc as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([
      "get_transaction_log",
      buildTransactionLogRpcArgs(filters, 1, 50),
    ]);
    expect(res.rows).toHaveLength(2);
    expect(res.rows[0].qtyChange).toBe(5);
    expect(res.rows[1].qtyChange).toBe(-2);
    expect(res.totalCount).toBe(123);
    expect(res.totalIn).toBe(40);
    expect(res.totalOut).toBe(17);
    expect(res.exportTruncated).toBe(false);
  });

  it("flag export_truncated dari RPC diteruskan (S-20)", async () => {
    const client = makeClient({}, async () => ({
      data: { rows: [], total_count: 60_000, total_in: 0, total_out: 0, export_truncated: true },
      error: null,
    }));
    const res = await fetchTransactionLog(client, filters, 1, 50_000, true);
    expect(res.totalCount).toBe(60_000);
    expect(res.exportTruncated).toBe(true);
  });

  it("data rpc null → hasil kosong (bukan crash)", async () => {
    const res = await fetchTransactionLog(makeClient({}), { dateFrom: "", dateTo: "", jenis: "", jenisStok: "", search: "" }, 1, 50);
    expect(res).toEqual({ rows: [], totalCount: 0, totalIn: 0, totalOut: 0, exportTruncated: false });
  });

  it("error rpc dilempar sebagai Error", async () => {
    const client = makeClient({}, async () => ({ data: null, error: { message: "function tidak ada" } }));
    await expect(fetchTransactionLog(client, filters, 1, 50)).rejects.toThrow("function tidak ada");
  });
});

describe("mapLedgerRowToLogRow + fetchTransactionDetailRows", () => {
  const ledgerRow = {
    id: "led-1",
    item_id: "it-1",
    qty_change: 5,
    qty_after: 105,
    created_at: "2026-12-09T10:00:00Z",
    transaction_id: "tx-1",
    inventory_transactions: {
      doc_number: "DOC-1",
      transaction_date: "2026-12-09",
      type: "out",
      reference: "REQ-KIRIM/REQ-001",
      notes: "kirim",
      created_by: "user-1",
      surat_jalan_url: null,
    },
    inventory_items: { sku: "SKU-1", name: "Kipas Angin", barcode: "B-1" },
    locations: { code: "BARU-A1", name: "Rak Baru", warehouses: [{ name: "Gudang Utama" }] },
  };

  it("mapLedgerRowToLogRow memakai enrichment (resi/gerai/tiket/nama user)", () => {
    const row = mapLedgerRowToLogRow(ledgerRow as never, {
      itemDetail: new Map([["tx-1|it-1", { resi: "R-9", gerai: "Bekasi", statusAset: "ASSET BARU" }]]),
      ticketMap: new Map([["REQ-001", "TKT-77"]]),
      requestItemStatus: new Map([["REQ-001|it-1", "ASSET BARU"]]),
      userMap: new Map([["user-1", "Anggi Wibowo"]]),
    });
    expect(row.ticket).toBe("TKT-77");
    expect(row.resi).toBe("R-9");
    expect(row.gerai).toBe("Bekasi");
    expect(row.userName).toBe("Anggi Wibowo");
    expect(row.jenisStokLabel).toBe("Baru");
    expect(row.location).toBe("Gudang Utama — Rak Baru");
    expect(row.corrected).toBe(false);
  });

  it("corrected true bila reference KOREKSI-ADMIN/ atau notes mengandung koreksi jenis stok", () => {
    const base = { itemDetail: new Map(), ticketMap: new Map(), requestItemStatus: new Map(), userMap: new Map() };
    const r1 = mapLedgerRowToLogRow(
      { ...ledgerRow, inventory_transactions: { ...ledgerRow.inventory_transactions, reference: "KOREKSI-ADMIN/2026-1" } } as never,
      base
    );
    expect(r1.corrected).toBe(true);
    const r2 = mapLedgerRowToLogRow(
      { ...ledgerRow, inventory_transactions: { ...ledgerRow.inventory_transactions, notes: "Koreksi jenis stok ke retur" } } as never,
      base
    );
    expect(r2.corrected).toBe(true);
  });

  it("fetchTransactionDetailRows mengambil semua baris satu transaksi + enrichment", async () => {
    const client = makeClient({
      inventory_ledger: [ledgerRow],
      inventory_transaction_items: [
        { transaction_id: "tx-1", item_id: "it-1", resi: "R-9", gerai: "Bekasi", status_aset: "ASSET BARU" },
      ],
      requests: [
        {
          request_number: "REQ-001",
          ticket_no: "TKT-77",
          request_items: [{ item_id: "it-1", status_aset: "ASSET BARU" }],
        },
      ],
      profiles: [{ id: "user-1", full_name: "Anggi Wibowo" }],
      user_accounts: [],
    });
    const rows = await fetchTransactionDetailRows(client, "tx-1");
    expect(rows).toHaveLength(1);
    expect(rows[0].ticket).toBe("TKT-77");
    expect(rows[0].resi).toBe("R-9");
    expect(rows[0].userName).toBe("Anggi Wibowo");
    expect(rows[0].itemName).toBe("Kipas Angin");
  });

  it("transaksi tanpa baris → array kosong", async () => {
    const rows = await fetchTransactionDetailRows(makeClient({}), "tx-kosong");
    expect(rows).toEqual([]);
  });
});

describe("displayResi — kolom No Resi / No SJ", () => {
  it("resi ada → resi yang tampil, reference diabaikan", () => {
    expect(displayResi({ resi: "999007705313", reference: "SJ-123" })).toBe("999007705313");
    expect(
      displayResi({ resi: "999007705313\n999007705340", reference: "REQ-KIRIM/REQ-2026-000463" })
    ).toBe("999007705313\n999007705340");
  });

  it("resi kosong + No SJ di reference → SJ yang tampil", () => {
    expect(displayResi({ resi: "", reference: "SJ-C250394" })).toBe("SJ-C250394");
    expect(displayResi({ resi: "  ", reference: "  PO-3100012892  " })).toBe("PO-3100012892");
  });

  it("reference internal tidak bocor ke kolom", () => {
    expect(displayResi({ resi: "", reference: "REQ-KIRIM/REQ-2026-000463" })).toBe("");
    expect(displayResi({ resi: "", reference: "KOREKSI-ADMIN/2026-12-16" })).toBe("");
    expect(displayResi({ resi: "", reference: "req-kirim/REQ-2026-000463" })).toBe("");
  });

  it("keduanya kosong → kosong", () => {
    expect(displayResi({ resi: "", reference: "" })).toBe("");
    expect(displayResi({ resi: " ", reference: " " })).toBe("");
  });
});
