// Tes pengunci S-10 (audit 10 Des 2026): panel sinkron TIDAK PERNAH mengaktifkan
// sumber lewat tombol Simpan, dan tombol Nonaktifkan mematikan sumber aktif.
// Peringatan bahwa sinkronisasi otomatis dimatikan atas keputusan Anggi harus
// selalu tampil di panel.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  updates: [] as { table: string; payload: Record<string, unknown> }[],
  inserts: [] as { table: string; payload: Record<string, unknown> }[],
  currentSource: null as Record<string, unknown> | null,
}));

function queryBuilder(table: string) {
  const b: Record<string, unknown> & { then: (r: (v: unknown) => void) => void } = {
    _table: table,
    _terminal: "",
    select() {
      return b;
    },
    order() {
      return b;
    },
    limit() {
      return b;
    },
    eq() {
      return b;
    },
    maybeSingle() {
      b._terminal = "maybeSingle";
      return b;
    },
    update(payload: Record<string, unknown>) {
      mocks.updates.push({ table, payload });
      b._terminal = "update";
      return b;
    },
    insert(payload: Record<string, unknown>) {
      mocks.inserts.push({ table, payload });
      b._terminal = "insert";
      return b;
    },
    then(resolve: (v: unknown) => void) {
      if (b._terminal === "maybeSingle") resolve({ data: mocks.currentSource, error: null });
      else if (b._terminal === "update" || b._terminal === "insert") resolve({ error: null });
      else resolve({ data: [], error: null });
    },
  };
  return b;
}

vi.mock("../../lib/supabase", () => ({
  supabase: {
    from: (table: string) => queryBuilder(table),
    functions: { invoke: vi.fn() },
  },
}));

import { SheetSyncPanel } from "./SheetSyncPanel";

function activeSource() {
  return {
    id: "src-1",
    name: "Dokumen Pengiriman",
    spreadsheet_id: "1-Z3bvCFo49zXXXX",
    sheet_mode: "newest",
    sheet_name: null,
    deduct_stock: true,
    allow_negative: true,
    auto_create_items: false,
    is_active: true,
    last_sheet: "14 OKT",
    last_run_at: "2026-10-15T09:12:43Z",
    last_status: "sukses",
    last_message: null,
    last_requests: 1,
    last_items: 2,
    last_qty: 3,
  };
}

function inactiveSource() {
  return { ...activeSource(), is_active: false };
}

beforeEach(() => {
  mocks.updates.length = 0;
  mocks.inserts.length = 0;
  mocks.currentSource = null;
});

describe("S-10 panel sinkron", () => {
  it("selalu menampilkan peringatan sinkronisasi otomatis dimatikan", async () => {
    mocks.currentSource = inactiveSource();
    render(<SheetSyncPanel />);
    expect(await screen.findByText(/Sinkronisasi otomatis dimatikan/i)).toBeInTheDocument();
    expect(screen.getByText(/atas keputusan Anggi/i)).toBeInTheDocument();
  });

  it("sumber nonaktif: badge Nonaktif, tanpa tombol Nonaktifkan", async () => {
    mocks.currentSource = inactiveSource();
    render(<SheetSyncPanel />);
    expect(await screen.findByText("Nonaktif")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Nonaktifkan/i })).not.toBeInTheDocument();
  });

  it("Simpan pada sumber nonaktif TIDAK mengaktifkan (is_active tetap false)", async () => {
    mocks.currentSource = inactiveSource();
    render(<SheetSyncPanel />);
    const btn = await screen.findByRole("button", { name: /^Simpan$/i });
    fireEvent.click(btn);
    await waitFor(() => expect(mocks.updates.length).toBeGreaterThan(0));
    const last = mocks.updates[mocks.updates.length - 1];
    expect(last.table).toBe("sheet_sync_sources");
    expect(last.payload.is_active).toBe(false);
  });

  it("Simpan pada sumber aktif mempertahankan is_active=true (bukan menimpa)", async () => {
    mocks.currentSource = activeSource();
    render(<SheetSyncPanel />);
    const btn = await screen.findByRole("button", { name: /^Simpan$/i });
    fireEvent.click(btn);
    await waitFor(() => expect(mocks.updates.length).toBeGreaterThan(0));
    expect(mocks.updates[mocks.updates.length - 1].payload.is_active).toBe(true);
  });

  it("sumber aktif: tombol Nonaktifkan mengirim is_active=false", async () => {
    mocks.currentSource = activeSource();
    render(<SheetSyncPanel />);
    const btn = await screen.findByRole("button", { name: /Nonaktifkan/i });
    fireEvent.click(btn);
    await waitFor(() => expect(mocks.updates.length).toBeGreaterThan(0));
    const last = mocks.updates[mocks.updates.length - 1];
    expect(last.table).toBe("sheet_sync_sources");
    expect(last.payload).toEqual({ is_active: false });
  });

  it("sumber baru dibuat nonaktif (is_active=false saat insert)", async () => {
    mocks.currentSource = null;
    render(<SheetSyncPanel />);
    // Isi URL dulu agar tombol Simpan aktif.
    const input = await screen.findByLabelText(/Link Google Sheet/i);
    fireEvent.change(input, {
      target: { value: "https://docs.google.com/spreadsheets/d/1-Z3bvCFo49zXXXX/edit" },
    });
    const btn = screen.getByRole("button", { name: /Simpan sumber/i });
    fireEvent.click(btn);
    await waitFor(() => expect(mocks.inserts.length).toBeGreaterThan(0));
    expect(mocks.inserts[0].table).toBe("sheet_sync_sources");
    expect(mocks.inserts[0].payload.is_active).toBe(false);
  });
});
