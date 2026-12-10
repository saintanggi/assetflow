import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const mocks = vi.hoisted(() => ({
  lookupBarcodeDetail: vi.fn(),
}));

vi.mock("../lib/unitBarcodes", () => ({
  lookupBarcodeDetail: mocks.lookupBarcodeDetail,
}));

vi.mock("../lib/supabase", () => ({
  supabase: {
    // Hanya dipakai untuk hitung jumlah unit terdaftar saat tidak ketemu.
    from: () => ({
      select: () => Promise.resolve({ count: 42, data: null, error: null }),
    }),
  },
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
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

const { LacakBarcodePage } = await import("./LacakBarcodePage");

const FOUND_DETAIL = {
  barcode: "BC-12345",
  item_id: "item-1",
  kondisi: "BARU",
  status: "di_gudang",
  masuk_transaction_id: "txn-masuk-1",
  keluar_transaction_id: "txn-keluar-1",
  gerai_terakhir: "Jakarta Sortation",
  created_at: "2026-11-10T08:00:00Z",
  item_name: "Kipas Angin Wall 18\" Regency",
  item_sku: "KIP-001",
  masuk_doc: "SJ-2026-001",
  masuk_tanggal: "2026-11-10",
  keluar_doc: "SJ-2026-099",
  keluar_tanggal: "2026-11-20",
  keluar_tiket: "A2611190001",
};

function renderPage() {
  return render(
    <MemoryRouter>
      <LacakBarcodePage />
    </MemoryRouter>
  );
}

function search(code: string) {
  fireEvent.change(screen.getByLabelText("Barcode"), {
    target: { value: code },
  });
  fireEvent.click(screen.getByRole("button", { name: /^Cari$/ }));
}

describe("LacakBarcodePage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("menampilkan input barcode + tombol Cari dan Scan", () => {
    renderPage();
    expect(screen.getByLabelText("Barcode")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Cari$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Scan/ })).toBeInTheDocument();
  });

  it("tombol Cari nonaktif saat input kosong", () => {
    renderPage();
    expect(screen.getByRole("button", { name: /^Cari$/ })).toBeDisabled();
    expect(mocks.lookupBarcodeDetail).not.toHaveBeenCalled();
  });

  it("pencarian tidak ditemukan menampilkan pesan polos + scope yang dicek", async () => {
    mocks.lookupBarcodeDetail.mockResolvedValue(null);
    renderPage();
    search("TIDAK-ADA-123");

    await waitFor(() => {
      expect(screen.getByText("Barcode tidak ditemukan")).toBeInTheDocument();
    });
    expect(
      screen.getByText(/tidak ada di tabel barcode per unit/)
    ).toBeInTheDocument();
    expect(screen.getByText(/terdaftar 42 unit/)).toBeInTheDocument();
    expect(mocks.lookupBarcodeDetail).toHaveBeenCalledWith(
      expect.anything(),
      "TIDAK-ADA-123"
    );
  });

  it("pencarian ketemu menampilkan barang, kondisi, status, dan riwayat masuk–keluar", async () => {
    mocks.lookupBarcodeDetail.mockResolvedValue(FOUND_DETAIL);
    renderPage();
    search("BC-12345");

    await waitFor(() => {
      expect(screen.getByText('Kipas Angin Wall 18" Regency')).toBeInTheDocument();
    });
    expect(screen.getByText("KIP-001")).toBeInTheDocument();
    expect(screen.getByText("BARU")).toBeInTheDocument();
    expect(screen.getByText("Di gudang")).toBeInTheDocument();
    // Riwayat masuk: tanggal + nomor dokumen.
    expect(screen.getByText("10 Nov 2026")).toBeInTheDocument();
    expect(screen.getByText("SJ-2026-001")).toBeInTheDocument();
    // Riwayat keluar: tanggal + tiket + gerai (+ nomor dokumen).
    expect(screen.getByText("20 Nov 2026")).toBeInTheDocument();
    expect(screen.getByText("A2611190001")).toBeInTheDocument();
    expect(screen.getByText("Jakarta Sortation")).toBeInTheDocument();
    expect(screen.getByText("SJ-2026-099")).toBeInTheDocument();
  });

  it("unit terkirim menampilkan status Terkirim dan tanpa riwayat masuk bila kosong", async () => {
    mocks.lookupBarcodeDetail.mockResolvedValue({
      ...FOUND_DETAIL,
      kondisi: "RETUR",
      status: "terkirim",
      masuk_doc: null,
      masuk_tanggal: null,
    });
    renderPage();
    search("BC-12345");

    await waitFor(() => {
      expect(screen.getByText("Terkirim")).toBeInTheDocument();
    });
    expect(screen.getByText("RETUR")).toBeInTheDocument();
    expect(
      screen.getByText("Belum ada riwayat masuk tercatat untuk unit ini.")
    ).toBeInTheDocument();
  });

  it("hasil scan kamera langsung dilacak", async () => {
    mocks.lookupBarcodeDetail.mockResolvedValue(FOUND_DETAIL);
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: /Scan/ }));
    fireEvent.click(screen.getByRole("button", { name: "Simulasikan scan" }));

    await waitFor(() => {
      expect(mocks.lookupBarcodeDetail).toHaveBeenCalledWith(
        expect.anything(),
        "SCAN-001"
      );
    });
    await waitFor(() => {
      expect(screen.getByText('Kipas Angin Wall 18" Regency')).toBeInTheDocument();
    });
  });
});
