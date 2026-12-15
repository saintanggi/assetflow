import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { markBarcodesShipped } from "../../lib/unitBarcodes";
import {
  collectBarcodes,
  collectBarcodesWithQty,
  collectBarcodesWithQtySequential,
  formatUnmarkedBarcodeWarning,
  markShippedBarcodesBestEffort,
} from "./markShippedBarcodes";

// src/lib/unitBarcodes.ts sudah ada — mock biasa (tanpa virtual) supaya tes
// helper ini tetap terisolasi dari implementasi aslinya.
vi.mock("../../lib/unitBarcodes", () => ({ markBarcodesShipped: vi.fn() }));

const markMock = vi.mocked(markBarcodesShipped);
const db = {} as unknown as SupabaseClient;
const TXN = "aaaaaaaa-1111-2222-3333-444444444444";
const allMarked = { marked: ["BC-1", "BC-2"], unknown: [], alreadyShipped: [] };

describe("collectBarcodes", () => {
  it("memecah baris baru, trim, buang kosong, hilangkan duplikat", () => {
    expect(
      collectBarcodes(["BC-1\n BC-2 \n\nBC-1", null, undefined, "", "BC-3\nBC-2"])
    ).toEqual(["BC-1", "BC-2", "BC-3"]);
  });

  it("mengembalikan array kosong bila tidak ada kode", () => {
    expect(collectBarcodes([null, undefined, "", "  \n  "])).toEqual([]);
  });
});

describe("collectBarcodesWithQty", () => {
  it("kirim sebagian: hanya sebanyak qty kirim per baris yang diambil", () => {
    expect(
      collectBarcodesWithQty([
        { barcode: "BC-1\nBC-2\nBC-3\nBC-4\nBC-5", qty: 2 },
        { barcode: "BC-6\nBC-7", qty: 2 },
      ])
    ).toEqual(["BC-1", "BC-2", "BC-6", "BC-7"]);
  });

  it("qty melebihi jumlah kode: semua kode baris itu diambil", () => {
    expect(collectBarcodesWithQty([{ barcode: "BC-1\nBC-2", qty: 5 }])).toEqual([
      "BC-1",
      "BC-2",
    ]);
  });

  it("qty 0 / kosong dan duplikat antar baris: tidak ada kode yang diambil dari baris itu, duplikat sekali saja", () => {
    expect(
      collectBarcodesWithQty([
        { barcode: "BC-1\nBC-2", qty: 0 },
        { barcode: null, qty: 3 },
        { barcode: "BC-2\nBC-3", qty: 2 },
      ])
    ).toEqual(["BC-2", "BC-3"]);
  });
});

describe("markShippedBarcodesBestEffort", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("memanggil markBarcodesShipped dengan kode, id transaksi OUT, dan gerai", async () => {
    markMock.mockResolvedValue(allMarked);
    const result = await markShippedBarcodesBestEffort(db, ["BC-1", "BC-2"], TXN, "Bekasi");
    expect(markMock).toHaveBeenCalledTimes(1);
    expect(markMock).toHaveBeenCalledWith(db, ["BC-1", "BC-2"], TXN, "Bekasi", undefined);
    expect(result).toEqual(allMarked);
  });

  it("tidak memanggil apa-apa bila tidak ada barcode", async () => {
    await expect(markShippedBarcodesBestEffort(db, [], TXN, "Bekasi")).resolves.toBeNull();
    expect(markMock).not.toHaveBeenCalled();
  });

  it("error markBarcodesShipped dilaporkan sebagai failed (pengiriman tetap sukses)", async () => {
    markMock.mockRejectedValue(new Error("db down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      markShippedBarcodesBestEffort(db, ["BC-1"], TXN, "Bekasi")
    ).resolves.toEqual({ marked: [], unknown: [], alreadyShipped: [], failed: ["BC-1"] });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("meneruskan null bila id transaksi OUT tidak tersedia", async () => {
    markMock.mockResolvedValue({ marked: ["BC-1"], unknown: [], alreadyShipped: [] });
    const result = await markShippedBarcodesBestEffort(db, ["BC-1"], null, null);
    expect(markMock).toHaveBeenCalledWith(db, ["BC-1"], null, null, undefined);
    expect(result?.marked).toEqual(["BC-1"]);
  });

  it("meneruskan rincian kode yang tidak ketemu supaya pemanggil bisa memperingatkan", async () => {
    markMock.mockResolvedValue({
      marked: ["BC-1"],
      unknown: ["BC-X"],
      alreadyShipped: ["BC-9"],
    });
    const result = await markShippedBarcodesBestEffort(db, ["BC-1", "BC-X", "BC-9"], TXN, "Bekasi");
    expect(result?.unknown).toEqual(["BC-X"]);
    expect(result?.alreadyShipped).toEqual(["BC-9"]);
  });
});

describe("formatUnmarkedBarcodeWarning", () => {
  it("null bila semua kode berhasil ditandai", () => {
    expect(formatUnmarkedBarcodeWarning(allMarked)).toBeNull();
  });

  it("menyebut kode yang tidak dikenal dan yang sudah terkirim", () => {
    const msg = formatUnmarkedBarcodeWarning({
      marked: ["BC-1"],
      unknown: ["BC-X", "BC-Y"],
      alreadyShipped: ["BC-9"],
    });
    expect(msg).toContain("BC-X");
    expect(msg).toContain("BC-Y");
    expect(msg).toContain("BC-9");
    expect(msg).toContain("tidak dikenal");
    expect(msg).toContain("sudah terkirim sebelumnya");
  });
});

describe("collectBarcodesWithQtySequential (audit upload 15 Des 2026)", () => {
  it("barcode excess pelunasan tertandai semua, tidak tumpang tindih pasangan pending", () => {
    // Line qty 10, pending sisa 6, excess 4, 10 barcode: pasangan pending
    // mengambil 6 kode pertama, pasangan excess harus mengambil 4 berikutnya.
    const codes = Array.from({ length: 10 }, (_, i) => `BC-${i + 1}`).join("\n");
    const got = collectBarcodesWithQtySequential([
      { barcode: codes, qty: 6 },
      { barcode: codes, qty: 4 },
    ]);
    expect(got).toHaveLength(10);
    expect(new Set(got).size).toBe(10);
  });
});

describe("kegagalan penandaan dilaporkan (audit upload 15 Des 2026)", () => {
  it("error markBarcodesShipped mengembalikan failed, bukan null diam-diam", async () => {
    markMock.mockRejectedValue(new Error("db down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await markShippedBarcodesBestEffort(db, ["BC-1", "BC-2"], TXN, "Bekasi");
    expect(result?.failed).toEqual(["BC-1", "BC-2"]);
    warn.mockRestore();
  });

  it("peringatan menyebut kode yang gagal ditandai", () => {
    const msg = formatUnmarkedBarcodeWarning({
      marked: [],
      unknown: [],
      alreadyShipped: [],
      failed: ["BC-7"],
    });
    expect(msg).toContain("BC-7");
    expect(msg).toContain("gagal ditandai");
  });
});
