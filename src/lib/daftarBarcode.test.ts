import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildDaftarBarcodeRows,
  fetchPairUnits,
  filterDaftarBarcodeRows,
  loadDaftarBarcodeData,
  paginateRows,
  slicePairUnits,
  summarizeDaftarBarcode,
  validateRegistrasiTemplateRows,
  validateTambahBarcode,
} from "./daftarBarcode";
import type {
  DaftarBarcodeBalance,
  DaftarBarcodeBarcode,
  DaftarBarcodeItem,
  DaftarBarcodeUnit,
} from "./daftarBarcode";
import type { TemplateRow } from "./unitBarcodes";

// ---------------------------------------------------------------------------
// Mock client Supabase: builder chainable (proxy) yang hasilnya ditentukan
// handler per tabel (pola yang sama seperti unitBarcodes.test.ts).
// ---------------------------------------------------------------------------

interface CallEntry {
  method: string;
  args: unknown[];
}

type Handler = (table: string, calls: CallEntry[]) => { data: unknown; error: { message: string } | null };

function makeBuilder(table: string, handler: Handler) {
  const calls: CallEntry[] = [];
  const proxy = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === "then") {
        return (resolve: (v: unknown) => void) => resolve(handler(table, calls));
      }
      if (prop === "catch" || prop === "finally") return undefined;
      return (...args: unknown[]) => {
        calls.push({ method: String(prop), args });
        return proxy;
      };
    },
    apply() {
      return proxy;
    },
  });
  return proxy;
}

function mockDb(handler: Handler) {
  return {
    from: (table: string) => makeBuilder(table, handler),
  } as unknown as SupabaseClient;
}

const ITEMS: DaftarBarcodeItem[] = [
  { id: "i1", sku: "SPK-001", name: "Speaker PC" },
  { id: "i2", sku: "KIP-004", name: "Kipas Angin" },
];

const BARCODES: DaftarBarcodeBarcode[] = [
  {
    item_id: "i1",
    kondisi: "BARU",
    status: "di_gudang",
    barcode: "A1",
    referensi: "PO 3100011667",
    gerai_terakhir: null,
    created_at: "2026-12-01T00:00:00Z",
    keluar_transaction_id: null,
  },
  {
    item_id: "i1",
    kondisi: "BARU",
    status: "terkirim",
    barcode: "A2",
    referensi: null,
    gerai_terakhir: "Bekasi",
    created_at: "2026-12-02T00:00:00Z",
    keluar_transaction_id: "tx-out",
  },
  {
    item_id: "i1",
    kondisi: "RETUR",
    status: "di_gudang",
    barcode: "A3",
    referensi: null,
    gerai_terakhir: null,
    created_at: "2026-12-03T00:00:00Z",
    keluar_transaction_id: null,
  },
  {
    item_id: "i2",
    kondisi: "UNREADY",
    status: "di_gudang",
    barcode: "A9",
    referensi: null,
    gerai_terakhir: null,
    created_at: "2026-12-04T00:00:00Z",
    keluar_transaction_id: null,
  },
  {
    item_id: "i2",
    kondisi: "RETUR",
    status: "terkirim",
    barcode: "A4",
    referensi: "PO 777",
    gerai_terakhir: "Jakarta",
    created_at: "2026-12-05T00:00:00Z",
    keluar_transaction_id: "tx-out2",
  },
];

const BALANCES: DaftarBarcodeBalance[] = [
  { item_id: "i1", lokasi_kode: "STOK-BARU", qty: 5 },
  { item_id: "i1", lokasi_kode: "STOK-RETUR", qty: 0 },
  { item_id: "i2", lokasi_kode: "STOK-BARU", qty: 3 },
  { item_id: "i2", lokasi_kode: "stok-retur", qty: 2 },
  { item_id: "i2", lokasi_kode: "STOK-UNREADY", qty: 9 },
  { item_id: "i1", lokasi_kode: "GDG2-BARU", qty: 7 },
];

describe("buildDaftarBarcodeRows", () => {
  it("semua pasangan tampil termasuk stok 0 / 0 barcode; hitungan benar; UNREADY + lokasi lain diabaikan", () => {
    const rows = buildDaftarBarcodeRows(ITEMS, BARCODES, BALANCES);
    expect(rows).toHaveLength(4);
    // Urut nama (id-ID) lalu BARU sebelum RETUR.
    expect(rows.map((r) => `${r.item_name}|${r.kondisi}`)).toEqual([
      "Kipas Angin|BARU",
      "Kipas Angin|RETUR",
      "Speaker PC|BARU",
      "Speaker PC|RETUR",
    ]);

    const kipasBaru = rows[0];
    expect(kipasBaru).toMatchObject({
      item_id: "i2",
      item_sku: "KIP-004",
      stok_live: 3,
      di_gudang: 0,
      terkirim: 0,
      perlu_barcode: true,
    });
    // Barcode kondisi UNREADY (A9) tidak masuk hitungan maupun searchText.
    expect(kipasBaru.searchText).not.toContain("a9");

    const kipasRetur = rows[1];
    expect(kipasRetur).toMatchObject({
      stok_live: 2,
      di_gudang: 0,
      terkirim: 1,
      perlu_barcode: true,
    });

    const speakerBaru = rows[2];
    expect(speakerBaru).toMatchObject({
      stok_live: 5,
      di_gudang: 1,
      terkirim: 1,
      perlu_barcode: false,
    });
    // searchText memuat barcode + referensi (lowercase).
    expect(speakerBaru.searchText).toContain("a1");
    expect(speakerBaru.searchText).toContain("a2");
    expect(speakerBaru.searchText).toContain("po 3100011667");
    expect(speakerBaru.searchText).toContain("speaker pc");
    expect(speakerBaru.searchText).toContain("spk-001");

    const speakerRetur = rows[3];
    expect(speakerRetur).toMatchObject({
      stok_live: 0,
      di_gudang: 1,
      terkirim: 0,
      perlu_barcode: false,
    });
  });

  it("item tanpa barcode dan tanpa stok tetap tampil dengan angka 0", () => {
    const rows = buildDaftarBarcodeRows(
      [{ id: "i9", sku: "XXX-1", name: "Barang Kosong" }],
      [],
      []
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kondisi: "BARU",
      stok_live: 0,
      di_gudang: 0,
      terkirim: 0,
      perlu_barcode: false,
    });
    expect(rows[1]).toMatchObject({ kondisi: "RETUR", stok_live: 0 });
  });
});

describe("summarizeDaftarBarcode", () => {
  it("menjumlah di_gudang/terkirim dan menghitung baris perlu_barcode", () => {
    const rows = buildDaftarBarcodeRows(ITEMS, BARCODES, BALANCES);
    expect(summarizeDaftarBarcode(rows)).toEqual({
      total_terdaftar: 4,
      total_di_gudang: 2,
      total_terkirim: 2,
      perlu_barcode: 2,
    });
    expect(summarizeDaftarBarcode([])).toEqual({
      total_terdaftar: 0,
      total_di_gudang: 0,
      total_terkirim: 0,
      perlu_barcode: 0,
    });
  });
});

describe("filterDaftarBarcodeRows", () => {
  const rows = buildDaftarBarcodeRows(ITEMS, BARCODES, BALANCES);
  const all = { query: "", kondisi: "SEMUA", status: "SEMUA" } as const;

  it("query cocok nama / SKU / barcode / PO (trim + case-insensitive)", () => {
    expect(filterDaftarBarcodeRows(rows, { ...all, query: "speaker" })).toHaveLength(2);
    expect(filterDaftarBarcodeRows(rows, { ...all, query: "  SPK-001 " })).toHaveLength(2);
    expect(filterDaftarBarcodeRows(rows, { ...all, query: "a2" })).toHaveLength(1);
    expect(filterDaftarBarcodeRows(rows, { ...all, query: "a2" })[0].kondisi).toBe("BARU");
    expect(filterDaftarBarcodeRows(rows, { ...all, query: "PO 3100011667" })).toHaveLength(1);
    expect(filterDaftarBarcodeRows(rows, { ...all, query: "po 777" })[0].item_name).toBe(
      "Kipas Angin"
    );
    expect(filterDaftarBarcodeRows(rows, { ...all, query: "tidak ada" })).toHaveLength(0);
  });

  it("filter kondisi", () => {
    expect(filterDaftarBarcodeRows(rows, { ...all, kondisi: "RETUR" })).toHaveLength(2);
    expect(filterDaftarBarcodeRows(rows, { ...all, kondisi: "BARU" })).toHaveLength(2);
  });

  it("filter status PERLU_BARCODE / DI_GUDANG / TERKIRIM", () => {
    expect(filterDaftarBarcodeRows(rows, { ...all, status: "PERLU_BARCODE" })).toHaveLength(2);
    expect(filterDaftarBarcodeRows(rows, { ...all, status: "DI_GUDANG" })).toHaveLength(2);
    expect(filterDaftarBarcodeRows(rows, { ...all, status: "TERKIRIM" })).toHaveLength(2);
    expect(
      filterDaftarBarcodeRows(rows, { ...all, status: "PERLU_BARCODE", kondisi: "RETUR" })
    ).toHaveLength(1);
  });
});

describe("paginateRows", () => {
  const rows = [1, 2, 3, 4, 5, 6, 7];

  it("halaman 1-based; totalPages = ceil; halaman di luar rentang dijepit", () => {
    expect(paginateRows(rows, 1, 3)).toEqual({ pageRows: [1, 2, 3], totalPages: 3, total: 7 });
    expect(paginateRows(rows, 3, 3)).toEqual({ pageRows: [7], totalPages: 3, total: 7 });
    expect(paginateRows(rows, 9, 3)).toEqual({ pageRows: [7], totalPages: 3, total: 7 });
    expect(paginateRows(rows, 0, 3)).toEqual({ pageRows: [1, 2, 3], totalPages: 3, total: 7 });
    expect(paginateRows(rows, 2, 10)).toEqual({ pageRows: [1, 2, 3, 4, 5, 6, 7], totalPages: 1, total: 7 });
  });

  it("rows kosong → totalPages 1, pageRows kosong", () => {
    expect(paginateRows([], 1, 10)).toEqual({ pageRows: [], totalPages: 1, total: 0 });
  });
});

describe("slicePairUnits", () => {
  const units = (n: number): DaftarBarcodeUnit[] =>
    Array.from({ length: n }, (_, i) => ({
      barcode: `B${i + 1}`,
      status: "di_gudang",
      gerai_terakhir: null,
      referensi: null,
      masuk_tanggal: "2026-12-01",
      keluar_tanggal: null,
    }));

  it("limit default 100; remaining = sisa", () => {
    const { shown, remaining } = slicePairUnits(units(250));
    expect(shown).toHaveLength(100);
    expect(remaining).toBe(150);
  });

  it("limit kustom; kurang dari limit → remaining 0", () => {
    expect(slicePairUnits(units(250), 5)).toEqual({
      shown: units(250).slice(0, 5),
      remaining: 245,
    });
    const small = slicePairUnits(units(3), 100);
    expect(small.shown).toHaveLength(3);
    expect(small.remaining).toBe(0);
  });
});

describe("validateTambahBarcode", () => {
  const existingByCode = new Map([
    [
      "A1",
      [{ item_id: "i-spk", item_name: "Speaker PC", kondisi: "BARU", status: "di_gudang" }],
    ],
    [
      "C9",
      [{ item_id: "i-kip", item_name: "Kipas Regency", kondisi: "RETUR", status: "terkirim" }],
    ],
  ]);
  const pairs = new Map([
    ["in-gree", "out-gree"],
    ["out-gree", "in-gree"],
  ]);

  it("dobel di input di-dedupe; sudah terdaftar ditolak dengan pesan pemilik; overStockWarning", () => {
    const result = validateTambahBarcode({
      codes: ["a1", "C9", " d4 ", "D4", ""],
      existingByCode,
      itemId: "i-lain",
      kondisi: "BARU",
      pairs,
      stokLive: 4,
      diGudangSaatIni: 4,
    });
    expect(result.valid).toEqual(["D4"]);
    expect(result.rejected).toEqual([
      { code: "A1", reason: "sudah terdaftar di Speaker PC (BARU, di gudang)" },
      { code: "C9", reason: "sudah terdaftar di Kipas Regency (RETUR, terkirim)" },
    ]);
    expect(result.pairNotes).toEqual([]);
    expect(result.overStockWarning).toBe(true);
  });

  it("di bawah stok → tanpa warning; input kosong → valid/rejected kosong", () => {
    const ok = validateTambahBarcode({
      codes: ["D4"],
      existingByCode,
      itemId: "i-lain",
      kondisi: "BARU",
      pairs,
      stokLive: 10,
      diGudangSaatIni: 4,
    });
    expect(ok).toEqual({ valid: ["D4"], rejected: [], pairNotes: [], overStockWarning: false });
    const empty = validateTambahBarcode({
      codes: [],
      existingByCode,
      itemId: "i-lain",
      kondisi: "BARU",
      pairs,
      stokLive: 5,
      diGudangSaatIni: 0,
    });
    expect(empty).toEqual({ valid: [], rejected: [], pairNotes: [], overStockWarning: false });
  });

  it("barcode dari pasangan (kondisi sama) DIIZINKAN + catatan info menyebut pemiliknya", () => {
    const existing = new Map([
      [
        "P1",
        [{ item_id: "out-gree", item_name: "AC_Outdoor_1_PK_Gree", kondisi: "BARU", status: "di_gudang" }],
      ],
    ]);
    const result = validateTambahBarcode({
      codes: ["P1"],
      existingByCode: existing,
      itemId: "in-gree",
      kondisi: "BARU",
      pairs,
      stokLive: 7,
      diGudangSaatIni: 0,
    });
    expect(result.valid).toEqual(["P1"]);
    expect(result.rejected).toEqual([]);
    expect(result.pairNotes).toEqual([
      { code: "P1", note: "juga terdaftar di AC_Outdoor_1_PK_Gree (BARU) — barang pasangan" },
    ]);
  });

  it("pasangan tapi kondisi beda → tetap ditolak; bukan pasangan → tetap ditolak", () => {
    const existing = new Map([
      [
        "P1",
        [{ item_id: "out-gree", item_name: "AC_Outdoor_1_PK_Gree", kondisi: "RETUR", status: "di_gudang" }],
      ],
      [
        "P2",
        [{ item_id: "i-lain", item_name: "Speaker PC", kondisi: "BARU", status: "di_gudang" }],
      ],
    ]);
    const result = validateTambahBarcode({
      codes: ["P1", "P2"],
      existingByCode: existing,
      itemId: "in-gree",
      kondisi: "BARU",
      pairs,
      stokLive: 7,
      diGudangSaatIni: 0,
    });
    expect(result.valid).toEqual([]);
    expect(result.rejected).toEqual([
      { code: "P1", reason: "sudah terdaftar di AC_Outdoor_1_PK_Gree (RETUR, di gudang)" },
      { code: "P2", reason: "sudah terdaftar di Speaker PC (BARU, di gudang)" },
    ]);
    expect(result.pairNotes).toEqual([]);
  });

  it("pemilik pasangan + pemilik pemblokir → penolakan menang", () => {
    const existing = new Map([
      [
        "P1",
        [
          { item_id: "out-gree", item_name: "AC_Outdoor_1_PK_Gree", kondisi: "BARU", status: "di_gudang" },
          { item_id: "in-gree", item_name: "AC_Indoor_1_PK_Gree", kondisi: "BARU", status: "di_gudang" },
        ],
      ],
    ]);
    const result = validateTambahBarcode({
      codes: ["P1"],
      existingByCode: existing,
      itemId: "in-gree",
      kondisi: "BARU",
      pairs,
      stokLive: 7,
      diGudangSaatIni: 1,
    });
    expect(result.valid).toEqual([]);
    expect(result.rejected).toEqual([
      { code: "P1", reason: "sudah terdaftar di AC_Indoor_1_PK_Gree (BARU, di gudang)" },
    ]);
    expect(result.pairNotes).toEqual([]);
  });
});

describe("validateRegistrasiTemplateRows", () => {
  function templateRow(partial: Partial<TemplateRow> & { line: number }): TemplateRow {
    return {
      tanggal: "2026-12-01",
      namaSku: "SPK-001",
      barcode: "B1",
      qty: 1,
      jenisStok: "BARU",
      gerai: "",
      keterangan: "",
      ...partial,
    };
  }

  const lookupItem = vi.fn(async (q: string) => {
    if (q === "SPK-001" || q === "Speaker PC") {
      return { id: "i1", sku: "SPK-001", name: "Speaker PC" };
    }
    if (q === "GAGAL") throw new Error("jaringan putus");
    return null;
  });
  const lookupBarcodes = vi.fn(async (_codes: string[]) => [
    {
      barcode: "A1",
      status: "di_gudang",
      item_name: "Speaker PC",
      item_sku: "SPK-001",
      kondisi: "BARU",
      gerai_terakhir: null,
    },
    {
      barcode: "A2",
      status: "terkirim",
      item_name: "Speaker PC",
      item_sku: "SPK-001",
      kondisi: "BARU",
      gerai_terakhir: "Bekasi",
    },
    {
      barcode: "A3",
      status: "terkirim",
      item_name: "Speaker PC",
      item_sku: "SPK-001",
      kondisi: "RETUR",
      gerai_terakhir: null,
    },
  ]);

  it("mencerminkan aturan registrasi: ok, dobel, di_gudang, terkirim DITOLAK, tanpa barcode, UNREADY, referensi", async () => {
    const rows = await validateRegistrasiTemplateRows(
      [
        // 2: ok, referensi dari keterangan template aplikasi.
        templateRow({ line: 2, barcode: "B1", keterangan: "PO 999" }),
        // 3: ok, referensi dari referensi HO.
        templateRow({ line: 3, namaSku: "Speaker PC", barcode: "B2", jenisStok: "RETUR", referensi: "PO 3100011667" }),
        // 4: tanggal tidak valid.
        templateRow({ line: 4, tanggal: "2026-13-40", barcode: "B3" }),
        // 5: barang tidak dikenal.
        templateRow({ line: 5, namaSku: "Barang Aneh", barcode: "B4" }),
        // 6: barcode dobel di dalam file (sudah ada di baris 2).
        templateRow({ line: 6, barcode: "B1" }),
        // 7: sudah di_gudang.
        templateRow({ line: 7, barcode: "A1" }),
        // 8: terkirim DITOLAK (bukan catatan kembali).
        templateRow({ line: 8, barcode: "A2" }),
        // 9: terkirim tanpa gerai DITOLAK.
        templateRow({ line: 9, barcode: "A3", jenisStok: "RETUR" }),
        // 10: tanpa barcode.
        templateRow({ line: 10, barcode: "" }),
        // 11: UNREADY ditolak.
        templateRow({ line: 11, barcode: "B5", jenisStok: "UNREADY" }),
        // 12: lookup barang gagal (throw).
        templateRow({ line: 12, namaSku: "GAGAL", barcode: "B6" }),
        // 13: tanggal kosong → error + catatan tanggal hari ini.
        templateRow({ line: 13, tanggal: "", tanggalDefault: true, barcode: "B7" }),
        // 14: referensi + keterangan kosong ("RETUR" murni sudah dikosongkan parser) → referensi null, ok.
        templateRow({ line: 14, barcode: "B8", referensi: "", keterangan: "" }),
        // 15: jenis stok kosong.
        templateRow({ line: 15, barcode: "B9", jenisStok: "" }),
      ],
      { lookupItem, lookupBarcodes }
    );

    expect(rows).toHaveLength(14);

    expect(rows[0]).toMatchObject({ rowNumber: 2, ok: true, referensi: "PO 999", kondisi: "BARU", itemId: "i1" });
    expect(rows[0].errors).toEqual([]);
    expect(rows[1]).toMatchObject({ rowNumber: 3, ok: true, referensi: "PO 3100011667", kondisi: "RETUR" });

    expect(rows[2].ok).toBe(false);
    expect(rows[2].errors).toContain("tanggal tidak valid");

    expect(rows[3].ok).toBe(false);
    expect(rows[3].errors).toContain("barang tidak dikenal/ambigu");

    expect(rows[4].ok).toBe(false);
    expect(rows[4].errors).toContain("barcode dobel di dalam file (sudah ada di baris 2)");

    expect(rows[5].ok).toBe(false);
    expect(rows[5].errors).toContain("barcode sudah di gudang (Speaker PC, BARU)");

    expect(rows[6].ok).toBe(false);
    expect(rows[6].errors).toContain("barcode sudah terdaftar (terkirim ke Bekasi)");

    expect(rows[7].ok).toBe(false);
    expect(rows[7].errors).toContain("barcode sudah terdaftar (dulu terkirim)");

    expect(rows[8].ok).toBe(false);
    expect(rows[8].errors).toContain("tidak ada barcode — tidak ada yang didaftarkan");

    expect(rows[9].ok).toBe(false);
    expect(rows[9].errors).toContain("jenis stok UNREADY tidak didaftarkan di halaman ini");
    expect(rows[9].kondisi).toBeNull();

    expect(rows[10].ok).toBe(false);
    expect(rows[10].errors).toContain("gagal mencari barang: jaringan putus");

    expect(rows[11].ok).toBe(false);
    expect(rows[11].errors).toContain("tanggal tidak valid");
    expect(rows[11].notes).toContain("tanggal kosong — dipakai tanggal hari ini");

    expect(rows[12]).toMatchObject({ rowNumber: 14, ok: true, referensi: null });

    expect(rows[13].ok).toBe(false);
    expect(rows[13].errors).toContain("jenis stok harus BARU / RETUR");
  });

  it("tanpa barcode di file → lookupBarcodes tidak dipanggil", async () => {
    const localLookupBarcodes = vi.fn(async (_codes: string[]) => []);
    const rows = await validateRegistrasiTemplateRows(
      [templateRow({ line: 2, barcode: "" })],
      { lookupItem, lookupBarcodes: localLookupBarcodes }
    );
    expect(localLookupBarcodes).not.toHaveBeenCalled();
    expect(rows[0].errors).toContain("tidak ada barcode — tidak ada yang didaftarkan");
  });

  it("barcode dari pasangan (kondisi sama) DIIZINKAN + catatan info; bukan pasangan tetap ditolak", async () => {
    const pairLookupItem = vi.fn(async (q: string) => {
      if (q === "ACI-007") return { id: "in-gree", sku: "ACI-007", name: "AC_Indoor_1_PK_Gree" };
      if (q === "SPK-001") return { id: "i1", sku: "SPK-001", name: "Speaker PC" };
      return null;
    });
    const pairLookupBarcodes = vi.fn(async (_codes: string[]) => [
      {
        barcode: "P1",
        status: "di_gudang",
        item_id: "out-gree",
        item_name: "AC_Outdoor_1_PK_Gree",
        item_sku: "ACO-009",
        kondisi: "BARU",
        gerai_terakhir: null,
      },
      {
        barcode: "P2",
        status: "di_gudang",
        item_id: "i1",
        item_name: "Speaker PC",
        item_sku: "SPK-001",
        kondisi: "BARU",
        gerai_terakhir: null,
      },
      {
        barcode: "P3",
        status: "terkirim",
        item_id: "out-gree",
        item_name: "AC_Outdoor_1_PK_Gree",
        item_sku: "ACO-009",
        kondisi: "BARU",
        gerai_terakhir: "Bekasi",
      },
    ]);
    const pairs = new Map([
      ["in-gree", "out-gree"],
      ["out-gree", "in-gree"],
    ]);
    const rows = await validateRegistrasiTemplateRows(
      [
        // 2: P1 sudah di_gudang di pasangan (BARU) → OK + catatan pasangan.
        templateRow({ line: 2, namaSku: "ACI-007", barcode: "P1" }),
        // 3: P2 sudah di_gudang di barang bukan pasangan → tetap ditolak.
        templateRow({ line: 3, namaSku: "ACI-007", barcode: "P2" }),
        // 4: P3 terkirim di pasangan (BARU) → OK + catatan pasangan.
        templateRow({ line: 4, namaSku: "ACI-007", barcode: "P3" }),
      ],
      { lookupItem: pairLookupItem, lookupBarcodes: pairLookupBarcodes, pairs }
    );
    expect(rows[0].ok).toBe(true);
    expect(rows[0].notes).toContain(
      "juga terdaftar di AC_Outdoor_1_PK_Gree (BARU) — barang pasangan"
    );
    expect(rows[1].ok).toBe(false);
    expect(rows[1].errors).toContain("barcode sudah di gudang (Speaker PC, BARU)");
    expect(rows[2].ok).toBe(true);
    expect(rows[2].notes).toContain(
      "juga terdaftar di AC_Outdoor_1_PK_Gree (BARU) — barang pasangan"
    );
  });

  it("pasangan tapi kondisi beda → tetap ditolak", async () => {
    const pairLookupItem = vi.fn(async (q: string) => {
      if (q === "ACI-007") return { id: "in-gree", sku: "ACI-007", name: "AC_Indoor_1_PK_Gree" };
      return null;
    });
    const pairLookupBarcodes = vi.fn(async (_codes: string[]) => [
      {
        barcode: "P1",
        status: "di_gudang",
        item_id: "out-gree",
        item_name: "AC_Outdoor_1_PK_Gree",
        item_sku: "ACO-009",
        kondisi: "RETUR",
        gerai_terakhir: null,
      },
    ]);
    const pairs = new Map([
      ["in-gree", "out-gree"],
      ["out-gree", "in-gree"],
    ]);
    const rows = await validateRegistrasiTemplateRows(
      [templateRow({ line: 2, namaSku: "ACI-007", barcode: "P1" })],
      { lookupItem: pairLookupItem, lookupBarcodes: pairLookupBarcodes, pairs }
    );
    expect(rows[0].ok).toBe(false);
    expect(rows[0].errors).toContain("barcode sudah di gudang (AC_Outdoor_1_PK_Gree, RETUR)");
  });
});

describe("loadDaftarBarcodeData", () => {
  it("memetakan items, barcodes, dan balances lewat kode lokasi (uppercase)", async () => {
    const db = mockDb((table) => {
      if (table === "inventory_items") {
        return {
          data: [
            { id: "i1", sku: "SPK-001", name: "Speaker PC" },
            { id: "i2", sku: "KIP-004", name: "Kipas Angin" },
          ],
          error: null,
        };
      }
      if (table === "inventory_unit_barcodes") {
        return {
          data: [
            {
              barcode: "A1",
              item_id: "i1",
              kondisi: "BARU",
              status: "di_gudang",
              referensi: "PO 1",
              gerai_terakhir: null,
              created_at: "2026-12-01T00:00:00Z",
              keluar_transaction_id: null,
            },
          ],
          error: null,
        };
      }
      if (table === "inventory_balances") {
        return {
          data: [
            { item_id: "i1", location_id: "loc-baru", qty: 5 },
            { item_id: "i1", location_id: "loc-retur", qty: "2" },
          ],
          error: null,
        };
      }
      if (table === "locations") {
        return {
          data: [
            { id: "loc-baru", code: "STOK-BARU" },
            { id: "loc-retur", code: "stok-retur" },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });
    const result = await loadDaftarBarcodeData(db);
    expect(result.items).toHaveLength(2);
    expect(result.barcodes).toHaveLength(1);
    expect(result.barcodes[0]).toMatchObject({ barcode: "A1", referensi: "PO 1" });
    expect(result.balances).toEqual([
      { item_id: "i1", lokasi_kode: "STOK-BARU", qty: 5 },
      { item_id: "i1", lokasi_kode: "STOK-RETUR", qty: 2 },
    ]);
  });

  it("query gagal → throw Error(message)", async () => {
    const db = mockDb((table) => {
      if (table === "inventory_items") return { data: null, error: { message: "boom" } };
      return { data: [], error: null };
    });
    await expect(loadDaftarBarcodeData(db)).rejects.toThrow("boom");
  });
});

describe("fetchPairUnits", () => {
  it("masuk_tanggal dari created_at; keluar_tanggal dari transaksi keluar; urut created_at asc", async () => {
    const db = mockDb((table) => {
      if (table === "inventory_unit_barcodes") {
        return {
          data: [
            {
              barcode: "B2",
              item_id: "i1",
              kondisi: "BARU",
              status: "terkirim",
              referensi: null,
              gerai_terakhir: "Bekasi",
              created_at: "2026-12-02T10:00:00Z",
              keluar_transaction_id: "tx-out",
            },
            {
              barcode: "B1",
              item_id: "i1",
              kondisi: "BARU",
              status: "di_gudang",
              referensi: "PO 1",
              gerai_terakhir: null,
              created_at: "2026-12-01T09:00:00Z",
              keluar_transaction_id: null,
            },
          ],
          error: null,
        };
      }
      if (table === "inventory_transactions") {
        return { data: [{ id: "tx-out", transaction_date: "2026-12-05" }], error: null };
      }
      return { data: [], error: null };
    });
    const units = await fetchPairUnits(db, "i1", "BARU");
    expect(units).toEqual([
      {
        barcode: "B1",
        status: "di_gudang",
        gerai_terakhir: null,
        referensi: "PO 1",
        masuk_tanggal: "2026-12-01",
        keluar_tanggal: null,
      },
      {
        barcode: "B2",
        status: "terkirim",
        gerai_terakhir: "Bekasi",
        referensi: null,
        masuk_tanggal: "2026-12-02",
        keluar_tanggal: "2026-12-05",
      },
    ]);
  });

  it("tanpa keluar_transaction_id → keluar_tanggal null semua", async () => {
    const queriedTables: string[] = [];
    const db = mockDb((table) => {
      queriedTables.push(table);
      if (table === "inventory_unit_barcodes") {
        return {
          data: [
            {
              barcode: "B1",
              item_id: "i1",
              kondisi: "RETUR",
              status: "di_gudang",
              referensi: null,
              gerai_terakhir: null,
              created_at: "2026-12-01T09:00:00Z",
              keluar_transaction_id: null,
            },
          ],
          error: null,
        };
      }
      return { data: [], error: null };
    });
    const units = await fetchPairUnits(db, "i1", "RETUR");
    expect(units).toHaveLength(1);
    expect(units[0].keluar_tanggal).toBeNull();
    expect(queriedTables).not.toContain("inventory_transactions");
  });
});
