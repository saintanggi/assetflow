// Tes helper tampilan pratinjau Upload Dokumen: ringkasan baris dibaca dan
// pengelompokan baris yang sudah ada di sistem (dilewati).
import { describe, expect, it } from "vitest";
import type { ParsedShippingRow } from "./shippingUpload";
import { classifyUnmatchedItems,
  formatImportSheetNote, formatSkippedSheetsNote, formatUploadPreviewSummary, groupSkippedRows } from "./uploadPreview";

let rowNo = 1;
/** Baris file hasil parse, dengan nilai bawaan yang bisa ditimpa per tes. */
function row(partial: Partial<ParsedShippingRow>): ParsedShippingRow {
  return {
    rowNo: rowNo++,
    date: "2026-11-30",
    dateExplicit: true,
    ticket: "A2611300001",
    branch: "Klaten Utara FM",
    branchCode: "1401007",
    itemName: "PRINTER TSC",
    qty: 1,
    qtyExplicit: true,
    qtyUnreadable: false,
    hasBarcode: false,
    ket: "",
    resi: "",
    barcode: "",
    typeBarang: "",
    statusRequest: "",
    statusAset: "ASSET BARU",
    terkirim: "TERKIRIM",
    ...partial,
  };
}

describe("formatUploadPreviewSummary", () => {
  it("semua baris sudah ada di sistem (kept=0, skipped=115)", () => {
    expect(formatUploadPreviewSummary("30 NOV", 0, 115)).toBe(
      "Sheet 30 NOV — 115 baris dibaca: 0 baris baru akan diimpor, " +
        "115 baris sudah ada di sistem (dilewati).",
    );
  });

  it("campuran baris baru dan baris dilewati: total = kept + skipped", () => {
    expect(formatUploadPreviewSummary("01 DES", 40, 5)).toBe(
      "Sheet 01 DES — 45 baris dibaca: 40 baris baru akan diimpor, " +
        "5 baris sudah ada di sistem (dilewati).",
    );
  });

  it("nama sheet kosong tidak menampilkan 'Sheet  —' yang menggantung", () => {
    expect(formatUploadPreviewSummary("", 10, 0)).toBe(
      "10 baris dibaca: 10 baris baru akan diimpor, " +
        "0 baris sudah ada di sistem (dilewati).",
    );
    expect(formatUploadPreviewSummary("   ", 10, 0)).not.toContain("Sheet");
    expect(formatUploadPreviewSummary(null, 10, 0)).not.toContain("Sheet");
    expect(formatUploadPreviewSummary(undefined, 10, 0)).not.toContain("Sheet");
  });
});

describe("groupSkippedRows", () => {
  it("kept=0: nama barang tetap muncul dari baris yang dilewati", () => {
    // Skenario file November yang semuanya sudah ada di sistem: tidak ada
    // baris baru, tapi nama barangnya harus tetap terlihat di pratinjau.
    const skipped = [
      row({ itemName: "PRINTER TSC", qty: 2 }),
      row({ itemName: "KURSI TRAINING", qty: 5, statusAset: "ASSET RETUR" }),
      row({ itemName: "PRINTER TSC", qty: 1 }),
    ];
    const groups = groupSkippedRows(skipped);
    expect(groups.map((g) => g.itemName)).toEqual(["KURSI TRAINING", "PRINTER TSC"]);
    expect(groups.find((g) => g.itemName === "PRINTER TSC")).toMatchObject({
      kodeKondisi: "STOK-BARU",
      statusLabel: "ASSET BARU",
      qty: 3,
      rowCount: 2,
    });
    expect(groups.find((g) => g.itemName === "KURSI TRAINING")).toMatchObject({
      kodeKondisi: "STOK-RETUR",
      statusLabel: "ASSET RETUR",
      qty: 5,
      rowCount: 1,
    });
  });

  it("blok merge QTY 23 untuk 23 baris tetap 23, bukan 45", () => {
    // Baris pertama membawa QTY 23 (satu sel merge), 22 baris lanjutan
    // kosong tapi ber-barcode (qty mentah per baris = 1). Menjumlah qty
    // mentah akan menghasilkan 23 + 22 = 45 — itu yang tidak boleh terjadi.
    const skipped = [
      row({
        itemName: "KURSI TRAINING",
        qty: 23,
        qtyExplicit: true,
        hasBarcode: true,
        barcode: "BC-KURSI-0",
        statusAset: "ASSET RETUR",
      }),
      ...Array.from({ length: 22 }, (_, i) =>
        row({
          itemName: "KURSI TRAINING",
          qty: 1,
          qtyExplicit: false,
          hasBarcode: true,
          barcode: `BC-KURSI-${i + 1}`,
          statusAset: "",
        }),
      ),
    ];
    expect(skipped.reduce((s, r) => s + r.qty, 0)).toBe(45); // qty mentah memang 45
    const groups = groupSkippedRows(skipped);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      itemName: "KURSI TRAINING",
      kodeKondisi: "STOK-RETUR",
      qty: 23,
      rowCount: 23,
    });
    // Baris asli tidak diubah oleh pengelompokan (hanya tampilan).
    expect(skipped[1].statusAset).toBe("");
  });

  it("status asset berbeda untuk barang yang sama dipisah", () => {
    const groups = groupSkippedRows([
      row({ itemName: "MONITOR LG", qty: 2, statusAset: "ASSET BARU" }),
      row({ itemName: "MONITOR LG", qty: 3, statusAset: "ASSET RETUR" }),
      row({ itemName: "MONITOR LG", qty: 4, statusAset: "ASSET UNREADY" }),
    ]);
    expect(groups).toHaveLength(3);
    expect(groups.map((g) => [g.statusLabel, g.qty])).toEqual([
      ["ASSET BARU", 2],
      ["ASSET RETUR", 3],
      ["ASSET UNREADY", 4],
    ]);
  });

  it("nama beda kapital/underscore/spasi digabung jadi satu kelompok", () => {
    const groups = groupSkippedRows([
      row({ itemName: "MONITOR_PC_LG 19M38A", qty: 1 }),
      row({ itemName: "Monitor PC LG 19M38A", qty: 1 }),
      row({ itemName: "monitor  pc_lg 19m38a", qty: 1 }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].qty).toBe(3);
    expect(groups[0].rowCount).toBe(3);
  });

  it("blok merge yang nama lanjutannya beda kapital/underscore tetap qty blok", () => {
    const skipped = [
      row({ itemName: "KURSI_TRAINING", qty: 23, qtyExplicit: true, hasBarcode: true, barcode: "BC-0" }),
      ...Array.from({ length: 22 }, (_, i) =>
        row({
          itemName: "Kursi Training",
          qty: 1,
          qtyExplicit: false,
          hasBarcode: true,
          barcode: `BC-${i + 1}`,
        }),
      ),
    ];
    const groups = groupSkippedRows(skipped);
    expect(groups).toHaveLength(1);
    expect(groups[0].qty).toBe(23);
    expect(groups[0].rowCount).toBe(23);
  });

  it("urut nama barang, dan baris kosong menghasilkan kelompok kosong", () => {
    expect(groupSkippedRows([])).toEqual([]);
    const groups = groupSkippedRows([
      row({ itemName: "TIMBANGAN TOLEDO", qty: 1 }),
      row({ itemName: "APAR 3 KG", qty: 1 }),
      row({ itemName: "KIPAS SEKAI", qty: 1 }),
    ]);
    expect(groups.map((g) => g.itemName)).toEqual([
      "APAR 3 KG",
      "KIPAS SEKAI",
      "TIMBANGAN TOLEDO",
    ]);
  });
});

describe("formatImportSheetNote (audit upload 15 Des 2026)", () => {
  it("menyebut sheet diproses dan sheet lain yang belum diimpor", () => {
    expect(formatImportSheetNote("15 DES", ["14 DES", "13 DES"])).toBe(
      ' Sheet yang diproses: "15 DES". Sheet lain belum diimpor: "14 DES", "13 DES" — pilih sheet itu lalu impor lagi bila datanya juga harus masuk.',
    );
    expect(formatImportSheetNote("PENGIRIMAN", [])).toBe(' Sheet yang diproses: "PENGIRIMAN".');
    expect(formatImportSheetNote("", [])).toBe("");
  });
});

describe("formatSkippedSheetsNote (audit upload 15 Des 2026)", () => {
  it("menyebut sheet terlewat beserta alasannya", () => {
    expect(
      formatSkippedSheetsNote([
        { name: "Sheet1", reason: "bukan tabel pengiriman" },
        { name: "ARSIP", reason: "tidak ada baris data" },
      ]),
    ).toBe('Sheet tidak diproses: "Sheet1" (bukan tabel pengiriman), "ARSIP" (tidak ada baris data).');
    expect(formatSkippedSheetsNote([])).toBe("");
  });
});

describe("classifyUnmatchedItems (audit upload 15 Des 2026)", () => {
  it("barang nonaktif dibedakan dari tidak ada di master", () => {
    const got = classifyUnmatchedItems(
      ["KABEL LAMA", "BARANG ANEH", "KABEL"],
      new Set(["kabel"]),
      new Set(["kabel lama"]),
    );
    expect(got.inactive).toEqual(["KABEL LAMA"]);
    expect(got.missing).toEqual(["BARANG ANEH"]);
  });
});
