import { afterEach, describe, expect, it, vi } from "vitest";
import handler from "../../api/chat.js";

type Handler = typeof handler;

function mockRes() {
  const res = {
    statusCode: 0,
    body: {} as Record<string, unknown>,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: Record<string, unknown>) {
      res.body = body;
    },
  };
  return res;
}

function mockReq(overrides: Record<string, unknown> = {}) {
  return {
    method: "POST",
    headers: { authorization: "Bearer token-user-tes" },
    body: { messages: [{ role: "user", content: "Halo" }] },
    ...overrides,
  } as unknown as Parameters<Handler>[0];
}

describe("POST /api/chat", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("tanpa NVIDIA_API_KEY: 503 dengan pesan jelas, bukan crash", async () => {
    delete process.env.NVIDIA_API_KEY;
    const req = mockReq();
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(503);
    expect(String(res.body.error)).toContain("NVIDIA_API_KEY");
  });

  it("metode bukan POST ditolak", async () => {
    process.env.NVIDIA_API_KEY = "kunci-tes";
    const req = mockReq({ method: "GET" });
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(405);
  });

  it("tanpa token login: 401", async () => {
    process.env.NVIDIA_API_KEY = "kunci-tes";
    const req = mockReq({ headers: {} });
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(401);
    expect(String(res.body.error)).toContain("login");
  });

  it("body tanpa pesan: 400", async () => {
    process.env.NVIDIA_API_KEY = "kunci-tes";
    const req = mockReq({ body: {} });
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(400);
  });

  it("laporan excel: file diteruskan di respons 200", async () => {
    process.env.NVIDIA_API_KEY = "kunci-tes";
    process.env.VITE_SUPABASE_URL = "https://tes.supabase.co";
    process.env.VITE_SUPABASE_ANON_KEY = "anon-tes";
    const ledgerRows = [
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
    ];
    const nimResponses = [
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("integrate.api.nvidia.com")) {
          const next = nimResponses.shift();
          return new Response(JSON.stringify(next), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        let data: unknown = [];
        if (url.includes("/rest/v1/inventory_ledger")) data = ledgerRows;
        else if (url.includes("/rest/v1/inventory_transaction_items"))
          data = [
            { transaction_id: "t1", item_id: "i1", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
            { transaction_id: "t2", item_id: "i2", gerai: "SiCepat Ekspres Bekasi Selatan LM" },
          ];
        else if (url.includes("/rest/v1/requests"))
          data = [{ request_number: "REQ-2026-000001", ticket_no: "A2610231463" }];
        return new Response(JSON.stringify(data), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      })
    );
    const req = mockReq({
      body: {
        messages: [
          { role: "user", content: "Buatkan laporan Excel barang keluar tanggal 8 Desember 2026" },
        ],
      },
    });
    const res = mockRes();
    await handler(req, res as unknown as Parameters<Handler>[1]);
    expect(res.statusCode).toBe(200);
    const body = res.body as {
      reply: string;
      file: { nama_file: string; baris: { Barang: string }[] };
    };
    expect(body.reply).toContain("silakan unduh");
    expect(body.file.nama_file).toContain("2026-12-08");
    expect(body.file.baris).toHaveLength(2);
    expect(body.file.baris[0].Barang).toBe("Speaker PC");
  });
});
