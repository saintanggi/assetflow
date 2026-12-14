import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const ITEM_ID = "11111111-1111-4111-8111-111111111111";
const LOC_BARU_ID = "22222222-2222-4222-8222-222222222222";

const mocks = vi.hoisted(() => ({
  uploads: [] as { path: string; file: File }[],
  rpcCalls: [] as { fn: string; params: Record<string, unknown> }[],
  rpcErrorOnce: null as string | null,
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  // R-3: bila true, query inventory_balances ditahan (tidak resolve) supaya
  // tes bisa memeriksa tombol submit selama saldo dimuat.
  holdBalances: false,
  balancesWaiters: [] as ((v: unknown) => void)[],
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}));

const TABLE_DATA: Record<string, unknown[]> = {
  locations: [
    {
      id: LOC_BARU_ID,
      code: "STOK-BARU",
      name: "Stok Baru",
      warehouses: { name: "Gudang Utama" },
    },
  ],
  requests: [{ branch_name: "Gerai Jakarta" }],
  inventory_items: [{ id: ITEM_ID, sku: "KIP-001", name: "Kipas Angin" }],
  inventory_balances: [{ item_id: ITEM_ID, available_qty: 20 }],
};

function makeQuery(table: string) {
  const activeData = TABLE_DATA[table] ?? [];
  const builder: Record<string, unknown> = {};
  for (const m of ["select", "eq", "neq", "not", "or", "order", "limit", "range"]) {
    builder[m] = () => builder;
  }
  // oxlint-disable-next-line unicorn/no-thenable
  builder.then = (resolve: (v: unknown) => void) => {
    if (table === "inventory_balances" && mocks.holdBalances) {
      mocks.balancesWaiters.push(resolve);
      return;
    }
    return resolve({ data: activeData, error: null });
  };
  return builder;
}

vi.mock("../../lib/supabase", () => ({
  supabase: {
    from: (table: string) => makeQuery(table),
    storage: {
      from: () => ({
        upload: async (path: string, file: File) => {
          mocks.uploads.push({ path, file });
          return { error: null };
        },
        getPublicUrl: (path: string) => ({
          data: {
            publicUrl: `https://proj.supabase.co/storage/v1/object/public/surat-jalan/${path}`,
          },
        }),
      }),
    },
    rpc: async (fn: string, params: Record<string, unknown>) => {
      mocks.rpcCalls.push({ fn, params });
      if (mocks.rpcErrorOnce) {
        const msg = mocks.rpcErrorOnce;
        mocks.rpcErrorOnce = null;
        return { data: null, error: { message: msg } };
      }
      return { data: "IN-2026-000099", error: null };
    },
  },
}));

const { TransactionForm } = await import("./TransactionForm");

async function pickBarangAndJenis(jenis = "baru") {
  await waitFor(() => {
    expect(screen.getByLabelText("Jenis Stok")).toBeInTheDocument();
  });
  fireEvent.change(screen.getByLabelText("Jenis Stok"), {
    target: { value: jenis },
  });

  const searchInput = screen.getByPlaceholderText(/Ketik SKU \/ nama barang/i);
  fireEvent.change(searchInput, { target: { value: "kipas" } });
  await waitFor(() => {
    expect(screen.getByText("KIP-001")).toBeInTheDocument();
  });
  fireEvent.mouseDown(screen.getByText("KIP-001").closest("button")!);
  fireEvent.change(screen.getByLabelText("Qty baris 1"), { target: { value: "5" } });
}

function dispatchPaste(
  target: Element | Document,
  items: { type: string; getAsFile: () => File | null }[]
) {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { items } });
  fireEvent(target, event);
  return event;
}

async function openBarcodeTextarea() {
  await pickBarangAndJenis("baru");
  fireEvent.click(screen.getByRole("button", { name: /Tempel banyak/ }));
  return screen.getByLabelText("Tempel barcode baris 1");
}

describe("TransactionForm — multi foto surat jalan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.uploads = [];
    mocks.rpcCalls = [];
    mocks.rpcErrorOnce = null;
    mocks.holdBalances = false;
    mocks.balancesWaiters = [];
    if (!URL.createObjectURL) {
      URL.createObjectURL = vi.fn(() => "blob:mock-preview");
    } else {
      vi.spyOn(URL, "createObjectURL").mockImplementation(
        () => `blob:mock-${Math.random().toString(36).slice(2)}`
      );
    }
    if (!URL.revokeObjectURL) {
      URL.revokeObjectURL = vi.fn();
    } else {
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    }
  });

  it("mewajibkan minimal 1 foto bukti pada Barang Masuk dan Barang Keluar", async () => {
    const { rerender } = render(
      <TransactionForm
        typeLabel="Barang Masuk"
        type="in"
        needSource={false}
        needDest={true}
        submitLabel="Simpan Barang Masuk"
      />
    );
    await pickBarangAndJenis("baru");
    fireEvent.click(screen.getByRole("button", { name: "Simpan Barang Masuk" }));
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Minimal 1 foto Surat Jalan wajib dilampirkan untuk Barang Masuk."
    );
    // S-1: label + pesan tidak lagi menjanjikan "atau No PO" —
    // No PO saja tidak pernah lolos validasi foto.
    expect(screen.getByText("Foto Surat Jalan (wajib, minimal 1)")).toBeInTheDocument();
    expect(screen.queryByText(/atau No PO/)).toBeNull();
    expect(screen.queryByText("Foto Surat Jalan / No PO (wajib, minimal 1)")).toBeNull();
    expect(mocks.rpcCalls).toHaveLength(0);

    rerender(
      <TransactionForm
        typeLabel="Barang Keluar"
        type="out"
        needSource={true}
        needDest={false}
        submitLabel="Simpan Barang Keluar"
      />
    );
    await pickBarangAndJenis("baru");
    fireEvent.click(screen.getByRole("button", { name: "Simpan Barang Keluar" }));
    expect(mocks.toastError).toHaveBeenCalledWith(
      "Minimal 1 foto Surat Jalan wajib dilampirkan untuk Barang Keluar."
    );
  });

  it("mengunggah banyak foto SJ (pilih banyak + tambah lagi + hapus) dan mengirim JSON array URL ke RPC", async () => {
    render(
      <TransactionForm
        typeLabel="Barang Masuk"
        type="in"
        needSource={false}
        needDest={true}
        submitLabel="Simpan Barang Masuk"
      />
    );
    await pickBarangAndJenis("baru");

    const fileInput = document.getElementById("trx-sj-photo") as HTMLInputElement;
    expect(fileInput.multiple).toBe(true);

    const f1 = new File(["img1"], "sj-1.jpg", { type: "image/jpeg" });
    const f2 = new File(["img2"], "sj-2.png", { type: "image/png" });
    const f3 = new File(["img3"], "sj-3.webp", { type: "image/webp" });

    // Pilih 2 file sekaligus
    fireEvent.change(fileInput, { target: { files: [f1, f2] } });
    expect(screen.getByText("2/10 foto terlampir")).toBeInTheDocument();

    // Tambah 1 file lagi lewat tombol yang sama (tidak menimpa foto sebelumnya)
    fireEvent.change(fileInput, { target: { files: [f3] } });
    expect(screen.getByText("3/10 foto terlampir")).toBeInTheDocument();

    // Hapus foto ke-2
    fireEvent.click(screen.getByRole("button", { name: "Hapus foto 2" }));
    expect(screen.getByText("2/10 foto terlampir")).toBeInTheDocument();

    // Simulasikan gagal RPC sekali lalu retry — foto tidak diupload ulang
    mocks.rpcErrorOnce = "Koneksi timeout";
    fireEvent.click(screen.getByRole("button", { name: "Simpan Barang Masuk" }));
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith("Koneksi timeout");
    });
    expect(mocks.uploads).toHaveLength(2);

    // Retry submit
    fireEvent.click(screen.getByRole("button", { name: "Simpan Barang Masuk" }));
    await waitFor(() => {
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "Transaksi IN-2026-000099 berhasil diposting"
      );
    });
    // Tidak ada upload duplikat saat retry
    expect(mocks.uploads).toHaveLength(2);
    expect(mocks.rpcCalls).toHaveLength(2);

    const lastPayload = mocks.rpcCalls[1].params.p_surat_jalan_url as string;
    const parsed = JSON.parse(lastPayload);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatch(/surat-jalan\/.*\.jpg$/);
    expect(parsed[1]).toMatch(/surat-jalan\/.*\.webp$/);
  });

  it("tetap menyimpan string URL tunggal jika hanya 1 foto yang dilampirkan (kompatibel data lama)", async () => {
    render(
      <TransactionForm
        typeLabel="Barang Keluar"
        type="out"
        needSource={true}
        needDest={false}
        submitLabel="Simpan Barang Keluar"
      />
    );
    await pickBarangAndJenis("baru");

    const fileInput = document.getElementById("trx-sj-photo") as HTMLInputElement;
    const f1 = new File(["img1"], "sj-tunggal.jpg", { type: "image/jpeg" });
    fireEvent.change(fileInput, { target: { files: [f1] } });
    expect(screen.getByText("1/10 foto terlampir")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Simpan Barang Keluar" }));
    await waitFor(() => {
      expect(mocks.rpcCalls).toHaveLength(1);
    });
    const sjUrl = mocks.rpcCalls[0].params.p_surat_jalan_url as string;
    expect(sjUrl.startsWith("https://")).toBe(true);
    expect(sjUrl.startsWith("[")).toBe(false);
  });

  it("R-3: tombol submit diblokir selama saldo dimuat (Barang Keluar)", async () => {
    mocks.holdBalances = true;
    render(
      <TransactionForm
        typeLabel="Barang Keluar"
        type="out"
        needSource={true}
        needDest={false}
        submitLabel="Simpan Barang Keluar"
      />
    );
    await pickBarangAndJenis("baru");
    // Saldo masih ditahan → tombol menampilkan "Memeriksa stok…" dan nonaktif.
    const btn = await screen.findByRole("button", { name: "Memeriksa stok…" });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(mocks.rpcCalls).toHaveLength(0);
    expect(mocks.toastError).not.toHaveBeenCalled();

    // Lepas saldo → tombol kembali ke label normal dan aktif.
    for (const resolve of mocks.balancesWaiters) {
      resolve({ data: TABLE_DATA.inventory_balances, error: null });
    }
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Simpan Barang Keluar" })).toBeEnabled();
    });
  });

  it("mendukung tempel (paste) gambar berkali-kali dari clipboard tanpa menimpa foto sebelumnya", async () => {
    render(
      <TransactionForm
        typeLabel="Barang Masuk"
        type="in"
        needSource={false}
        needDest={true}
        submitLabel="Simpan Barang Masuk"
      />
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Jenis Stok")).toBeInTheDocument();
    });

    const pasteImg1 = new File(["p1"], "image.png", { type: "image/png" });
    const pasteImg2 = new File(["p2"], "image.png", { type: "image/png" });

    for (const file of [pasteImg1, pasteImg2]) {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: {
          items: [
            {
              type: file.type,
              getAsFile: () => file,
            },
          ],
        },
      });
      fireEvent(document, event);
    }

    await waitFor(() => {
      expect(screen.getByText("2/10 foto terlampir")).toBeInTheDocument();
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Foto dari clipboard ditambahkan (total 2 foto)."
    );
  });

  it("paste gambar+teks (copy sel Excel) ke textarea barcode TIDAK dicegat jadi foto SJ", async () => {
    render(
      <TransactionForm
        typeLabel="Barang Masuk"
        type="in"
        needSource={false}
        needDest={true}
        submitLabel="Simpan Barang Masuk"
      />
    );
    const textarea = await openBarcodeTextarea();

    // Copy sel Excel membawa teks barcode DAN format bitmap gambar.
    const bitmap = new File(["bitmap"], "image.png", { type: "image/png" });
    const event = dispatchPaste(textarea, [
      { type: "text/plain", getAsFile: () => null },
      { type: "image/png", getAsFile: () => bitmap },
    ]);

    // Tidak dicegat: teks barcode menempel seperti biasa (jsdom tidak
    // menjalankan aksi paste bawaan, jadi yang dibuktikan adalah
    // tidak adanya preventDefault), dan tidak ada foto yang terlampir.
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByText(/foto terlampir/)).toBeNull();
    expect(mocks.toastSuccess).not.toHaveBeenCalledWith(
      expect.stringContaining("Foto dari clipboard")
    );
  });

  it("paste gambar di luar kolom teks tetap dicegat dan terlampir sebagai foto SJ", async () => {
    render(
      <TransactionForm
        typeLabel="Barang Masuk"
        type="in"
        needSource={false}
        needDest={true}
        submitLabel="Simpan Barang Masuk"
      />
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Jenis Stok")).toBeInTheDocument();
    });

    for (const name of ["sj-1.png", "sj-2.png"]) {
      const file = new File([name], name, { type: "image/png" });
      const event = dispatchPaste(document.body, [
        { type: "image/png", getAsFile: () => file },
      ]);
      expect(event.defaultPrevented).toBe(true);
    }

    await waitFor(() => {
      expect(screen.getByText("2/10 foto terlampir")).toBeInTheDocument();
    });
  });

  it("paste teks murni ke textarea barcode tidak diganggu", async () => {
    render(
      <TransactionForm
        typeLabel="Barang Masuk"
        type="in"
        needSource={false}
        needDest={true}
        submitLabel="Simpan Barang Masuk"
      />
    );
    const textarea = await openBarcodeTextarea();

    const event = dispatchPaste(textarea, [
      { type: "text/plain", getAsFile: () => null },
    ]);

    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByText(/foto terlampir/)).toBeNull();
  });
});
