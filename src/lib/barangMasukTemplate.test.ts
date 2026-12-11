import { describe, expect, it } from "vitest";
import {
  groupValidatedRows,
  saveMasukBarcodes,
  validateTemplateRows,
  type SaveUnitBarcodesFn,
  type TemplateLookupDeps,
  type TemplateValidatedRow,
} from "./barangMasukTemplate";
import type { TemplateRow } from "./unitBarcodes";

/** Baris template minimal untuk tes (field sesuai TemplateRow asli unitBarcodes.ts). */
function row(partial: Partial<TemplateRow> & { line: number }): TemplateRow {
  return {
    tanggal: "2026-12-10",
    namaSku: "",
    barcode: "",
    qty: 1,
    jenisStok: "BARU",
    gerai: "",
    keterangan: "",
    ...partial,
  } as TemplateRow;
}

const ITEMS: Record<string, { id: string; sku: string; name: string }> = {
  PRN001: { id: "item-prn", sku: "PRN001", name: "Printer Barcode TTP-244" },
  KIP001: { id: "item-kip", sku: "KIP001", name: "Kipas Angin Wall 18\" Regency" },
  ACI007: { id: "in-gree", sku: "ACI007", name: "AC_Indoor_1_PK_Gree" },
};

function depsWith(barcodeHits: Record<string, unknown> = {}): TemplateLookupDeps {
  return {
    lookupItem: async (query: string) => {
      const q = query.trim().toUpperCase();
      return (
        Object.values(ITEMS).find(
          (i) => i.sku.toUpperCase() === q || i.name.toUpperCase() === q
        ) ?? null
      );
    },
    // Bentuk asli lookupBarcodes: Map<barcode, hit>.
    lookupBarcodes: async (codes: string[]) =>
      new Map(
        codes
          .filter((c) => c in barcodeHits)
          .map((c) => [c, { barcode: c, ...(barcodeHits[c] as Record<string, unknown>) }])
      ),
  };
}

describe("validateTemplateRows", () => {
  it("baris tanpa barcode OK dengan qty dari kolom", async () => {
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "PRN001", qty: 5, gerai: "Bekasi Selatan" })],
      depsWith()
    );
    expect(out).toHaveLength(1);
    expect(out[0].ok).toBe(true);
    expect(out[0].itemId).toBe("item-prn");
    expect(out[0].qty).toBe(5);
    expect(out[0].jenisStok).toBe("BARU");
    expect(out[0].tanggal).toBe("2026-12-10");
  });

  it("baris ber-barcode qty dipaksa 1 + catatan bila kolom Qty beda", async () => {
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "PRN001", qty: 3, barcode: "A1001" })],
      depsWith()
    );
    expect(out[0].ok).toBe(true);
    expect(out[0].qty).toBe(1);
    expect(out[0].notes).toContain("Qty kolom diabaikan — baris ber-barcode dihitung 1 unit");
  });

  it("barcode terkirim OK dengan catatan kembali", async () => {
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "KIP001", barcode: "B2002" })],
      depsWith({
        B2002: { status: "terkirim", item_name: "Kipas Angin Wall 18\" Regency", gerai_terakhir: "Cikarang" },
      })
    );
    expect(out[0].ok).toBe(true);
    expect(out[0].notes).toContain("unit kembali (dulu terkirim ke Cikarang)");
  });

  it("referensi (nomor PO) diteruskan dari baris template", async () => {
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "PRN001", qty: 1, barcode: "A1001", referensi: "PO 3100011667" })],
      depsWith()
    );
    expect(out).toHaveLength(1);
    expect(out[0].ok).toBe(true);
    expect(out[0].referensi).toBe("PO 3100011667");
  });

  it("tanggalDefault: tanggal kosong bukan error, ada catatan dipakai tanggal hari ini", async () => {
    const { todayLocalDate } = await import("./format.js");
    const out = await validateTemplateRows(
      [
        row({
          line: 2,
          namaSku: "PRN001",
          qty: 1,
          barcode: "A1001",
          tanggal: todayLocalDate(),
          tanggalDefault: true,
        }),
      ],
      depsWith()
    );
    expect(out).toHaveLength(1);
    expect(out[0].ok).toBe(true);
    expect(out[0].tanggal).toBe(todayLocalDate());
    expect(out[0].notes).toContain("tanggal kosong — dipakai tanggal hari ini");
  });

  it("barcode di_gudang ditolak dengan nama barang + kondisi", async () => {
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "PRN001", barcode: "A1001" })],
      depsWith({
        A1001: { status: "di_gudang", item_name: "Printer Barcode TTP-244", kondisi: "BARU" },
      })
    );
    expect(out[0].ok).toBe(false);
    expect(out[0].errors.join(" ")).toContain("sudah di gudang");
    expect(out[0].errors.join(" ")).toContain("Printer Barcode TTP-244");
    expect(out[0].errors.join(" ")).toContain("BARU");
  });

  it("barcode dobel di dalam file ditolak di baris kedua", async () => {
    const out = await validateTemplateRows(
      [
        row({ line: 2, namaSku: "PRN001", barcode: "A1001" }),
        row({ line: 3, namaSku: "PRN001", barcode: "A1001" }),
      ],
      depsWith()
    );
    expect(out[0].ok).toBe(true);
    expect(out[1].ok).toBe(false);
    expect(out[1].errors.join(" ")).toContain("dobel di dalam file");
    expect(out[1].errors.join(" ")).toContain("baris 2");
  });

  it("barang tidak dikenal/ambigu ditolak", async () => {
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "TIDAK-ADA" })],
      depsWith()
    );
    expect(out[0].ok).toBe(false);
    expect(out[0].errors).toContain("barang tidak dikenal/ambigu");
  });

  it("jenis stok dan tanggal tidak valid ditolak; qty 0 tanpa barcode ditolak", async () => {
    const out = await validateTemplateRows(
      [
        row({ line: 2, namaSku: "PRN001", jenisStok: "BEKAS" }),
        row({ line: 3, namaSku: "PRN001", tanggal: "32-13-2026" }),
        row({ line: 4, namaSku: "PRN001", qty: 0 }),
      ],
      depsWith()
    );
    expect(out[0].errors).toContain("jenis stok harus BARU / RETUR / UNREADY");
    expect(out[1].errors).toContain("tanggal tidak valid");
    expect(out[2].errors).toContain("Qty harus lebih dari 0");
    expect(out.every((r) => !r.ok)).toBe(true);
  });

  it("lookup barcode gagal jaringan tidak membuat baris lolos diam-diam", async () => {
    const deps: TemplateLookupDeps = {
      lookupItem: async () => ITEMS.PRN001,
      lookupBarcodes: async () => {
        throw new Error("jaringan putus");
      },
    };
    await expect(
      validateTemplateRows([row({ line: 2, namaSku: "PRN001", barcode: "A1001" })], deps)
    ).rejects.toThrow("jaringan putus");
  });

  it("barcode di_gudang di pasangan (kondisi sama) DIIZINKAN + catatan info", async () => {
    const pairs = new Map([
      ["in-gree", "out-gree"],
      ["out-gree", "in-gree"],
    ]);
    const deps = depsWith({
      P1: { status: "di_gudang", item_id: "out-gree", item_name: "AC_Outdoor_1_PK_Gree", kondisi: "BARU" },
    });
    deps.pairs = pairs;
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "ACI007", barcode: "P1" })],
      deps
    );
    expect(out[0].ok).toBe(true);
    expect(out[0].notes).toContain(
      "juga terdaftar di AC_Outdoor_1_PK_Gree (BARU) — barang pasangan"
    );
  });

  it("barcode di_gudang di pasangan tapi kondisi beda → tetap ditolak", async () => {
    const pairs = new Map([
      ["in-gree", "out-gree"],
      ["out-gree", "in-gree"],
    ]);
    const deps = depsWith({
      P1: { status: "di_gudang", item_id: "out-gree", item_name: "AC_Outdoor_1_PK_Gree", kondisi: "RETUR" },
    });
    deps.pairs = pairs;
    const out = await validateTemplateRows(
      [row({ line: 2, namaSku: "ACI007", barcode: "P1" })],
      deps
    );
    expect(out[0].ok).toBe(false);
    expect(out[0].errors.join(" ")).toContain("sudah di gudang");
    expect(out[0].errors.join(" ")).toContain("AC_Outdoor_1_PK_Gree");
  });
});

describe("groupValidatedRows", () => {
  const okRow = (partial: Partial<TemplateValidatedRow>): TemplateValidatedRow => ({
    rowNumber: 2,
    itemId: "item-prn",
    itemSku: "PRN001",
    itemName: "Printer Barcode TTP-244",
    jenisStok: "BARU",
    tanggal: "2026-12-10",
    gerai: "Bekasi Selatan",
    qty: 1,
    barcode: null,
    referensi: "",
    ok: true,
    errors: [],
    notes: [],
    ...partial,
  });

  it("mengelompokkan per (tanggal, jenisStok, gerai) dan mengagregasi item yang sama", () => {
    const groups = groupValidatedRows([
      okRow({ rowNumber: 2, qty: 5 }),
      okRow({ rowNumber: 3, qty: 2, barcode: "A1001" }),
      okRow({ rowNumber: 4, itemId: "item-kip", itemName: "Kipas Angin Wall 18\" Regency", qty: 1, barcode: "B2002" }),
      okRow({ rowNumber: 5, qty: 4, gerai: "Cikarang" }),
      okRow({ rowNumber: 6, qty: 1, tanggal: "2026-12-11" }),
    ]);
    expect(groups).toHaveLength(3);
    const main = groups.find((g) => g.gerai === "Bekasi Selatan" && g.tanggal === "2026-12-10");
    expect(main).toBeDefined();
    expect(main!.items).toHaveLength(2);
    const prn = main!.items.find((i) => i.itemId === "item-prn");
    expect(prn!.qty).toBe(7);
    expect(prn!.barcodes).toEqual(["A1001"]);
    const kip = main!.items.find((i) => i.itemId === "item-kip");
    expect(kip!.qty).toBe(1);
    expect(kip!.barcodes).toEqual(["B2002"]);
  });

  it("baris error / tanpa item tidak masuk kelompok", () => {
    const groups = groupValidatedRows([
      okRow({ rowNumber: 2, ok: false, errors: ["barang tidak dikenal/ambigu"] }),
      okRow({ rowNumber: 3, itemId: null }),
    ]);
    expect(groups).toHaveLength(0);
  });

  it("referensi berbeda (PO berbeda) = kelompok/transaksi berbeda", () => {
    const groups = groupValidatedRows([
      okRow({ rowNumber: 2, referensi: "3100011667" }),
      okRow({ rowNumber: 3, referensi: "3100011667", qty: 2 }),
      okRow({ rowNumber: 4, referensi: "3100011734" }),
      okRow({ rowNumber: 5, referensi: "" }),
    ]);
    expect(groups).toHaveLength(3);
    const po1 = groups.find((g) => g.referensi === "3100011667");
    expect(po1).toBeDefined();
    expect(po1!.items).toHaveLength(1);
    expect(po1!.items[0].qty).toBe(3);
    expect(groups.find((g) => g.referensi === "3100011734")).toBeDefined();
    expect(groups.find((g) => g.referensi === "")).toBeDefined();
  });
});

describe("saveMasukBarcodes", () => {
  const groups = [
    { itemId: "item-prn", barcodes: ["A1001", "A1002"], kondisi: "BARU" as const },
    { itemId: "item-kip", barcodes: ["B2002"], kondisi: "RETUR" as const },
  ];

  it("mengirim baris flat per barcode dan menghitung saved dari inserted+updated", async () => {
    const seen: Parameters<SaveUnitBarcodesFn>[0][] = [];
    const saveFn: SaveUnitBarcodesFn = async (rows) => {
      seen.push(rows);
      return { inserted: rows.length, updated: 0, skipped: [] };
    };
    const out = await saveMasukBarcodes(saveFn, "tx-1", groups);
    expect(out).toEqual({ saved: 3, failed: [] });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual([
      { barcode: "A1001", item_id: "item-prn", kondisi: "BARU", masuk_transaction_id: "tx-1" },
      { barcode: "A1002", item_id: "item-prn", kondisi: "BARU", masuk_transaction_id: "tx-1" },
    ]);
    expect(seen[1]).toEqual([
      { barcode: "B2002", item_id: "item-kip", kondisi: "RETUR", masuk_transaction_id: "tx-1" },
    ]);
  });

  it("skipped 'BARCODE: alasan' jadi daftar failed; tidak throw", async () => {
    const saveFn: SaveUnitBarcodesFn = async (rows) =>
      rows[0].item_id === "item-prn"
        ? { inserted: 1, updated: 0, skipped: ["A1002: duplicate key value"] }
        : { inserted: 1, updated: 0, skipped: [] };
    const out = await saveMasukBarcodes(saveFn, "tx-1", groups);
    expect(out.saved).toBe(2);
    expect(out.failed).toEqual([{ barcode: "A1002", reason: "duplicate key value" }]);
  });

  it("saveFn yang throw mengubah semua barcode grup itu jadi failed, bukan throw", async () => {
    const saveFn: SaveUnitBarcodesFn = async () => {
      throw new Error("jaringan putus");
    };
    const out = await saveMasukBarcodes(saveFn, "tx-1", groups);
    expect(out.saved).toBe(0);
    expect(out.failed).toHaveLength(3);
    expect(out.failed.every((f) => f.reason === "jaringan putus")).toBe(true);
  });
});
