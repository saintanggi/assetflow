import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { markBarcodesShipped, registerShippedBarcodes } from "../../lib/unitBarcodes";
import {
  collectBarcodes,
  collectBarcodesWithQty,
  collectBarcodesWithQtySequential,
  collectShipmentBarcodeCandidates,
  formatUnmarkedBarcodeWarning,
  markAndRegisterShippedBarcodesBestEffort,
  markShippedBarcodesBestEffort,
} from "./markShippedBarcodes";

// Logika murni unitBarcodes dipakai apa adanya; hanya fungsi DB-nya
// yang di-mock supaya tes helper ini terisolasi dari Supabase.
vi.mock("../../lib/unitBarcodes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/unitBarcodes")>();
  return { ...actual, markBarcodesShipped: vi.fn(), registerShippedBarcodes: vi.fn() };
});

const markMock = vi.mocked(markBarcodesShipped);
const registerMock = vi.mocked(registerShippedBarcodes);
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

describe("collectShipmentBarcodeCandidates (barcode terkirim otomatis)", () => {
  it("cap qty per baris; token bukan barcode menempati slot unitnya lalu dibuang", () => {
    const got = collectShipmentBarcodeCandidates([
      { barcode: "SUDAH\nBC-2\nBC-3", qty: 2, itemId: "i1", kondisi: "BARU" },
      { barcode: "BC-4\nBC-5", qty: 1, itemId: "i2", kondisi: "RETUR" },
    ]);
    // qty 2 baris pertama: slot unit 1 = SUDAH (bukan barcode), unit 2 = BC-2;
    // BC-3 milik unit yang tidak terkirim, tidak ikut.
    expect(got).toEqual([
      { barcode: "BC-2", itemId: "i1", kondisi: "BARU" },
      { barcode: "BC-4", itemId: "i2", kondisi: "RETUR" },
    ]);
  });

  it("pasangan AC barcode sama dua barang: dua kandidat, satu per barang", () => {
    const got = collectShipmentBarcodeCandidates([
      { barcode: "P1", qty: 1, itemId: "IN", kondisi: "BARU" },
      { barcode: "P1", qty: 1, itemId: "OUT", kondisi: "BARU" },
    ]);
    expect(got).toHaveLength(2);
  });

  it("mode sequential: excess mengambil kode berikutnya, tidak tumpang tindih pending", () => {
    const codes = Array.from({ length: 10 }, (_, i) => `BC-${i + 1}`).join("\n");
    const got = collectShipmentBarcodeCandidates(
      [
        { barcode: codes, qty: 6, itemId: "i1", kondisi: "BARU" },
        { barcode: codes, qty: 4, itemId: "i1", kondisi: "BARU" },
      ],
      "sequential"
    );
    expect(got.map((c) => c.barcode)).toHaveLength(10);
    expect(new Set(got.map((c) => c.barcode)).size).toBe(10);
  });
});

describe("markAndRegisterShippedBarcodesBestEffort (barcode terkirim otomatis)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("menandai + mendaftarkan yang belum terdaftar; unknown tidak lagi menyebut yang baru didaftarkan", async () => {
    markMock.mockResolvedValue({
      marked: ["BC-1"],
      unknown: ["BC-2"],
      alreadyShipped: [],
      failed: [],
    });
    registerMock.mockResolvedValue({
      registered: ["BC-2"],
      skippedJunk: [],
      skippedConflict: [],
      alreadyRegistered: ["BC-1"],
      failed: [],
    });
    const result = await markAndRegisterShippedBarcodesBestEffort(
      db,
      [{ barcode: "BC-1\nBC-2", qty: 2, itemId: "i1", kondisi: "RETUR" }],
      TXN,
      "Bekasi",
      { referensi: "A2610291919" }
    );
    expect(markMock).toHaveBeenCalledWith(db, ["BC-1", "BC-2"], TXN, "Bekasi", undefined);
    expect(registerMock).toHaveBeenCalledWith(
      db,
      [
        { barcode: "BC-1", itemId: "i1", kondisi: "RETUR" },
        { barcode: "BC-2", itemId: "i1", kondisi: "RETUR" },
      ],
      { keluar_transaction_id: TXN, gerai: "Bekasi", referensi: "A2610291919" }
    );
    expect(result?.unknown).toEqual([]);
    expect(result?.registered).toEqual(["BC-2"]);
    expect(formatUnmarkedBarcodeWarning(result!)).toBeNull();
  });

  it("hanya token bukan barcode: null, tidak ada panggilan DB", async () => {
    const result = await markAndRegisterShippedBarcodesBestEffort(
      db,
      [{ barcode: "SUDAH\nTANPA BARCODE", qty: 2, itemId: "i1", kondisi: "BARU" }],
      TXN,
      "Bekasi"
    );
    expect(result).toBeNull();
    expect(markMock).not.toHaveBeenCalled();
    expect(registerMock).not.toHaveBeenCalled();
  });

  it("pendaftaran gagal izin RLS: dilaporkan di hasil + peringatan menyebut izin", async () => {
    markMock.mockResolvedValue({
      marked: [],
      unknown: ["BC-2"],
      alreadyShipped: [],
      failed: [],
    });
    registerMock.mockResolvedValue({
      registered: [],
      skippedJunk: [],
      skippedConflict: [],
      alreadyRegistered: [],
      failed: ["BC-2"],
      error: "new row violates row-level security policy",
    });
    const result = await markAndRegisterShippedBarcodesBestEffort(
      db,
      [{ barcode: "BC-2", qty: 1, itemId: "i1", kondisi: "BARU" }],
      TXN,
      "Bekasi"
    );
    expect(result?.registerFailed).toEqual(["BC-2"]);
    const msg = formatUnmarkedBarcodeWarning(result!);
    expect(msg).toContain("BC-2");
    expect(msg).toContain("gagal didaftarkan ke Daftar Barcode");
    expect(msg).toContain("inventory.manage/inventory.adjust");
  });

  it("konflik pemilik lain diperingatkan sebagai konflik, bukan tidak dikenal", async () => {
    markMock.mockResolvedValue({
      marked: [],
      unknown: ["BC-9"],
      alreadyShipped: [],
      failed: [],
    });
    registerMock.mockResolvedValue({
      registered: [],
      skippedJunk: [],
      skippedConflict: ["BC-9"],
      alreadyRegistered: [],
      failed: [],
    });
    const result = await markAndRegisterShippedBarcodesBestEffort(
      db,
      [{ barcode: "BC-9", qty: 1, itemId: "i1", kondisi: "BARU" }],
      TXN,
      "Bekasi"
    );
    expect(result?.unknown).toEqual([]);
    expect(result?.registerConflict).toEqual(["BC-9"]);
    expect(formatUnmarkedBarcodeWarning(result!)).toContain("barang/kondisi lain");
  });
});
