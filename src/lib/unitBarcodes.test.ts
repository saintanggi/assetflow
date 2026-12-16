import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as XLSX from "xlsx";
import { exportToExcel } from "./excel.js";
import {
  TEMPLATE_HEADERS,
  buildTemplateRows,
  dedupeBarcodes,
  downloadBarcodeTemplate,
  lookupBarcodeDetail,
  lookupBarcodeDetails,
  lookupBarcodes,
  lookupItemBySkuOrName,
  markBarcodesShipped,
  normalizeBarcode,
  parsePastedBarcodes,
  parseTemplateBuffer,
  parseTemplateFile,
  registerShippedBarcodes,
  saveUnitBarcodes,
  selectShippedBarcodesToRegister,
} from "./unitBarcodes.js";
import { buildItemPairMap } from "./itemPairs.js";

vi.mock("./excel.js", () => ({ exportToExcel: vi.fn() }));

// ---------------------------------------------------------------------------
// Mock client Supabase: builder chainable (proxy) yang hasilnya ditentukan
// handler per tabel + jejak method yang dipanggil.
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

function eqArg(calls: CallEntry[], column: string): unknown {
  return calls.find((c) => c.method === "eq" && c.args[0] === column)?.args[1];
}

function ilikeArg(calls: CallEntry[], column: string): unknown {
  return calls.find((c) => c.method === "ilike" && c.args[0] === column)?.args[1];
}

function buildXlsxBuffer(rows: Record<string, string | number>[], headers: readonly string[]): ArrayBuffer {
  const ws = XLSX.utils.json_to_sheet(rows, { header: [...headers] });
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Barang Masuk");
  return XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
}

describe("normalizeBarcode", () => {
  it("trim + UPPERCASE", () => {
    expect(normalizeBarcode("  a130026002 ")).toBe("A130026002");
    expect(normalizeBarcode("")).toBe("");
  });
});

describe("parsePastedBarcodes", () => {
  it("pisah baris, normalize, buang kosong, dedupe pertahankan urutan", () => {
    expect(parsePastedBarcodes("a130026002\r\nA130026002\n\n  b1 \nA130026003\r\nb1")).toEqual([
      "A130026002",
      "B1",
      "A130026003",
    ]);
  });

  it("teks kosong → array kosong", () => {
    expect(parsePastedBarcodes("   \n\n")).toEqual([]);
  });
});

describe("dedupeBarcodes", () => {
  it("normalize + dedupe", () => {
    expect(dedupeBarcodes(["a1", "A1", " b2 ", "A1", ""])).toEqual(["A1", "B2"]);
  });
});

describe("buildTemplateRows", () => {
  it("3 baris contoh dengan header persis TEMPLATE_HEADERS", () => {
    const rows = buildTemplateRows();
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(Object.keys(row)).toEqual([...TEMPLATE_HEADERS]);
    }
    const today = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const expected = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    expect(rows[0]["Tanggal"]).toBe(expected);
    expect(rows[0]["Nama Barang/SKU"]).toBe("PRN-001");
    expect(rows[0]["Barcode/SN"]).toBe("CONTOH-0001");
    expect(rows[0]["Qty"]).toBe(1);
    expect(rows[0]["Jenis Stok"]).toBe("RETUR");
    expect(rows[0]["Gerai/Asal"]).toBe("SiCepat Ekspres Bekasi Sortation");
    expect(rows[1]["Nama Barang/SKU"]).toBe("Speaker PC");
    expect(rows[1]["Jenis Stok"]).toBe("BARU");
    expect(rows[2]["Nama Barang/SKU"]).toBe('Kipas Angin Wall 18" Regency');
    expect(rows[2]["Barcode/SN"]).toBe("");
    expect(rows[2]["Qty"]).toBe(5);
    expect(rows[2]["Keterangan"]).toBe("tanpa barcode");
  });
});

describe("downloadBarcodeTemplate", () => {
  it("memanggil exportToExcel dengan nama file + sheet yang benar", async () => {
    await downloadBarcodeTemplate();
    expect(exportToExcel).toHaveBeenCalledWith(
      "Template_Barang_Masuk_Barcode.xlsx",
      buildTemplateRows(),
      "Barang Masuk"
    );
  });
});

describe("parseTemplateBuffer", () => {
  it("membaca baris, header case-insensitive, lewati baris kosong, line = nomor Excel", async () => {
    const buffer = buildXlsxBuffer(
      [
        {
          tanggal: "2026-12-10",
          "nama barang/sku": "Speaker PC",
          "barcode/sn": "a130026002",
          qty: 2,
          "jenis stok": "baru",
          "gerai/asal": "Bekasi",
          keterangan: "ok",
        },
        { tanggal: "", "nama barang/sku": "", "barcode/sn": "", qty: "", "jenis stok": "", "gerai/asal": "", keterangan: "" },
        {
          tanggal: "2026-12-11",
          "nama barang/sku": "Kipas Regency",
          "barcode/sn": "",
          qty: "5",
          "jenis stok": "RETUR",
          "gerai/asal": "",
          keterangan: "tanpa barcode",
        },
        {
          tanggal: "2026-12-12",
          "nama barang/sku": "Barang Rusak",
          "barcode/sn": "X1",
          qty: "abc",
          "jenis stok": "BARU",
          "gerai/asal": "",
          keterangan: "",
        },
      ],
      ["tanggal", "nama barang/sku", "barcode/sn", "qty", "jenis stok", "gerai/asal", "keterangan"]
    );
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      line: 2,
      tanggal: "2026-12-10",
      namaSku: "Speaker PC",
      barcode: "A130026002",
      qty: 2,
      jenisStok: "BARU",
      gerai: "Bekasi",
      keterangan: "ok",
      referensi: "",
    });
    expect(rows[1].line).toBe(4);
    expect(rows[1].barcode).toBe("");
    expect(rows[1].qty).toBe(5);
    expect(rows[2].line).toBe(5);
    expect(rows[2].qty).toBeNull();
  });

  it("workbook kosong → array kosong", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([]), "Kosong");
    const buffer = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
    expect(await parseTemplateBuffer(buffer)).toEqual([]);
  });
});

describe("parseTemplateBuffer format HO (file barcode head office)", () => {
  // Serial tanggal Excel: 2025-10-31 = 45961, 2025-11-07 = 45968, 2025-11-19 = 45980.
  function buildHoBuffer(sheets: { name: string; aoa: unknown[][] }[]): ArrayBuffer {
    const wb = XLSX.utils.book_new();
    for (const s of sheets) {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.aoa), s.name);
    }
    return XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  }

  const HO_HEADER = ["", "NAMA ASSET", "A", "NO BARCODE", "", ""];
  const HO_ROWS: unknown[][] = [
    ["", "MEJA", "MEJA (MEJA KERJA OXIHOM)", "0107974", "PO 3100011667", 45980],
    ["", "TROLLY BARANG", "TROLLY (DENKO 300 KG)", "A1300014060", "RETUR", 45968],
    ["", "SCANNER PDA", "SCANNER PDA", 202410005268.0, "PO 3100011636", 45961],
    ["", "SCANNER PDA", "SCANNER PDA", "202410005269", "PO 3100011636", 45961],
    ["", "SCANNER PDA", "SCANNER PDA", "", "PO 3100011636", 45961],
  ];

  it("memakai sheet BARCODE BARU walau bukan sheet pertama; barcode angka jadi string utuh; RETUR + PO + tanggal serial benar", async () => {
    const buffer = buildHoBuffer([
      { name: "02 JUN", aoa: [["junk", "bukan data"]] },
      { name: "BARCODE BARU", aoa: [HO_HEADER, ...HO_ROWS] },
    ]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toEqual({
      line: 2,
      tanggal: "2025-11-19",
      namaSku: "MEJA (MEJA KERJA OXIHOM)",
      barcode: "0107974",
      qty: 1,
      jenisStok: "BARU",
      gerai: "",
      keterangan: "",
      referensi: "PO 3100011667",
    });
    expect(rows[1]).toMatchObject({
      line: 3,
      tanggal: "2025-11-07",
      namaSku: "TROLLY (DENKO 300 KG)",
      barcode: "A1300014060",
      qty: 1,
      jenisStok: "RETUR",
      referensi: "",
    });
    // Barcode angka Excel 202410005268.0 → string utuh tanpa ".0".
    expect(rows[2].barcode).toBe("202410005268");
    expect(rows[2].tanggal).toBe("2025-10-31");
    expect(rows[2].referensi).toBe("PO 3100011636");
    expect(rows[3].barcode).toBe("202410005269");
    // Baris tanpa barcode tetap dibaca (qty 1, barcode kosong).
    expect(rows[4].barcode).toBe("");
    expect(rows[4].namaSku).toBe("SCANNER PDA");
  });

  it("tanpa sheet BARCODE BARU, format HO tetap dikenali dari isi", async () => {
    const buffer = buildHoBuffer([{ name: "DATA", aoa: [HO_HEADER, ...HO_ROWS] }]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(5);
    expect(rows[0].referensi).toBe("PO 3100011667");
    expect(rows[1].jenisStok).toBe("RETUR");
  });

  it("E kosong → BARU tanpa referensi; E 'retur' kecil dikenali", async () => {
    const buffer = buildHoBuffer([
      {
        name: "BARCODE BARU",
        aoa: [
          HO_HEADER,
          ["", "MEJA", "MEJA (MEJA KERJA OXIHOM)", "0107999", "", 45980],
          ["", "MEJA", "MEJA (MEJA KERJA OXIHOM)", "0108000", "retur", 45980],
        ],
      },
    ]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ jenisStok: "BARU", referensi: "" });
    expect(rows[1]).toMatchObject({ jenisStok: "RETUR", referensi: "" });
  });

  it("baris tanpa nama DAN tanpa barcode dilewati", async () => {
    const buffer = buildHoBuffer([
      {
        name: "BARCODE BARU",
        aoa: [HO_HEADER, ["", "MEJA", "", "", "", ""], ...HO_ROWS.slice(0, 1)],
      },
    ]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(1);
    expect(rows[0].barcode).toBe("0107974");
  });

  it("file bukan template bukan HO → fallback template, tidak throw", async () => {
    const buffer = buildHoBuffer([
      {
        name: "LAIN",
        aoa: [
          ["foo", "bar", "baz"],
          ["x", "y", "z"],
          ["1", "2", "3"],
          ["a", "b", "c"],
        ],
      },
    ]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(3);
    expect(rows[0].namaSku).toBe("");
    expect(rows[0].barcode).toBe("");
    expect(rows[0].referensi).toBe("");
  });
});

describe("parseTemplateBuffer format HO sheet BARCODE 2026", () => {
  // Serial tanggal Excel: 2026-01-12 = 46034, 2026-03-05 = 46086, 2026-05-20 = 46162.
  function buildHoBuffer(sheets: { name: string; aoa: unknown[][] }[]): ArrayBuffer {
    const wb = XLSX.utils.book_new();
    for (const s of sheets) {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.aoa), s.name);
    }
    return XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
  }

  const HEADER_2026 = ["", "NAMA ASSET", "A", "NO BARCODE", "NO PO", "TGL MASUK"];
  const ROWS_2026: unknown[][] = [
    ["", "ROUTER WIFI", "WIFI ROUTER (TPLINK)", "0110888", "PO 3100011937", 46034],
    ["", "SPEAKER PC", "SPEAKER (SPEAKER K-ONE)", "0116145", 3100012157.0, 46086],
    ["", "PRINTER TSC REPAIR", "PRINTER BARCODE (PRINTER BARCODE TTP-244 PRO)", "R000001", 3100012335.0, 46162],
    ["", "KURSI BASO", "KURSI BASO (KURSI BASO)", "0120367", "STOCK RETUR PER 08 JUN", ""],
    ["", "CAMERA CCTV OUTDOOR", "CAMERA CCTV OUTDOOR", "0113081", 3100011965.0, ""],
    ["", "PRINTER BARCODE", "Printer Barcode IDPRT ID880", 202610001023.0, 3100012231.0, 46122],
    ["", "MEJA", "MEJA (MEJA KERJA OXIHOM)", "0110999", "Propose Pembelian Juli", "05 May 26"],
    ["", "MEJA", "MEJA (MEJA KERJA OXIHOM)", "0111000", "UM", "BELUM MASUK"],
  ];

  it("sheet tanpa kolom A (!ref mulai di B) tetap terpetakan benar", async () => {
    // File HO asli punya kolom A kosong semua sehingga !ref-nya B1:...;
    // SheetJS mengindeks baris relatif terhadap awal range, jadi tanpa
    // koreksi offset semua kolom HO bergeser satu ke kiri (nama barang
    // terbaca jadi barcode, dst.). Tes ini menjaga koreksi itu.
    const aoa = [
      ["", "NAMA ASSET", "A", "NO BARCODE", "NO PO", "TGL MASUK"],
      ["", "ROUTER WIFI", "WIFI ROUTER (TPLINK)", "0110888", "PO 3100011937", 46034],
      ["", "KURSI BASO", "KURSI BASO (KURSI BASO)", "0120367", "STOCK RETUR PER 08 JUN", ""],
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    // Simulasikan file HO asli: kolom A kosong semua → hapus sel A dan
    // geser !ref ke B1 (origin B1 tidak dihormati SheetJS versi ini).
    for (let r = 1; r <= 3; r++) delete ws[`A${r}`];
    ws["!ref"] = "B1:F3";
    expect(String(ws["!ref"] ?? "")).toMatch(/^B1:/);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "BARCODE 2026");
    const rows = await parseTemplateBuffer(XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      namaSku: "WIFI ROUTER (TPLINK)",
      barcode: "0110888",
      tanggal: "2026-01-12",
      jenisStok: "BARU",
      referensi: "PO 3100011937",
    });
    expect(rows[1]).toMatchObject({
      barcode: "0120367",
      jenisStok: "RETUR",
      referensi: "STOCK RETUR PER 08 JUN",
      tanggalDefault: true,
    });
  });

  it("prioritas sheet: BARCODE 2026 dipakai walau BARCODE BARU dan sheet lain ada", async () => {
    const buffer = buildHoBuffer([
      { name: "02 JUN", aoa: [["junk"]] },
      {
        name: "BARCODE BARU",
        aoa: [
          ["", "NAMA ASSET", "A", "NO BARCODE", "", ""],
          ["", "MEJA", "MEJA (MEJA KERJA OXIHOM)", "0107974", "PO 3100011667", 45980],
        ],
      },
      { name: "BARCODE 2026", aoa: [HEADER_2026, ...ROWS_2026] },
    ]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(8);
    expect(rows[0].barcode).toBe("0110888");
    expect(rows.map((r) => r.barcode)).not.toContain("0107974");
  });

  it("E angka PO → 'PO <nomor>'; E teks apa adanya; nol depan barcode dipertahankan", async () => {
    const buffer = buildHoBuffer([{ name: "BARCODE 2026", aoa: [HEADER_2026, ...ROWS_2026] }]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows[0]).toMatchObject({
      namaSku: "WIFI ROUTER (TPLINK)",
      barcode: "0110888",
      tanggal: "2026-01-12",
      jenisStok: "BARU",
      referensi: "PO 3100011937",
      qty: 1,
    });
    expect(rows[1]).toMatchObject({ barcode: "0116145", referensi: "PO 3100012157" });
    expect(rows[6]).toMatchObject({
      barcode: "0110999",
      jenisStok: "BARU",
      referensi: "Propose Pembelian Juli",
      tanggal: "2026-05-05",
    });
    expect(rows[7]).toMatchObject({ barcode: "0111000", referensi: "UM" });
  });

  it("RETUR dari E mengandung 'RETUR' dan dari kategori B mengandung 'REPAIR'", async () => {
    const buffer = buildHoBuffer([{ name: "BARCODE 2026", aoa: [HEADER_2026, ...ROWS_2026] }]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows[2]).toMatchObject({
      barcode: "R000001",
      jenisStok: "RETUR",
      referensi: "PO 3100012335",
    });
    expect(rows[3]).toMatchObject({
      barcode: "0120367",
      jenisStok: "RETUR",
      referensi: "STOCK RETUR PER 08 JUN",
    });
  });

  it("barcode angka Excel jadi string utuh; kode repair dipertahankan", async () => {
    const buffer = buildHoBuffer([{ name: "BARCODE 2026", aoa: [HEADER_2026, ...ROWS_2026] }]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows[5].barcode).toBe("202610001023");
    expect(rows[5].tanggal).toBe("2026-04-10");
    expect(rows[2].barcode).toBe("R000001");
  });

  it("F kosong / 'BELUM MASUK' → tanggal hari ini + penanda tanggalDefault", async () => {
    const { todayLocalDate } = await import("./format.js");
    const today = todayLocalDate();
    const buffer = buildHoBuffer([{ name: "BARCODE 2026", aoa: [HEADER_2026, ...ROWS_2026] }]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows[4]).toMatchObject({ barcode: "0113081", tanggal: today, tanggalDefault: true });
    expect(rows[4].referensi).toBe("PO 3100011965");
    expect(rows[7]).toMatchObject({ barcode: "0111000", tanggal: today, tanggalDefault: true });
    expect(rows[0].tanggalDefault).toBeUndefined();
  });

  it("header HO saja cukup: 2 baris data tetap dikenali walau di bawah batas sampel", async () => {
    const buffer = buildHoBuffer([
      {
        name: "DATA",
        aoa: [HEADER_2026, ROWS_2026[0], ROWS_2026[1]],
      },
    ]);
    const rows = await parseTemplateBuffer(buffer);
    expect(rows).toHaveLength(2);
    expect(rows[0].barcode).toBe("0110888");
  });
});

describe("parseTemplateFile", () => {
  it("membaca File xlsx lewat arrayBuffer", async () => {
    const buffer = buildXlsxBuffer(
      [
        {
          Tanggal: "2026-12-10",
          "Nama Barang/SKU": "Speaker PC",
          "Barcode/SN": "B1",
          Qty: 1,
          "Jenis Stok": "BARU",
          "Gerai/Asal": "",
          Keterangan: "",
        },
      ],
      TEMPLATE_HEADERS
    );
    const file = new File([buffer], "masuk.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const rows = await parseTemplateFile(file);
    expect(rows).toHaveLength(1);
    expect(rows[0].namaSku).toBe("Speaker PC");
    expect(rows[0].barcode).toBe("B1");
  });
});

describe("lookupBarcodes", () => {
  it("map barcode→daftar baris + item, barcode tak ketemu tidak ada di map", async () => {
    const db = mockDb((table) => {
      if (table !== "inventory_unit_barcodes") return { data: [], error: null };
      return {
        data: [
          {
            barcode: "A1",
            item_id: "i1",
            kondisi: "BARU",
            status: "di_gudang",
            masuk_transaction_id: "tx1",
            keluar_transaction_id: null,
            gerai_terakhir: null,
            created_at: "2026-12-10T00:00:00Z",
            inventory_items: { name: "Speaker PC", sku: "SPK-001" },
          },
        ],
        error: null,
      };
    });
    const result = await lookupBarcodes(db, ["a1", "TIDAK-ADA"]);
    expect(result.size).toBe(1);
    expect(result.get("A1")).toHaveLength(1);
    expect(result.get("A1")?.[0]).toMatchObject({ item_name: "Speaker PC", item_sku: "SPK-001" });
    expect(result.has("TIDAK-ADA")).toBe(false);
  });

  it("satu barcode pasangan → dua baris (indoor + outdoor)", async () => {
    const db = mockDb((table) => {
      if (table !== "inventory_unit_barcodes") return { data: [], error: null };
      return {
        data: [
          {
            barcode: "P1",
            item_id: "in-gree",
            kondisi: "BARU",
            status: "di_gudang",
            masuk_transaction_id: null,
            keluar_transaction_id: null,
            gerai_terakhir: null,
            created_at: "2026-12-10T00:00:00Z",
            inventory_items: { name: "AC_Indoor_1_PK_Gree", sku: "ACI-007" },
          },
          {
            barcode: "P1",
            item_id: "out-gree",
            kondisi: "BARU",
            status: "di_gudang",
            masuk_transaction_id: null,
            keluar_transaction_id: null,
            gerai_terakhir: null,
            created_at: "2026-12-10T00:01:00Z",
            inventory_items: { name: "AC_Outdoor_1_PK_Gree", sku: "ACO-009" },
          },
        ],
        error: null,
      };
    });
    const result = await lookupBarcodes(db, ["P1"]);
    expect(result.get("P1")).toHaveLength(2);
    expect(result.get("P1")?.map((r) => r.item_sku).sort()).toEqual(["ACI-007", "ACO-009"]);
  });

  it("input kosong → map kosong tanpa query", async () => {
    const db = mockDb(() => {
      throw new Error("query tidak boleh jalan");
    });
    expect(await lookupBarcodes(db, [])).toEqual(new Map());
  });
});

describe("lookupItemBySkuOrName", () => {
  it("SKU persis (ilike) menang", async () => {
    const db = mockDb((_table, calls) => {
      if (ilikeArg(calls, "sku") !== undefined) {
        return { data: [{ id: "i1", sku: "SPK-001", name: "Speaker PC" }], error: null };
      }
      return { data: [], error: null };
    });
    expect(await lookupItemBySkuOrName(db, "spk-001")).toEqual({
      id: "i1",
      sku: "SPK-001",
      name: "Speaker PC",
    });
  });

  it("SKU tidak ada → nama toleran tunggal ketemu", async () => {
    const db = mockDb((_table, calls) => {
      if (ilikeArg(calls, "sku") !== undefined) return { data: [], error: null };
      return { data: [{ id: "i2", sku: "KIP-004", name: 'Kipas Angin Wall 18" Regency' }], error: null };
    });
    expect(await lookupItemBySkuOrName(db, "kipas regency")).toEqual({
      id: "i2",
      sku: "KIP-004",
      name: 'Kipas Angin Wall 18" Regency',
    });
  });

  it("nama ambigu (>1) → null", async () => {
    const db = mockDb((_table, calls) => {
      if (ilikeArg(calls, "sku") !== undefined) return { data: [], error: null };
      return {
        data: [
          { id: "i1", sku: "KIP-001", name: "Kipas Angin" },
          { id: "i2", sku: "KIP-002", name: "Kipas Angin Besar" },
        ],
        error: null,
      };
    });
    expect(await lookupItemBySkuOrName(db, "kipas")).toBeNull();
  });

  it("tidak ketemu sama sekali → null; kunci kosong → null", async () => {
    const db = mockDb((_table, calls) => {
      if (ilikeArg(calls, "sku") !== undefined) return { data: [], error: null };
      return { data: [], error: null };
    });
    expect(await lookupItemBySkuOrName(db, "tidak ada")).toBeNull();
    expect(await lookupItemBySkuOrName(db, "   ")).toBeNull();
  });

  it("S-5: _ dan % di SKU di-escape — bukan wildcard LIKE", async () => {
    // Handler hanya mengembalikan baris bila pola ilike-nya persis hasil escape.
    const db = mockDb((_table, calls) => {
      const arg = ilikeArg(calls, "sku");
      if (arg === "PRN\\_001") {
        return { data: [{ id: "i1", sku: "PRN_001", name: "Printer" }], error: null };
      }
      if (arg === "PRN\\%001") {
        return { data: [{ id: "i2", sku: "PRN%001", name: "Printer Persen" }], error: null };
      }
      return { data: [], error: null };
    });
    expect(await lookupItemBySkuOrName(db, "PRN_001")).toEqual({
      id: "i1",
      sku: "PRN_001",
      name: "Printer",
    });
    expect(await lookupItemBySkuOrName(db, "PRN%001")).toEqual({
      id: "i2",
      sku: "PRN%001",
      name: "Printer Persen",
    });
    // Tanpa escape, "PRN_001" (ilike mentah) akan cocok juga dengan "PRNX001".
    const dbLiar = mockDb((_table, calls) => {
      if (ilikeArg(calls, "sku") === "PRN_001") {
        return { data: [{ id: "i9", sku: "PRNX001", name: "Barang Salah" }], error: null };
      }
      return { data: [], error: null };
    });
    expect(await lookupItemBySkuOrName(dbLiar, "PRN_001")).toBeNull();
  });

  it("S-5: SKU cocok >1 (ambigu, mis. beda kapital saja) → null tanpa jatuh ke nama", async () => {
    let nameQueried = false;
    let skuLimit: unknown;
    const db = mockDb((_table, calls) => {
      if (ilikeArg(calls, "sku") !== undefined) {
        skuLimit = calls.find((c) => c.method === "limit")?.args[0];
        return {
          data: [
            { id: "i1", sku: "SPK-001", name: "Speaker PC" },
            { id: "i2", sku: "spk-001", name: "Speaker PC Kecil" },
          ],
          error: null,
        };
      }
      if (ilikeArg(calls, "name") !== undefined) {
        nameQueried = true;
        return { data: [{ id: "i3", sku: "SPK-002", name: "Speaker Lain" }], error: null };
      }
      return { data: [], error: null };
    });
    expect(await lookupItemBySkuOrName(db, "spk-001")).toBeNull();
    expect(nameQueried).toBe(false);
    expect(skuLimit).toBe(2);
  });
});

describe("saveUnitBarcodes", () => {
  it("inserted baru, updated menimpa terkirim, gagal masuk skipped tanpa throw", async () => {
    const db = mockDb((_table, calls) => {
      const isUpsert = calls.some((c) => c.method === "upsert");
      if (isUpsert) {
        const payload = calls.find((c) => c.method === "upsert")?.args[0] as { barcode: string };
        if (payload.barcode === "GAGAL001") {
          return { data: null, error: { message: "duplicate key" } };
        }
        return { data: [{ barcode: payload.barcode }], error: null };
      }
      // Pre-lookup: hanya A1 sudah ada (terkirim, item i1 BARU).
      return { data: [{ barcode: "A1", item_id: "i1", kondisi: "BARU", status: "terkirim" }], error: null };
    });
    const result = await saveUnitBarcodes(db, [
      { barcode: "a1", item_id: "i1", kondisi: "BARU", masuk_transaction_id: "tx1" },
      { barcode: "A2", item_id: "i1", kondisi: "RETUR", masuk_transaction_id: "tx1" },
      { barcode: "GAGAL001", item_id: "i1", kondisi: "BARU", masuk_transaction_id: "tx1" },
    ]);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toContain("GAGAL001");
    expect(result.skipped[0]).toContain("duplicate key");
  });

  it("barcode yang sudah di_gudang dilewati tanpa upsert", async () => {
    const upserted: string[] = [];
    const db = mockDb((_table, calls) => {
      const upsertCall = calls.find((c) => c.method === "upsert");
      if (upsertCall) {
        upserted.push((upsertCall.args[0] as { barcode: string }).barcode);
        return { data: [{ barcode: (upsertCall.args[0] as { barcode: string }).barcode }], error: null };
      }
      // Pre-lookup: A1 sudah di_gudang (item i1 BARU), A2 terkirim (item i1 RETUR).
      return {
        data: [
          { barcode: "A1", item_id: "i1", kondisi: "BARU", status: "di_gudang" },
          { barcode: "A2", item_id: "i1", kondisi: "RETUR", status: "terkirim" },
        ],
        error: null,
      };
    });
    const result = await saveUnitBarcodes(db, [
      { barcode: "A1", item_id: "i1", kondisi: "BARU", masuk_transaction_id: "tx1" },
      { barcode: "A2", item_id: "i1", kondisi: "RETUR", masuk_transaction_id: "tx1" },
    ]);
    expect(result.inserted).toBe(0);
    expect(result.updated).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toContain("A1");
    expect(result.skipped[0]).toContain("sudah terdaftar di gudang");
    expect(upserted).toEqual(["A2"]);
  });

  it("input kosong → nol semua", async () => {
    const db = mockDb(() => {
      throw new Error("query tidak boleh jalan");
    });
    expect(await saveUnitBarcodes(db, [])).toEqual({ inserted: 0, updated: 0, skipped: [] });
  });

  it("barcode sama untuk dua item berpasangan → keduanya insert; onConflict komposit", async () => {
    const conflicts: unknown[] = [];
    const db = mockDb((_table, calls) => {
      const upsertCall = calls.find((c) => c.method === "upsert");
      if (upsertCall) {
        conflicts.push(upsertCall.args[1]);
        return { data: [{ barcode: (upsertCall.args[0] as { barcode: string }).barcode }], error: null };
      }
      return { data: [], error: null };
    });
    const result = await saveUnitBarcodes(db, [
      { barcode: "P1", item_id: "in-gree", kondisi: "BARU", masuk_transaction_id: "tx1" },
      { barcode: "P1", item_id: "out-gree", kondisi: "BARU", masuk_transaction_id: "tx1" },
    ]);
    expect(result).toEqual({ inserted: 2, updated: 0, skipped: [] });
    expect(conflicts).toEqual([
      { onConflict: "barcode,item_id,kondisi" },
      { onConflict: "barcode,item_id,kondisi" },
    ]);
  });

  it("barcode sama, item+kondisi sama, sudah di_gudang → skipped; pasangan lain tidak kena", async () => {
    const upserted: string[] = [];
    const db = mockDb((_table, calls) => {
      const upsertCall = calls.find((c) => c.method === "upsert");
      if (upsertCall) {
        upserted.push(
          `${(upsertCall.args[0] as { barcode: string }).barcode}|${(upsertCall.args[0] as { item_id: string }).item_id}`
        );
        return { data: [{ barcode: (upsertCall.args[0] as { barcode: string }).barcode }], error: null };
      }
      // Pre-lookup: P1 sudah di_gudang di indoor saja.
      return {
        data: [{ barcode: "P1", item_id: "in-gree", kondisi: "BARU", status: "di_gudang" }],
        error: null,
      };
    });
    const result = await saveUnitBarcodes(db, [
      { barcode: "P1", item_id: "in-gree", kondisi: "BARU", masuk_transaction_id: "tx1" },
      { barcode: "P1", item_id: "out-gree", kondisi: "BARU", masuk_transaction_id: "tx1" },
    ]);
    expect(result.inserted).toBe(1);
    expect(result.updated).toBe(0);
    expect(result.skipped).toHaveLength(1);
    expect(upserted).toEqual(["P1|out-gree"]);
  });
});

describe("saveUnitBarcodes referensi", () => {
  it("menyimpan referensi saat diberikan (trim); tidak mengirim key saat kosong/tidak diberikan", async () => {
    const payloads: Record<string, unknown>[] = [];
    const db = mockDb((_table, calls) => {
      const upsertCall = calls.find((c) => c.method === "upsert");
      if (upsertCall) {
        payloads.push(upsertCall.args[0] as Record<string, unknown>);
        return {
          data: [{ barcode: (upsertCall.args[0] as { barcode: string }).barcode }],
          error: null,
        };
      }
      return { data: [], error: null };
    });
    const result = await saveUnitBarcodes(db, [
      {
        barcode: "A1",
        item_id: "i1",
        kondisi: "BARU",
        masuk_transaction_id: "tx1",
        referensi: "  PO 3100011667 ",
      },
      { barcode: "A2", item_id: "i1", kondisi: "BARU", masuk_transaction_id: null, referensi: "" },
      { barcode: "A3", item_id: "i1", kondisi: "RETUR", masuk_transaction_id: "tx1" },
      { barcode: "A4", item_id: "i1", kondisi: "BARU", masuk_transaction_id: "tx1", referensi: null },
    ]);
    expect(result).toEqual({ inserted: 4, updated: 0, skipped: [] });
    expect(payloads[0].referensi).toBe("PO 3100011667");
    expect("referensi" in payloads[1]).toBe(false);
    expect("referensi" in payloads[2]).toBe(false);
    expect("referensi" in payloads[3]).toBe(false);
    expect(payloads[1].masuk_transaction_id).toBeNull();
  });

  it("tidak menimpa referensi lama saat update unit terkirim tanpa referensi", async () => {
    const payloads: Record<string, unknown>[] = [];
    const db = mockDb((_table, calls) => {
      const upsertCall = calls.find((c) => c.method === "upsert");
      if (upsertCall) {
        payloads.push(upsertCall.args[0] as Record<string, unknown>);
        return {
          data: [{ barcode: (upsertCall.args[0] as { barcode: string }).barcode }],
          error: null,
        };
      }
      // Pre-lookup: A1 sudah ada (terkirim, item i1 BARU).
      return { data: [{ barcode: "A1", item_id: "i1", kondisi: "BARU", status: "terkirim" }], error: null };
    });
    const result = await saveUnitBarcodes(db, [
      { barcode: "A1", item_id: "i1", kondisi: "BARU", masuk_transaction_id: "tx1" },
    ]);
    expect(result.updated).toBe(1);
    expect(result.inserted).toBe(0);
    expect("referensi" in payloads[0]).toBe(false);
  });
});

describe("markBarcodesShipped", () => {
  it("menandai yang di_gudang dan melaporkan yang tidak dikenal + sudah terkirim (R-1)", async () => {
    const db = mockDb((_table, calls) => {
      const isUpdate = calls.some((c) => c.method === "update");
      if (!isUpdate) {
        // Pre-lookup status: A1/A2 di gudang, A9 sudah terkirim.
        return {
          data: [
            { barcode: "A1", status: "di_gudang" },
            { barcode: "A2", status: "di_gudang" },
            { barcode: "A9", status: "terkirim" },
          ],
          error: null,
        };
      }
      return { data: [{ barcode: "A1" }, { barcode: "A2" }], error: null };
    });
    expect(
      await markBarcodesShipped(db, ["a1", "A2", "TIDAK-ADA", "A9"], "tx-out", "Bekasi")
    ).toEqual({ marked: ["A1", "A2"], unknown: ["TIDAK-ADA"], alreadyShipped: ["A9"], failed: [] });
  });

  it("input kosong → hasil kosong tanpa query", async () => {
    const db = mockDb(() => {
      throw new Error("query tidak boleh jalan");
    });
    expect(await markBarcodesShipped(db, [], null, null)).toEqual({
      marked: [],
      unknown: [],
      alreadyShipped: [],
      failed: [],
    });
  });

  it("semua kode berhasil: unknown dan alreadyShipped kosong", async () => {
    const db = mockDb((_table, calls) => {
      const isUpdate = calls.some((c) => c.method === "update");
      if (!isUpdate) return { data: [{ barcode: "A1", status: "di_gudang" }], error: null };
      return { data: [{ barcode: "A1" }], error: null };
    });
    expect(await markBarcodesShipped(db, ["A1"], "tx-out", null)).toEqual({
      marked: ["A1"],
      unknown: [],
      alreadyShipped: [],
      failed: [],
    });
  });

  it("pasangan indoor+outdoor, 1 barcode sama: KEDUA baris ikut terkirim", async () => {
    const db = mockDb((_table, calls) => {
      const isUpdate = calls.some((c) => c.method === "update");
      if (!isUpdate) {
        // Pre-lookup: dua baris (indoor + outdoor), keduanya di_gudang.
        return {
          data: [
            { barcode: "P1", status: "di_gudang" },
            { barcode: "P1", status: "di_gudang" },
          ],
          error: null,
        };
      }
      // Update by barcode + status di_gudang mengenai kedua baris.
      return { data: [{ barcode: "P1" }, { barcode: "P1" }], error: null };
    });
    const result = await markBarcodesShipped(db, ["P1"], "tx-out", "Bekasi");
    expect(result.marked).toEqual(["P1", "P1"]);
    expect(result.marked).toHaveLength(2);
    expect(result.unknown).toEqual([]);
    expect(result.alreadyShipped).toEqual([]);
  });
});

describe("lookupBarcodeDetail", () => {
  function detailDb(reference: string | null) {
    return mockDb((table, calls) => {
      if (table === "inventory_unit_barcodes") {
        return {
          data: {
            barcode: "A1",
            item_id: "i1",
            kondisi: "RETUR",
            status: "terkirim",
            masuk_transaction_id: "tx-in",
            keluar_transaction_id: "tx-out",
            gerai_terakhir: "Bekasi",
            created_at: "2026-12-10T00:00:00Z",
            inventory_items: { name: "Speaker PC", sku: "SPK-001" },
          },
          error: null,
        };
      }
      if (table === "inventory_transactions") {
        const id = eqArg(calls, "id");
        if (id === "tx-in") {
          return { data: { doc_number: "IN-2026-0001", transaction_date: "2026-12-01" }, error: null };
        }
        return {
          data: { doc_number: "OUT-2026-0001", transaction_date: "2026-12-05", reference },
          error: null,
        };
      }
      if (table === "requests") {
        return { data: { ticket_no: "A2610231463" }, error: null };
      }
      return { data: null, error: null };
    });
  }

  it("detail lengkap + tiket keluar dari reference REQ-KIRIM", async () => {
    const detail = await lookupBarcodeDetail(detailDb("REQ-KIRIM/REQ-2026-000001"), " a1 ");
    expect(detail).toMatchObject({
      barcode: "A1",
      item_name: "Speaker PC",
      item_sku: "SPK-001",
      masuk_doc: "IN-2026-0001",
      masuk_tanggal: "2026-12-01",
      keluar_doc: "OUT-2026-0001",
      keluar_tanggal: "2026-12-05",
      keluar_tiket: "A2610231463",
    });
  });

  it("reference tanpa pola REQ-KIRIM → keluar_tiket null", async () => {
    const detail = await lookupBarcodeDetail(detailDb("MANUAL"), "A1");
    expect(detail?.keluar_tiket).toBeNull();
    expect(detail?.keluar_doc).toBe("OUT-2026-0001");
  });

  it("barcode tidak ada → null", async () => {
    const db = mockDb((table) => {
      if (table === "inventory_unit_barcodes") return { data: null, error: null };
      return { data: null, error: null };
    });
    expect(await lookupBarcodeDetail(db, "TIDAK-ADA")).toBeNull();
    expect(await lookupBarcodeDetail(db, "   ")).toBeNull();
  });
});

describe("lookupBarcodeDetails", () => {
  it("satu barcode pasangan → dua detail (indoor + outdoor)", async () => {
    const db = mockDb((table) => {
      if (table === "inventory_unit_barcodes") {
        return {
          data: [
            {
              barcode: "P1",
              item_id: "in-gree",
              kondisi: "BARU",
              status: "di_gudang",
              masuk_transaction_id: null,
              keluar_transaction_id: null,
              gerai_terakhir: null,
              created_at: "2026-12-10T00:00:00Z",
              inventory_items: { name: "AC_Indoor_1_PK_Gree", sku: "ACI-007" },
            },
            {
              barcode: "P1",
              item_id: "out-gree",
              kondisi: "BARU",
              status: "di_gudang",
              masuk_transaction_id: null,
              keluar_transaction_id: null,
              gerai_terakhir: null,
              created_at: "2026-12-10T00:01:00Z",
              inventory_items: { name: "AC_Outdoor_1_PK_Gree", sku: "ACO-009" },
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    });
    const details = await lookupBarcodeDetails(db, " p1 ");
    expect(details).toHaveLength(2);
    expect(details.map((d) => d.item_sku)).toEqual(["ACI-007", "ACO-009"]);
    expect(details[0].barcode).toBe("P1");
  });

  it("barcode tidak ada → array kosong", async () => {
    const db = mockDb((table) => {
      if (table === "inventory_unit_barcodes") return { data: [], error: null };
      return { data: null, error: null };
    });
    expect(await lookupBarcodeDetails(db, "TIDAK-ADA")).toEqual([]);
    expect(await lookupBarcodeDetails(db, "   ")).toEqual([]);
  });
});

describe("markBarcodesShipped chunking + scope (audit upload 15 Des 2026)", () => {
  it("lookup/update di-chunk per 100 kode", async () => {
    let lookupChunks = 0;
    let updateChunks = 0;
    const db = mockDb((_table, calls) => {
      const inCall = calls.find((c) => c.method === "in" && c.args[0] === "barcode");
      const codes = (inCall?.args[1] ?? []) as string[];
      if (calls.some((c) => c.method === "update")) {
        updateChunks++;
        return { data: codes.map((barcode) => ({ barcode })), error: null };
      }
      lookupChunks++;
      return { data: codes.map((barcode) => ({ barcode, status: "di_gudang" })), error: null };
    });
    const codes = Array.from({ length: 250 }, (_, i) => `BC-${i}`);
    const result = await markBarcodesShipped(db, codes, "tx-out", "Bekasi");
    expect(result.marked).toHaveLength(250);
    expect(lookupChunks).toBe(3);
    expect(updateChunks).toBe(3);
  });

  it("pasangan AC: satu baris terkirim satu di_gudang tidak dilaporkan sudah terkirim", async () => {
    const db = mockDb((_table, calls) => {
      if (calls.some((c) => c.method === "update")) {
        return { data: [{ barcode: "P1" }], error: null };
      }
      return {
        data: [
          { barcode: "P1", status: "terkirim", item_id: "IN", kondisi: "BARU" },
          { barcode: "P1", status: "di_gudang", item_id: "OUT", kondisi: "BARU" },
        ],
        error: null,
      };
    });
    const result = await markBarcodesShipped(db, ["P1"], "tx-out", "Bekasi");
    expect(result.alreadyShipped).toEqual([]);
    expect(result.marked).toEqual(["P1"]);
  });
});

describe("selectShippedBarcodesToRegister (barcode terkirim otomatis)", () => {
  const noPairs = buildItemPairMap([]);
  const acPairs = buildItemPairMap([{ item_a_id: "IN", item_b_id: "OUT" }]);

  it("barcode belum terdaftar didaftarkan; token tanpa angka dilewati sebagai bukan barcode", () => {
    const sel = selectShippedBarcodesToRegister(
      [
        { barcode: "a13001", itemId: "i1", kondisi: "RETUR" },
        { barcode: "SUDAH", itemId: "i1", kondisi: "RETUR" },
        { barcode: "TANPA BARCODE", itemId: "i2", kondisi: "BARU" },
        { barcode: "NO BARCODE", itemId: "i2", kondisi: "BARU" },
      ],
      [],
      noPairs
    );
    expect(sel.register).toEqual([{ barcode: "A13001", itemId: "i1", kondisi: "RETUR" }]);
    expect(sel.skippedJunk).toEqual(["SUDAH", "TANPA BARCODE", "NO BARCODE"]);
    expect(sel.skippedConflict).toEqual([]);
  });

  it("sudah terdaftar barang+kondisi sama: tidak didaftarkan ulang", () => {
    const sel = selectShippedBarcodesToRegister(
      [{ barcode: "A1", itemId: "i1", kondisi: "BARU" }],
      [{ barcode: "A1", item_id: "i1", kondisi: "BARU" }],
      noPairs
    );
    expect(sel.register).toEqual([]);
    expect(sel.alreadyRegistered).toEqual(["A1"]);
  });

  it("milik barang lain / kondisi lain: dilewati, tidak direbut", () => {
    const sel = selectShippedBarcodesToRegister(
      [
        { barcode: "A1", itemId: "i1", kondisi: "BARU" },
        { barcode: "A2", itemId: "i1", kondisi: "RETUR" },
      ],
      [
        { barcode: "A1", item_id: "i-lain", kondisi: "BARU" },
        { barcode: "A2", item_id: "i1", kondisi: "BARU" },
      ],
      noPairs
    );
    expect(sel.register).toEqual([]);
    expect(sel.skippedConflict).toEqual(["A1", "A2"]);
  });

  it("pasangan AC: sisi lain kondisi sama boleh didaftarkan, kondisi beda tidak", () => {
    const ok = selectShippedBarcodesToRegister(
      [{ barcode: "P1", itemId: "OUT", kondisi: "BARU" }],
      [{ barcode: "P1", item_id: "IN", kondisi: "BARU" }],
      acPairs
    );
    expect(ok.register).toEqual([{ barcode: "P1", itemId: "OUT", kondisi: "BARU" }]);
    const beda = selectShippedBarcodesToRegister(
      [{ barcode: "P1", itemId: "OUT", kondisi: "RETUR" }],
      [{ barcode: "P1", item_id: "IN", kondisi: "BARU" }],
      acPairs
    );
    expect(beda.register).toEqual([]);
    expect(beda.skippedConflict).toEqual(["P1"]);
  });

  it("satu batch: barcode sama dua barang bukan pasangan — kedua konflik; pasangan AC dua-duanya masuk", () => {
    const konflik = selectShippedBarcodesToRegister(
      [
        { barcode: "A1", itemId: "i1", kondisi: "BARU" },
        { barcode: "A1", itemId: "i2", kondisi: "BARU" },
      ],
      [],
      noPairs
    );
    expect(konflik.register).toEqual([{ barcode: "A1", itemId: "i1", kondisi: "BARU" }]);
    expect(konflik.skippedConflict).toEqual(["A1"]);
    const pasangan = selectShippedBarcodesToRegister(
      [
        { barcode: "P1", itemId: "IN", kondisi: "BARU" },
        { barcode: "P1", itemId: "OUT", kondisi: "BARU" },
      ],
      [],
      acPairs
    );
    expect(pasangan.register).toHaveLength(2);
    expect(pasangan.skippedConflict).toEqual([]);
  });
});

describe("registerShippedBarcodes (barcode terkirim otomatis)", () => {
  it("insert unit terkirim dengan gerai, transaksi keluar, dan referensi tiket", async () => {
    const inserted: Record<string, unknown>[] = [];
    const db = mockDb((table, calls) => {
      if (table === "inventory_item_pairs") return { data: [], error: null };
      const insertCall = calls.find((c) => c.method === "insert");
      if (insertCall) {
        const rows = insertCall.args[0] as Record<string, unknown>[];
        inserted.push(...(Array.isArray(rows) ? rows : [rows]));
        return { data: rows, error: null };
      }
      return { data: [], error: null };
    });
    const result = await registerShippedBarcodes(
      db,
      [
        { barcode: "A1", itemId: "i1", kondisi: "RETUR" },
        { barcode: "SUDAH", itemId: "i1", kondisi: "RETUR" },
      ],
      { keluar_transaction_id: "tx-out", gerai: "Bekasi Sortation", referensi: "A2610291919" }
    );
    expect(result.registered).toEqual(["A1"]);
    expect(result.skippedJunk).toEqual(["SUDAH"]);
    expect(result.failed).toEqual([]);
    expect(inserted).toEqual([
      {
        barcode: "A1",
        item_id: "i1",
        kondisi: "RETUR",
        status: "terkirim",
        masuk_transaction_id: null,
        keluar_transaction_id: "tx-out",
        gerai_terakhir: "Bekasi Sortation",
        referensi: "A2610291919",
      },
    ]);
  });

  it("konflik pemilik lain dilewati tanpa insert; yang bebas tetap masuk", async () => {
    const inserted: Record<string, unknown>[] = [];
    const db = mockDb((table, calls) => {
      if (table === "inventory_item_pairs") return { data: [], error: null };
      const insertCall = calls.find((c) => c.method === "insert");
      if (insertCall) {
        const rows = insertCall.args[0] as Record<string, unknown>[];
        inserted.push(...(Array.isArray(rows) ? rows : [rows]));
        return { data: rows, error: null };
      }
      return {
        data: [{ barcode: "A1", item_id: "i-lain", kondisi: "BARU" }],
        error: null,
      };
    });
    const result = await registerShippedBarcodes(
      db,
      [
        { barcode: "A1", itemId: "i1", kondisi: "BARU" },
        { barcode: "A2", itemId: "i1", kondisi: "BARU" },
      ],
      { keluar_transaction_id: null, gerai: "Bekasi" }
    );
    expect(result.registered).toEqual(["A2"]);
    expect(result.skippedConflict).toEqual(["A1"]);
    expect(inserted.map((r) => r.barcode)).toEqual(["A2"]);
    expect("referensi" in inserted[0]).toBe(false);
  });

  it("insert ditolak RLS: dilaporkan failed + error, tidak melempar", async () => {
    const db = mockDb((table, calls) => {
      if (table === "inventory_item_pairs") return { data: [], error: null };
      if (calls.some((c) => c.method === "insert")) {
        return {
          data: null,
          error: { message: "new row violates row-level security policy" },
        };
      }
      return { data: [], error: null };
    });
    const result = await registerShippedBarcodes(
      db,
      [{ barcode: "A1", itemId: "i1", kondisi: "BARU" }],
      { keluar_transaction_id: "tx-out", gerai: "Bekasi" }
    );
    expect(result.registered).toEqual([]);
    expect(result.failed).toEqual(["A1"]);
    expect(result.error).toContain("row-level security");
  });
});
