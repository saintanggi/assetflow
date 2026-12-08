import { describe, expect, it } from "vitest";
import { computeGudangDigital, type GudangDigitalInput } from "./gudangDigital";

const LOCATIONS = [
  { id: "L1", code: "STOK-BARU" },
  { id: "L2", code: "STOK-RETUR" },
  { id: "L3", code: "STOK-UNREADY" },
  { id: "L4", code: "GDG2-BARU" },
];

function baseInput(overrides: Partial<GudangDigitalInput> = {}): GudangDigitalInput {
  return {
    items: [
      { id: "A", name: "UPS", min_stock: 10 },
      { id: "B", name: "Kipas Sekai", min_stock: 5 },
      { id: "C", name: "Tanpa Buffer", min_stock: null },
      { id: "D", name: "Cukup", min_stock: 3 },
      { id: "E", name: "Hampir Habis", min_stock: 2 },
    ],
    balances: [
      { item_id: "A", qty: 5, location_id: "L1" },
      { item_id: "B", qty: 0, location_id: "L1" },
      { item_id: "B", qty: 20, location_id: "L2" },
      { item_id: "C", qty: 7, location_id: "L1" },
      { item_id: "D", qty: 3, location_id: "L1" },
      { item_id: "E", qty: 1, location_id: "L4" },
    ],
    locations: LOCATIONS,
    pendingRows: [
      { id: "P1", request_id: "R1" },
      { id: "P2", request_id: "R1" },
      { id: "P3", request_id: "R2" },
    ],
    monthTx: [
      { id: "T1", type: "in" },
      { id: "T2", type: "out" },
      { id: "T3", type: "transfer" },
    ],
    monthLedger: [
      { transaction_id: "T1", qty_change: 10 },
      { transaction_id: "T1", qty_change: 5 },
      { transaction_id: "T2", qty_change: -4 },
      { transaction_id: "T2", qty_change: -6 },
      { transaction_id: "T3", qty_change: 100 },
    ],
    ticketsDoneMonth: 12,
    ...overrides,
  };
}

describe("computeGudangDigital", () => {
  it("menghitung total per kondisi di Gudang Utama saja", () => {
    const d = computeGudangDigital(baseInput());
    // BARU: A 5 + B 0 + C 7 + D 3 = 15 (E di GDG2-BARU tidak masuk STOK-BARU)
    expect(d.totalBaru).toBe(15);
    expect(d.totalRetur).toBe(20);
    expect(d.totalUnready).toBe(0);
    expect(d.totalStock).toBe(35);
    expect(d.activeItems).toBe(5);
  });

  it("kritis dihitung dari stok siap pakai, bukan total semua kondisi", () => {
    const d = computeGudangDigital(baseInput());
    // B punya 20 unit Retur tapi 0 siap pakai -> tetap kritis (stok 0).
    // D punya 3 = buffer 3 -> tidak kritis. C tanpa min_stock dilewati.
    expect(d.criticalCount).toBe(3);
    expect(d.criticalTop.map((c) => c.id)).toEqual(["B", "E", "A"]);
    expect(d.criticalTop[0]).toEqual({ id: "B", name: "Kipas Sekai", stock: 0, buffer: 5 });
    expect(d.criticalTop[2]).toEqual({ id: "A", name: "UPS", stock: 5, buffer: 10 });
  });

  it("pending dihitung per baris dan per tiket berbeda", () => {
    const d = computeGudangDigital(baseInput());
    expect(d.pendingItems).toBe(3);
    expect(d.pendingTickets).toBe(2);
  });

  it("masuk/keluar bulan ini hanya dari transaksi in/out", () => {
    const d = computeGudangDigital(baseInput());
    expect(d.inboundMonth).toBe(15);
    expect(d.outboundMonth).toBe(10);
    expect(d.ticketsDoneMonth).toBe(12);
  });

  it("tanpa lokasi *-BARU, seluruh stok dianggap siap pakai", () => {
    const d = computeGudangDigital(
      baseInput({
        locations: [{ id: "L2", code: "STOK-RETUR" }],
        balances: [{ item_id: "B", qty: 3, location_id: "L2" }],
        items: [{ id: "B", name: "Kipas Sekai", min_stock: 5 }],
      })
    );
    expect(d.criticalTop).toEqual([
      { id: "B", name: "Kipas Sekai", stock: 3, buffer: 5 },
    ]);
  });

  it("input kosong menghasilkan semua nol dan tidak ada pekerja", () => {
    const d = computeGudangDigital({
      items: [],
      balances: [],
      locations: [],
      pendingRows: [],
      monthTx: [],
      monthLedger: [],
      ticketsDoneMonth: 0,
    });
    expect(d).toEqual({
      totalBaru: 0,
      totalRetur: 0,
      totalUnready: 0,
      totalStock: 0,
      activeItems: 0,
      criticalCount: 0,
      criticalTop: [],
      pendingItems: 0,
      pendingTickets: 0,
      inboundMonth: 0,
      outboundMonth: 0,
      ticketsDoneMonth: 0,
      workers: { walker: false, receiving: false, rack: false, shipping: false },
    });
  });
});

describe("computeGudangDigital — pekerja di denah", () => {
  it("semua pekerja tampil bila ada pending, kritis, dan pergerakan", () => {
    const d = computeGudangDigital(baseInput());
    // pending 2 tiket, kritis 3 item, masuk 15, keluar 10
    expect(d.workers).toEqual({
      walker: true,
      receiving: true,
      rack: true,
      shipping: true,
    });
  });

  it("pekerja pengiriman hilang bila tidak ada tiket pending", () => {
    const d = computeGudangDigital(baseInput({ pendingRows: [] }));
    expect(d.workers.shipping).toBe(false);
    expect(d.workers.walker).toBe(true);
    expect(d.workers.rack).toBe(true);
    expect(d.workers.receiving).toBe(true);
  });

  it("pekerja rak hilang bila tidak ada item kritis", () => {
    const d = computeGudangDigital(
      baseInput({
        items: [
          { id: "A", name: "UPS", min_stock: 10 },
          { id: "B", name: "Kipas Sekai", min_stock: 5 },
        ],
        balances: [
          { item_id: "A", qty: 20, location_id: "L1" },
          { item_id: "B", qty: 9, location_id: "L1" },
        ],
      })
    );
    expect(d.criticalCount).toBe(0);
    expect(d.workers.rack).toBe(false);
    expect(d.workers.shipping).toBe(true);
  });

  it("pejalan dan penerima hilang bila tidak ada pergerakan bulan berjalan", () => {
    const d = computeGudangDigital(
      baseInput({ monthTx: [], monthLedger: [] })
    );
    expect(d.inboundMonth).toBe(0);
    expect(d.outboundMonth).toBe(0);
    expect(d.workers.walker).toBe(false);
    expect(d.workers.receiving).toBe(false);
    // kritis dan pending tidak terpengaruh
    expect(d.workers.rack).toBe(true);
    expect(d.workers.shipping).toBe(true);
  });

  it("pejalan tampil bila hanya ada keluar (tanpa masuk)", () => {
    const d = computeGudangDigital(
      baseInput({
        monthTx: [{ id: "T2", type: "out" }],
        monthLedger: [{ transaction_id: "T2", qty_change: -6 }],
      })
    );
    expect(d.inboundMonth).toBe(0);
    expect(d.outboundMonth).toBe(6);
    expect(d.workers.walker).toBe(true);
    expect(d.workers.receiving).toBe(false);
  });
});
