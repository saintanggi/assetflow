import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  AI_TOOLS,
  SYSTEM_PROMPT,
  cleanReply,
  pisahkanLampiran,
  runAgentChat,
  toolBarangKeluar,
  toolBuatLaporanExcel,
  toolCariStok,
  toolLaporanBulanan,
} from "./aiAgent.js";

// ---------------------------------------------------------------------------
// Mock client Supabase: query builder chainable yang mengembalikan data kaleng
// per tabel, dan mencatat semua method yang dipanggil (untuk membuktikan
// hanya SELECT yang dipakai — tidak ada insert/update/delete/rpc).
// ---------------------------------------------------------------------------

interface MockResult {
  data: unknown[] | null;
  error: { message: string } | null;
  count?: number | null;
}

function makeQueryMock(result: MockResult, calls: string[]) {
  const target = function () {} as unknown as Record<string, unknown>;
  const proxy = new Proxy(target, {
    get(_t, prop) {
      if (prop === "then") {
        return (resolve: (v: unknown) => void) => resolve(result);
      }
      if (prop === "catch" || prop === "finally") return undefined;
      return (..._args: unknown[]) => {
        calls.push(String(prop));
        return proxy;
      };
    },
    apply() {
      return proxy;
    },
  });
  return proxy;
}

function mockDb(tables: Record<string, MockResult>, calls: string[]) {
  return {
    from: (table: string) => {
      calls.push(`from:${table}`);
      return makeQueryMock(tables[table] ?? { data: [], error: null }, calls);
    },
  } as unknown as SupabaseClient;
}

const SELECT_METHODS = new Set([
  "from",
  "select",
  "eq",
  "ilike",
  "gte",
  "lt",
  "lte",
  "order",
  "limit",
  "range",
  "in",
]);

function assertSelectOnly(calls: string[]) {
  const methods = calls.map((c) => (c.startsWith("from:") ? "from" : c));
  for (const m of methods) {
    expect(SELECT_METHODS.has(m), `method tidak diduga: ${m}`).toBe(true);
  }
  expect(calls.join(" ")).not.toMatch(/insert|update|delete|upsert|\brpc\b/);
}

describe("prompt & definisi tool", () => {
  it("system prompt melarang mengarang angka", () => {
    expect(SYSTEM_PROMPT).toContain("mengarang angka");
    expect(SYSTEM_PROMPT).toContain("Bahasa Indonesia");
  });

  it("system prompt membedakan nama barang dan gerai, dan melarang markdown", () => {
    expect(SYSTEM_PROMPT).toContain("BUKAN gerai");
    expect(SYSTEM_PROMPT).toContain("Regency");
    expect(SYSTEM_PROMPT).toContain("markdown");
  });

  it("empat tool terdefinisi dengan nama yang benar", () => {
    expect(AI_TOOLS.map((t) => t.function.name).sort()).toEqual([
      "barang_keluar",
      "buat_laporan_excel",
      "cari_stok",
      "laporan_bulanan",
    ]);
  });
});

describe("toolCariStok", () => {
  const tables = {
    inventory_items: {
      data: [
        { id: "i1", sku: "SPK-001", name: "Speaker PC", min_stock: 5 },
        { id: "i2", sku: "KIP-004", name: "Kipas Angin Wall 18\" Regency", min_stock: 4 },
        { id: "i3", sku: "HDD-003", name: "Hardisk 4 TB", min_stock: 2 },
      ],
      error: null,
    },
    inventory_balances: {
      data: [
        { item_id: "i1", qty: 201, locations: { code: "STOK-BARU" } },
        { item_id: "i1", qty: 10, locations: { code: "STOK-RETUR" } },
        { item_id: "i2", qty: 2, locations: { code: "STOK-BARU" } },
        { item_id: "i3", qty: 0, locations: { code: "STOK-BARU" } },
      ],
      error: null,
    },
  };

  it("memetakan stok per kondisi + status AMAN/KRITIS/HABIS", async () => {
    const calls: string[] = [];
    const out = await toolCariStok(mockDb(tables, calls), { nama_barang: "speaker" });
    const parsed = JSON.parse(out) as {
      hasil: { nama: string; stok_baru: number; stok_retur: number; total: number; status: string }[];
    };
    const speaker = parsed.hasil[0];
    expect(speaker.nama).toBe("Speaker PC");
    expect(speaker.stok_baru).toBe(201);
    expect(speaker.stok_retur).toBe(10);
    expect(speaker.total).toBe(211);
    expect(speaker.status).toBe("AMAN");
    expect(parsed.hasil[1].status).toBe("KRITIS"); // 2 < buffer 4
    expect(parsed.hasil[2].status).toBe("HABIS"); // 0, buffer 2
    assertSelectOnly(calls);
  });

  it("barang tidak ditemukan dikembalikan sebagai pesan, bukan crash", async () => {
    const calls: string[] = [];
    const out = await toolCariStok(
      mockDb({ inventory_items: { data: [], error: null } }, calls),
      { nama_barang: "barang khayalan" }
    );
    expect(out).toContain("Tidak ditemukan");
    assertSelectOnly(calls);
  });
});

describe("toolBarangKeluar", () => {
  const tables = {
    inventory_ledger: {
      data: [
        {
          item_id: "i1",
          qty_change: -2,
          transaction_id: "t1",
          inventory_transactions: {
            doc_number: "OUT-2026-000851",
            transaction_date: "2026-12-08",
            type: "out",
            reference: "REQ-KIRIM/REQ-2026-000001",
          },
          inventory_items: { sku: "SPK-001", name: "Speaker PC" },
        },
        {
          item_id: "i2",
          qty_change: -1,
          transaction_id: "t2",
          inventory_transactions: {
            doc_number: "OUT-2026-000852",
            transaction_date: "2026-12-08",
            type: "out",
            reference: null,
          },
          inventory_items: { sku: "KIP-004", name: "Kipas Angin Wall 18\" Regency" },
        },
      ],
      error: null,
    },
    inventory_transaction_items: {
      data: [
        { transaction_id: "t1", item_id: "i1", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
        { transaction_id: "t2", item_id: "i2", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
      ],
      error: null,
    },
    requests: {
      data: [{ request_number: "REQ-2026-000001", ticket_no: "A2610231463" }],
      error: null,
    },
  };

  it("mengembalikan baris + total qty + tiket dan gerai", async () => {
    const calls: string[] = [];
    const out = await toolBarangKeluar(mockDb(tables, calls), {
      tanggal_mulai: "2026-12-08",
      tanggal_selesai: "2026-12-08",
    });
    const parsed = JSON.parse(out) as {
      total_baris: number;
      total_qty_keluar: number;
      baris: { tiket: string; gerai: string; qty: number }[];
    };
    expect(parsed.total_baris).toBe(2);
    expect(parsed.total_qty_keluar).toBe(3);
    expect(parsed.baris[0].tiket).toBe("A2610231463");
    expect(parsed.baris[0].gerai).toBe("SiCepat Ekspres Bekasi Selatan LM");
    assertSelectOnly(calls);
  });

  it("tanpa tanggal memakai hari kemarin", async () => {
    const calls: string[] = [];
    const out = await toolBarangKeluar(mockDb(tables, calls), { todayId: "2026-12-09" });
    const parsed = JSON.parse(out) as { rentang: string };
    expect(parsed.rentang).toBe("2026-12-08 s.d. 2026-12-08");
  });

  it("tanggal tidak valid dikembalikan sebagai pesan", async () => {
    const calls: string[] = [];
    const out = await toolBarangKeluar(mockDb(tables, calls), {
      tanggal_mulai: "08-12-2026",
      tanggal_selesai: "2026-12-08",
    });
    expect(out).toContain("Tanggal tidak valid");
  });

  it("nama_barang menyaring ke barang yang cocok saja", async () => {
    const calls: string[] = [];
    const out = await toolBarangKeluar(mockDb(tables, calls), {
      tanggal_mulai: "2026-12-08",
      tanggal_selesai: "2026-12-08",
      nama_barang: "kipas regency",
    });
    const parsed = JSON.parse(out) as {
      total_baris: number;
      total_qty_keluar: number;
      baris: { barang: string }[];
    };
    expect(parsed.total_baris).toBe(1);
    expect(parsed.total_qty_keluar).toBe(1);
    expect(parsed.baris[0].barang).toBe('Kipas Angin Wall 18" Regency');
    assertSelectOnly(calls);
  });

  it("nama_barang salah eja mengembalikan saran nama yang mirip", async () => {
    const calls: string[] = [];
    const tablesDenganKatalog = {
      ...tables,
      inventory_items: {
        data: [
          { name: 'Kipas Angin Wall 18" Regency' },
          { name: 'Kipas Angin Wall 18" Sekai HWN 1858' },
          { name: "Speaker PC" },
        ],
        error: null,
      },
    };
    const out = await toolBarangKeluar(mockDb(tablesDenganKatalog, calls), {
      tanggal_mulai: "2026-12-08",
      tanggal_selesai: "2026-12-08",
      nama_barang: "kipas regensi",
    });
    const parsed = JSON.parse(out) as { total_baris: number; saran_nama_barang: string[] };
    expect(parsed.total_baris).toBe(0);
    expect(parsed.saran_nama_barang).toContain('Kipas Angin Wall 18" Regency');
    expect(parsed.saran_nama_barang).not.toContain("Speaker PC");
    assertSelectOnly(calls);
  });

  it("gerai yang bukan gerai mengembalikan daftar gerai yang benar-benar kirim", async () => {
    const calls: string[] = [];
    const out = await toolBarangKeluar(mockDb(tables, calls), {
      tanggal_mulai: "2026-12-08",
      tanggal_selesai: "2026-12-08",
      gerai: "Regency",
    });
    const parsed = JSON.parse(out) as { total_baris: number; gerai_tersedia: string[] };
    expect(parsed.total_baris).toBe(0);
    expect(parsed.gerai_tersedia).toContain("SiCepat Ekspres Bekasi Selatan LM");
    assertSelectOnly(calls);
  });
});

describe("toolBuatLaporanExcel", () => {
  const tables = {
    inventory_ledger: {
      data: [
        {
          item_id: "i1",
          qty_change: -2,
          transaction_id: "t1",
          inventory_transactions: {
            doc_number: "OUT-2026-000851",
            transaction_date: "2026-12-08",
            type: "out",
            reference: "REQ-KIRIM/REQ-2026-000001",
          },
          inventory_items: { sku: "SPK-001", name: "Speaker PC" },
        },
        {
          item_id: "i2",
          qty_change: -1,
          transaction_id: "t2",
          inventory_transactions: {
            doc_number: "OUT-2026-000852",
            transaction_date: "2026-12-08",
            type: "out",
            reference: null,
          },
          inventory_items: { sku: "KIP-004", name: "Kipas Angin Wall 18\" Regency" },
        },
      ],
      error: null,
    },
    inventory_transaction_items: {
      data: [
        { transaction_id: "t1", item_id: "i1", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
        { transaction_id: "t2", item_id: "i2", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
      ],
      error: null,
    },
    requests: {
      data: [{ request_number: "REQ-2026-000001", ticket_no: "A2610231463" }],
      error: null,
    },
  };

  it("mengembalikan lampiran Excel dengan header Indonesia + total yang benar", async () => {
    const calls: string[] = [];
    const out = await toolBuatLaporanExcel(mockDb(tables, calls), {
      tanggal_mulai: "2026-12-08",
      tanggal_selesai: "2026-12-08",
    });
    const parsed = JSON.parse(out) as {
      jenis: string;
      total_baris: number;
      total_qty_keluar: number;
      ringkasan_baris: { barang: string }[];
      lampiran_excel: {
        nama_file: string;
        baris: Record<string, string | number>[];
      };
    };
    expect(parsed.jenis).toBe("laporan_excel");
    expect(parsed.total_baris).toBe(2);
    expect(parsed.total_qty_keluar).toBe(3);
    expect(parsed.ringkasan_baris).toHaveLength(2);
    expect(parsed.lampiran_excel.nama_file).toContain("2026-12-08");
    expect(parsed.lampiran_excel.nama_file.endsWith(".xlsx")).toBe(true);
    const row = parsed.lampiran_excel.baris[0];
    expect(Object.keys(row)).toEqual(["Tanggal", "Tiket", "Dokumen", "Barang", "SKU", "Qty", "Gerai"]);
    expect(row.Barang).toBe("Speaker PC");
    expect(row.Qty).toBe(2);
    expect(row.Tiket).toBe("A2610231463");
    assertSelectOnly(calls);
  });

  it("nama_barang ikut ke filter dan ke nama file", async () => {
    const calls: string[] = [];
    const out = await toolBuatLaporanExcel(mockDb(tables, calls), {
      tanggal_mulai: "2026-12-08",
      tanggal_selesai: "2026-12-08",
      nama_barang: "kipas regency",
    });
    const parsed = JSON.parse(out) as {
      total_baris: number;
      lampiran_excel: { nama_file: string; baris: { Barang: string }[] };
    };
    expect(parsed.total_baris).toBe(1);
    expect(parsed.lampiran_excel.baris[0].Barang).toBe('Kipas Angin Wall 18" Regency');
    expect(parsed.lampiran_excel.nama_file).toContain("kipas-regency");
  });

  it("0 baris tidak membawa lampiran, tapi membawa saran nama", async () => {
    const calls: string[] = [];
    const tablesDenganKatalog = {
      ...tables,
      inventory_items: {
        data: [
          { name: 'Kipas Angin Wall 18" Regency' },
          { name: 'Kipas Angin Wall 18" Sekai HWN 1858' },
        ],
        error: null,
      },
    };
    const out = await toolBuatLaporanExcel(mockDb(tablesDenganKatalog, calls), {
      tanggal_mulai: "2026-12-08",
      tanggal_selesai: "2026-12-08",
      nama_barang: "kipas regensi",
    });
    const parsed = JSON.parse(out) as {
      total_baris: number;
      lampiran_excel?: unknown;
      saran_nama_barang: string[];
    };
    expect(parsed.total_baris).toBe(0);
    expect(parsed.lampiran_excel).toBeUndefined();
    expect(parsed.saran_nama_barang).toContain('Kipas Angin Wall 18" Regency');
  });
});

describe("pisahkanLampiran", () => {
  it("baris Excel dikeluarkan dari isi tool, file diteruskan terpisah", () => {
    const toolResult = JSON.stringify({
      jenis: "laporan_excel",
      total_baris: 2,
      lampiran_excel: {
        nama_file: "laporan-barang-keluar-2026-12-08.xlsx",
        baris: [{ Tanggal: "2026-12-08", Barang: "Speaker PC", Qty: 2 }],
      },
    });
    const { content, file } = pisahkanLampiran(toolResult);
    expect(file?.nama_file).toBe("laporan-barang-keluar-2026-12-08.xlsx");
    expect(file?.baris).toHaveLength(1);
    expect(content).not.toContain("lampiran_excel");
    expect(content).not.toContain("Speaker PC");
    expect(content).toContain("file_siap");
  });

  it("hasil tanpa lampiran dan teks biasa dilewatkan apa adanya", () => {
    expect(pisahkanLampiran('{"total_baris":2}').file).toBeUndefined();
    expect(pisahkanLampiran("bukan json").content).toBe("bukan json");
  });
});

describe("toolLaporanBulanan", () => {
  const tables = {
    inventory_transactions: {
      data: [
        { id: "t1", type: "in" },
        { id: "t2", type: "out" },
        { id: "t3", type: "out" },
      ],
      error: null,
    },
    inventory_ledger: {
      data: [
        { transaction_id: "t1", item_id: "i1", qty_change: 100 },
        { transaction_id: "t2", item_id: "i1", qty_change: -30 },
        { transaction_id: "t3", item_id: "i2", qty_change: -20 },
      ],
      error: null,
    },
    inventory_items: {
      data: [
        { id: "i1", sku: "SPK-001", name: "Speaker PC" },
        { id: "i2", sku: "KIP-004", name: "Kipas Angin Wall 18\" Regency" },
      ],
      error: null,
    },
    requests: { data: [], error: null, count: 7 },
  };

  it("menjumlah masuk/keluar, tiket selesai, dan 5 terbanyak keluar", async () => {
    const calls: string[] = [];
    const out = await toolLaporanBulanan(mockDb(tables, calls), { bulan: "2026-11" });
    const parsed = JSON.parse(out) as {
      barang_masuk: number;
      barang_keluar: number;
      tiket_selesai: number;
      barang_keluar_terbanyak: { barang: string; qty: number }[];
    };
    expect(parsed.barang_masuk).toBe(100);
    expect(parsed.barang_keluar).toBe(50);
    expect(parsed.tiket_selesai).toBe(7);
    expect(parsed.barang_keluar_terbanyak[0]).toEqual({
      barang: "Speaker PC",
      sku: "SPK-001",
      qty: 30,
    });
    assertSelectOnly(calls);
  });

  it("bulan tidak valid dikembalikan sebagai pesan", async () => {
    const calls: string[] = [];
    const out = await toolLaporanBulanan(mockDb(tables, calls), { bulan: "November 2026" });
    expect(out).toContain("Bulan tidak valid");
  });
});

describe("runAgentChat", () => {
  const db = mockDb({}, []);

  it("tanpa NVIDIA_API_KEY mengembalikan pesan jelas, bukan crash", async () => {
    const { reply } = await runAgentChat({
      messages: [{ role: "user", content: "Stok Speaker PC berapa?" }],
      db,
      apiKey: undefined,
    });
    expect(reply).toContain("belum dipasang");
  });

  it("jawaban langsung tanpa tool dikembalikan apa adanya", async () => {
    const seen: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: { body: string }) => {
      seen.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: "assistant", content: "Halo, ada yang bisa dibantu?" } }],
        }),
      };
    });
    const { reply } = await runAgentChat({
      messages: [{ role: "user", content: "Halo" }],
      db,
      apiKey: "kunci-tes",
      fetchImpl,
      todayId: "2026-12-09",
    });
    expect(reply).toBe("Halo, ada yang bisa dibantu?");
    const body = seen[0] as { messages: { role: string; content: string }[] };
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[0].content).toContain("2026-12-09");
    expect(body.messages[1]).toEqual({ role: "user", content: "Halo" });
  });

  it("sisa **tebal** dari model dibersihkan sebelum sampai ke pengguna", async () => {
    expect(cleanReply("Total **9 unit** ke **6 gerai**")).toBe("Total 9 unit ke 6 gerai");
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { role: "assistant", content: "Stok **Speaker PC** ada **201** unit." } }],
      }),
    }));
    const { reply } = await runAgentChat({
      messages: [{ role: "user", content: "Stok Speaker PC berapa?" }],
      db,
      apiKey: "kunci-tes",
      fetchImpl,
      todayId: "2026-12-09",
    });
    expect(reply).toBe("Stok Speaker PC ada 201 unit.");
  });

  it("tool_call cari_stok dijalankan lalu jawaban akhir dipakai", async () => {
    const calls: string[] = [];
    const dbWithStock = mockDb(
      {
        inventory_items: {
          data: [{ id: "i1", sku: "SPK-001", name: "Speaker PC", min_stock: 5 }],
          error: null,
        },
        inventory_balances: {
          data: [{ item_id: "i1", qty: 201, locations: { code: "STOK-BARU" } }],
          error: null,
        },
      },
      calls
    );
    const responses = [
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "cari_stok", arguments: '{"nama_barang":"Speaker PC"}' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: "Stok Speaker PC: 201 unit Baru, status AMAN.",
            },
          },
        ],
      },
    ];
    const fetchImpl = vi.fn(async () => {
      const next = responses.shift();
      return { ok: true, status: 200, json: async () => next };
    });
    const { reply } = await runAgentChat({
      messages: [{ role: "user", content: "Stok Speaker PC berapa?" }],
      db: dbWithStock,
      apiKey: "kunci-tes",
      fetchImpl,
      todayId: "2026-12-09",
    });
    expect(reply).toContain("201 unit Baru");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(calls.join(" ")).toContain("from:inventory_items");
    assertSelectOnly(calls);
  });

  it("tool_call buat_laporan_excel: file diteruskan, baris tidak masuk konteks model", async () => {
    const calls: string[] = [];
    const dbKeluar = mockDb(
      {
        inventory_ledger: {
          data: [
            {
              item_id: "i1",
              qty_change: -2,
              transaction_id: "t1",
              inventory_transactions: {
                doc_number: "OUT-2026-000851",
                transaction_date: "2026-12-08",
                type: "out",
                reference: "REQ-KIRIM/REQ-2026-000001",
              },
              inventory_items: { sku: "SPK-001", name: "Speaker PC" },
            },
            {
              item_id: "i2",
              qty_change: -1,
              transaction_id: "t2",
              inventory_transactions: {
                doc_number: "OUT-2026-000852",
                transaction_date: "2026-12-08",
                type: "out",
                reference: null,
              },
              inventory_items: { sku: "KIP-004", name: "Kipas Angin Wall 18\" Regency" },
            },
          ],
          error: null,
        },
        inventory_transaction_items: {
          data: [
            { transaction_id: "t1", item_id: "i1", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
            { transaction_id: "t2", item_id: "i2", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
          ],
          error: null,
        },
        requests: {
          data: [{ request_number: "REQ-2026-000001", ticket_no: "A2610231463" }],
          error: null,
        },
      },
      calls
    );
    const responses = [
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: {
                    name: "buat_laporan_excel",
                    arguments:
                      '{"tanggal_mulai":"2026-12-08","tanggal_selesai":"2026-12-08"}',
                  },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: "Laporannya sudah siap, silakan unduh lewat tombol di bawah.",
            },
          },
        ],
      },
    ];
    const seen: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: { body: string }) => {
      seen.push(JSON.parse(init.body));
      const next = responses.shift();
      return { ok: true, status: 200, json: async () => next };
    });
    const { reply, file } = await runAgentChat({
      messages: [{ role: "user", content: "Buatkan laporan Excel barang keluar kemarin" }],
      db: dbKeluar,
      apiKey: "kunci-tes",
      fetchImpl,
      todayId: "2026-12-09",
    });
    expect(reply).toContain("silakan unduh");
    expect(file?.nama_file).toContain("2026-12-08");
    expect(file?.baris).toHaveLength(2);
    expect(file?.baris[0].Barang).toBe("Speaker PC");
    // Pesan tool yang dikirim ke model pada ronde 2 sudah dirampingkan:
    // berisi ringkasan + kabar file siap, tanpa lampiran Excel (baris
    // lengkap berkunci header Indonesia seperti "Tanggal" ikut terbuang).
    const body2 = seen[1] as { messages: { role: string; content: string }[] };
    const toolMsg = body2.messages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("file_siap");
    expect(toolMsg?.content).not.toContain("lampiran_excel");
    expect(toolMsg?.content).not.toContain('"Tanggal"');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    assertSelectOnly(calls);
  });

  it("rate limit NIM dikembalikan sebagai pesan ramah", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 429, json: async () => ({}) }));
    const { reply } = await runAgentChat({
      messages: [{ role: "user", content: "Halo" }],
      db,
      apiKey: "kunci-tes",
      fetchImpl,
      todayId: "2026-12-09",
    });
    expect(reply).toContain("Kredit AI habis");
  });
});
