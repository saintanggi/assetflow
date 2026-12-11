import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const ROWS = [
  {
    item_id: "item-1",
    item_name: 'Kipas Angin Wall 18" Regency',
    item_sku: "KIP-001",
    kondisi: "BARU",
    stok_live: 10,
    di_gudang: 8,
    terkirim: 2,
    searchText: 'kipas angin wall 18" regency kip-001',
  },
  {
    item_id: "item-1",
    item_name: 'Kipas Angin Wall 18" Regency',
    item_sku: "KIP-001",
    kondisi: "RETUR",
    stok_live: 3,
    di_gudang: 0,
    terkirim: 1,
    searchText: 'kipas angin wall 18" regency kip-001',
  },
  {
    item_id: "item-2",
    item_name: "Speaker PC",
    item_sku: "SPK-001",
    kondisi: "BARU",
    stok_live: 5,
    di_gudang: 5,
    terkirim: 0,
    searchText: "speaker pc spk-001",
  },
];

const PAIR_UNITS = [
  {
    barcode: "BC-001",
    status: "di_gudang",
    gerai_terakhir: null,
    referensi: "PO 3100011965",
    masuk_tanggal: "2026-11-10",
    keluar_tanggal: null,
  },
  {
    barcode: "BC-002",
    status: "terkirim",
    gerai_terakhir: "Jakarta Sortation",
    referensi: null,
    masuk_tanggal: "2026-11-10",
    keluar_tanggal: "2026-11-20",
  },
];

const mocks = vi.hoisted(() => ({
  loadDaftarBarcodeData: vi.fn(),
  fetchPairUnits: vi.fn(),
  buildDaftarBarcodeRows: vi.fn(),
  summarizeDaftarBarcode: vi.fn(),
  filterDaftarBarcodeRows: vi.fn(),
  paginateRows: vi.fn(),
  slicePairUnits: vi.fn(),
  validateTambahBarcode: vi.fn(),
  validateRegistrasiTemplateRows: vi.fn(),
  lookupBarcodes: vi.fn(),
  lookupItemBySkuOrName: vi.fn(),
  saveUnitBarcodes: vi.fn(),
  parseTemplateFile: vi.fn(),
  downloadBarcodeTemplate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

// Mock lib daftarBarcode dengan implementasi sederhana yang mengikuti
// kontrak (filter/paginasi/slice benar-benar jalan di atas fixture).
vi.mock("../lib/daftarBarcode", () => ({
  loadDaftarBarcodeData: mocks.loadDaftarBarcodeData,
  fetchPairUnits: mocks.fetchPairUnits,
  buildDaftarBarcodeRows: mocks.buildDaftarBarcodeRows,
  summarizeDaftarBarcode: mocks.summarizeDaftarBarcode,
  filterDaftarBarcodeRows: mocks.filterDaftarBarcodeRows,
  paginateRows: mocks.paginateRows,
  slicePairUnits: mocks.slicePairUnits,
  validateTambahBarcode: mocks.validateTambahBarcode,
  validateRegistrasiTemplateRows: mocks.validateRegistrasiTemplateRows,
}));

vi.mock("../lib/unitBarcodes", () => ({
  lookupBarcodes: mocks.lookupBarcodes,
  lookupItemBySkuOrName: mocks.lookupItemBySkuOrName,
  saveUnitBarcodes: mocks.saveUnitBarcodes,
  parseTemplateFile: mocks.parseTemplateFile,
  downloadBarcodeTemplate: mocks.downloadBarcodeTemplate,
  parsePastedBarcodes: (text: string) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const c = line.trim().toUpperCase();
      if (!c || seen.has(c)) continue;
      seen.add(c);
      out.push(c);
    }
    return out;
  },
  normalizeBarcode: (code: string) => code.trim().toUpperCase(),
}));

vi.mock("../lib/supabase", () => ({ supabase: {} }));

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

// BarcodeScanner asli memakai kamera (html5-qrcode) — di jsdom diganti tombol
// sederhana yang mensimulasikan satu hasil scan.
vi.mock("../components/BarcodeScanner", () => ({
  BarcodeScanner: ({
    open,
    onScan,
  }: {
    open: boolean;
    onScan: (code: string) => void;
  }) =>
    open ? (
      <button type="button" onClick={() => onScan("SCAN-001")}>
        Simulasikan scan
      </button>
    ) : null,
}));

const { DaftarBarcodePage } = await import("./DaftarBarcodePage");

function renderPage() {
  return render(
    <MemoryRouter>
      <DaftarBarcodePage />
    </MemoryRouter>
  );
}

describe("DaftarBarcodePage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadDaftarBarcodeData.mockResolvedValue({
      items: [],
      barcodes: [],
      balances: [],
    });
    mocks.buildDaftarBarcodeRows.mockReturnValue(ROWS);
    mocks.summarizeDaftarBarcode.mockImplementation((rows: typeof ROWS) => ({
      total_terdaftar: rows.reduce((a, r) => a + r.di_gudang + r.terkirim, 0),
      total_di_gudang: rows.reduce((a, r) => a + r.di_gudang, 0),
      total_terkirim: rows.reduce((a, r) => a + r.terkirim, 0),
      perlu_barcode: rows.filter((r) => r.stok_live > 0 && r.di_gudang === 0).length,
    }));
    mocks.filterDaftarBarcodeRows.mockImplementation(
      (
        rows: typeof ROWS,
        { query, kondisi, status }: { query: string; kondisi: string; status: string }
      ) => {
        const q = query.trim().toLowerCase();
        return rows.filter((r) => {
          if (q && !r.searchText.toLowerCase().includes(q)) return false;
          if (kondisi !== "SEMUA" && r.kondisi !== kondisi) return false;
          if (status === "PERLU_BARCODE" && !(r.stok_live > 0 && r.di_gudang === 0))
            return false;
          if (status === "DI_GUDANG" && !(r.di_gudang > 0)) return false;
          if (status === "TERKIRIM" && !(r.terkirim > 0)) return false;
          return true;
        });
      }
    );
    mocks.paginateRows.mockImplementation(
      (rows: typeof ROWS, page: number, pageSize: number) => {
        const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
        const safe = Math.min(Math.max(page, 1), totalPages);
        return {
          pageRows: rows.slice((safe - 1) * pageSize, safe * pageSize),
          totalPages,
          total: rows.length,
        };
      }
    );
    mocks.slicePairUnits.mockImplementation((units: unknown[], limit: number) => ({
      shown: units.slice(0, limit),
      remaining: Math.max(0, units.length - limit),
    }));
    mocks.fetchPairUnits.mockResolvedValue(PAIR_UNITS);
    mocks.lookupBarcodes.mockResolvedValue(new Map());
    mocks.validateTambahBarcode.mockImplementation(
      ({
        codes,
        existingByCode,
        stokLive,
        diGudangSaatIni,
      }: {
        codes: string[];
        existingByCode: Map<string, unknown>;
        stokLive: number;
        diGudangSaatIni: number;
      }) => {
        const rejected = codes
          .filter((c) => existingByCode.has(c))
          .map((c) => ({ code: c, reason: "sudah terdaftar" }));
        const valid = codes.filter((c) => !existingByCode.has(c));
        return {
          valid,
          rejected,
          pairNotes: [],
          overStockWarning: valid.length + diGudangSaatIni > stokLive,
        };
      }
    );
    mocks.saveUnitBarcodes.mockImplementation(async (_db: unknown, rows: unknown[]) => ({
      inserted: rows.length,
      updated: 0,
      skipped: [],
    }));
  });

  it("menampilkan kartu ringkasan + baris barang", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Total Barcode Terdaftar")).toBeInTheDocument();
    });
    // "Di Gudang"/"Terkirim" muncul 3x (kartu ringkasan, opsi filter, th);
    // "Perlu Barcode" 2x (kartu ringkasan, opsi filter).
    expect(screen.getAllByText("Di Gudang")).toHaveLength(3);
    expect(screen.getAllByText("Terkirim")).toHaveLength(3);
    expect(screen.getAllByText("Perlu Barcode")).toHaveLength(2);
    // total_terdaftar = (8+2)+(0+1)+(5+0) = 16; perlu_barcode = 1.
    expect(screen.getByText("16")).toBeInTheDocument();
    expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    expect(screen.getByText("SPK-001")).toBeInTheDocument();
    expect(screen.getByText(/Halaman 1 dari 1/)).toBeInTheDocument();
    expect(mocks.loadDaftarBarcodeData).toHaveBeenCalledTimes(1);
    expect(mocks.buildDaftarBarcodeRows).toHaveBeenCalledTimes(1);
  });

  it("pencarian memfilter baris dan mereset ke halaman 1", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Cari barang"), {
      target: { value: "speaker" },
    });
    await waitFor(() => {
      expect(screen.queryByText(/Kipas Angin Wall/)).not.toBeInTheDocument();
    });
    expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    expect(screen.getByText(/Halaman 1 dari 1/)).toBeInTheDocument();
    expect(mocks.filterDaftarBarcodeRows).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ query: "speaker" })
    );
  });

  it("filter kondisi RETUR hanya menampilkan baris RETUR", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Filter kondisi"), {
      target: { value: "RETUR" },
    });
    await waitFor(() => {
      expect(screen.queryByText("Speaker PC")).not.toBeInTheDocument();
    });
    expect(screen.getAllByText(/Kipas Angin Wall/).length).toBe(1);
    // Badge RETUR di baris + opsi RETUR di select.
    expect(screen.getAllByText("RETUR")).toHaveLength(2);
  });

  it("expand menampilkan unit beserta status, gerai, dan referensi", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    fireEvent.click(
      screen.getAllByRole("button", { name: /Tampilkan barcode/ })[0]
    );
    await waitFor(() => {
      expect(screen.getByText("BC-001")).toBeInTheDocument();
    });
    expect(screen.getByText("BC-002")).toBeInTheDocument();
    expect(screen.getByText("PO 3100011965")).toBeInTheDocument();
    expect(screen.getByText("Jakarta Sortation")).toBeInTheDocument();
    expect(screen.getByText("Di gudang")).toBeInTheDocument();
    // Badge "Terkirim" unit + label ringkasan + opsi filter + th tabel.
    expect(screen.getAllByText("Terkirim").length).toBeGreaterThanOrEqual(4);
    expect(mocks.fetchPairUnits).toHaveBeenCalledWith(
      expect.anything(),
      "item-1",
      "BARU"
    );
    // Tutup lalu buka lagi: tidak fetch ulang (hasil di-cache).
    fireEvent.click(
      screen.getByRole("button", { name: /Sembunyikan barcode/ })
    );
    fireEvent.click(
      screen.getAllByRole("button", { name: /Tampilkan barcode/ })[0]
    );
    await waitFor(() => {
      expect(screen.getByText("BC-001")).toBeInTheDocument();
    });
    expect(mocks.fetchPairUnits).toHaveBeenCalledTimes(1);
  });

  it("expand menampilkan 'dan X nomor lagi' bila unit lebih dari 100", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({
      barcode: `BC-${String(i + 1).padStart(3, "0")}`,
      status: "di_gudang",
      gerai_terakhir: null,
      referensi: null,
      masuk_tanggal: "2026-11-10",
      keluar_tanggal: null,
    }));
    mocks.fetchPairUnits.mockResolvedValueOnce(many);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    fireEvent.click(
      screen.getAllByRole("button", { name: /Tampilkan barcode/ })[0]
    );
    await waitFor(() => {
      expect(screen.getByText("dan 50 nomor lagi")).toBeInTheDocument();
    });
  });

  it("Tambah Barcode: tempel + scan lalu simpan menampilkan toast sukses", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Tambah barcode untuk Speaker PC/ })
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Tempel banyak barcode")).toBeInTheDocument();
    });
    // Scan satu kode.
    fireEvent.click(screen.getByRole("button", { name: /Scan/ }));
    fireEvent.click(screen.getByRole("button", { name: "Simulasikan scan" }));
    // Tempel dua kode lagi.
    fireEvent.change(screen.getByLabelText("Tempel banyak barcode"), {
      target: { value: "SPK-101\nSPK-102" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Tambah ke daftar" }));
    expect(screen.getByText("SCAN-001")).toBeInTheDocument();
    expect(screen.getByText("SPK-101")).toBeInTheDocument();
    expect(screen.getByText("SPK-102")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Simpan 3 barcode/ }));
    await waitFor(() => {
      expect(mocks.saveUnitBarcodes).toHaveBeenCalled();
    });
    const savedRows = mocks.saveUnitBarcodes.mock.calls[0][1] as {
      barcode: string;
      item_id: string;
      kondisi: string;
      masuk_transaction_id: string | null;
      referensi: string | null;
    }[];
    expect(savedRows).toHaveLength(3);
    expect(savedRows[0]).toMatchObject({
      item_id: "item-2",
      kondisi: "BARU",
      masuk_transaction_id: null,
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      expect.stringContaining("3 barcode ditambahkan ke Speaker PC (BARU)")
    );
    // Modal tertutup dan data di-refresh.
    await waitFor(() => {
      expect(screen.queryByText("Tempel banyak barcode")).not.toBeInTheDocument();
    });
    expect(mocks.loadDaftarBarcodeData).toHaveBeenCalledTimes(2);
  });

  it("Tambah Barcode: peringatan over-stok tampil tapi tidak memblokir", async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    // Baris Kipas RETUR: stok 3, di gudang 0 — tempel 4 kode.
    fireEvent.click(
      screen.getAllByRole("button", { name: /Tambah barcode untuk/ })[1]
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Tempel banyak barcode")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Tempel banyak barcode"), {
      target: { value: "R-1\nR-2\nR-3\nR-4" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Tambah ke daftar" }));
    await waitFor(
      () => {
        expect(screen.getByText(/akan melebihi stok live/)).toBeInTheDocument();
      },
      { timeout: 3000 }
    );
    // Tetap bisa simpan (peringatan, bukan blokir).
    fireEvent.click(screen.getByRole("button", { name: /Simpan 4 barcode/ }));
    await waitFor(() => {
      expect(mocks.saveUnitBarcodes).toHaveBeenCalled();
    });
  });

  it("Tambah Barcode: semua kode ditolak → tombol Simpan mati + label 0 barcode", async () => {
    // Semua 5 kode sudah terdaftar di tempat lain (bukan pasangan).
    mocks.lookupBarcodes.mockResolvedValue(
      new Map(
        ["R-1", "R-2", "R-3", "R-4", "R-5"].map((c) => [
          c,
          [{ item_name: "Speaker PC", kondisi: "BARU", status: "di_gudang" }],
        ])
      )
    );
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Tambah barcode untuk Speaker PC/ })
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Tempel banyak barcode")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("Tempel banyak barcode"), {
      target: { value: "R-1\nR-2\nR-3\nR-4\nR-5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Tambah ke daftar" }));
    await waitFor(
      () => {
        const btn = screen.getByRole("button", { name: /Simpan 0 barcode/ });
        expect(btn).toBeDisabled();
      },
      { timeout: 3000 }
    );
    expect(mocks.saveUnitBarcodes).not.toHaveBeenCalled();
  });

  it("template preview menampilkan baris OK/error dan Simpan menyimpan baris OK", async () => {
    mocks.parseTemplateFile.mockResolvedValue([
      { line: 2, namaSku: "SPK-001", barcode: "SPK-100", jenisStok: "BARU" },
      { line: 3, namaSku: "TIDAK-ADA", barcode: "XXX", jenisStok: "BARU" },
    ]);
    mocks.validateRegistrasiTemplateRows.mockResolvedValue([
      {
        rowNumber: 2,
        itemId: "item-2",
        itemSku: "SPK-001",
        itemName: "Speaker PC",
        kondisi: "BARU",
        barcode: "SPK-100",
        referensi: "PO 123",
        ok: true,
        errors: [],
        notes: [],
      },
      {
        rowNumber: 3,
        itemId: null,
        itemSku: "",
        itemName: "",
        kondisi: "BARU",
        barcode: "XXX",
        referensi: "",
        ok: false,
        errors: ["Barang tidak ditemukan"],
        notes: [],
      },
    ]);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("Speaker PC")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Unduh Template/ }));
    expect(mocks.downloadBarcodeTemplate).toHaveBeenCalledTimes(1);

    const file = new File(["x"], "template.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    fireEvent.change(screen.getByLabelText("Pilih file template barcode"), {
      target: { files: [file] },
    });
    fireEvent.click(screen.getByRole("button", { name: "Upload Template" }));
    await waitFor(() => {
      expect(screen.getByText("Barang tidak ditemukan")).toBeInTheDocument();
    });
    expect(screen.getByText("PO 123")).toBeInTheDocument();
    expect(screen.getByText(/1 baris OK/)).toBeInTheDocument();
    expect(screen.getByText(/1 baris error/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Simpan 1 barcode" }));
    await waitFor(() => {
      expect(mocks.saveUnitBarcodes).toHaveBeenCalled();
    });
    const savedRows = mocks.saveUnitBarcodes.mock.calls[0][1] as {
      barcode: string;
      item_id: string;
      kondisi: string;
      masuk_transaction_id: string | null;
      referensi: string | null;
    }[];
    expect(savedRows).toHaveLength(1);
    expect(savedRows[0]).toMatchObject({
      barcode: "SPK-100",
      item_id: "item-2",
      kondisi: "BARU",
      masuk_transaction_id: null,
      referensi: "PO 123",
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      expect.stringContaining("1 barcode didaftarkan dari template")
    );
  });
});
