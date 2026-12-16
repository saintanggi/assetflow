import { describe, expect, it } from "vitest";
import {
  buildNegativeStockExportRows,
  filterNegativeRows,
  mapNegativeBalances,
  negativeStockKindOf,
  sortNegativeRows,
  summarizeNegativeRows,
  type NegativeStockRow,
  type RawNegativeBalance,
} from "./negativeStock";

function raw(over: Partial<RawNegativeBalance>): RawNegativeBalance {
  return {
    item_id: "item-1",
    location_id: "loc-1",
    qty: -3,
    inventory_items: {
      sku: "RAK-002",
      name: "Bag rack 1 Hole",
      min_stock: 2,
      units: { code: "PCS" },
    },
    locations: {
      code: "STOK-RETUR",
      name: "Stok Retur",
      warehouses: { name: "Gudang Utama" },
    },
    ...over,
  };
}

describe("negativeStockKindOf", () => {
  it("membaca jenis stok dari akhiran kode lokasi", () => {
    expect(negativeStockKindOf("STOK-BARU")).toBe("baru");
    expect(negativeStockKindOf("CEMPAKA_PUTIH-RETUR")).toBe("retur");
    expect(negativeStockKindOf("STOK-UNREADY")).toBe("unready");
    expect(negativeStockKindOf("stok-baru")).toBe("baru");
    expect(negativeStockKindOf("")).toBe("unready");
  });
});

describe("mapNegativeBalances", () => {
  it("memetakan baris mentah menjadi baris tampilan lengkap", () => {
    const rows = mapNegativeBalances([raw({})]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      itemId: "item-1",
      sku: "RAK-002",
      name: "Bag rack 1 Hole",
      unitCode: "PCS",
      minStock: 2,
      locationCode: "STOK-RETUR",
      locationName: "Gudang Utama — Stok Retur",
      kind: "retur",
      kindLabel: "ASSET RETUR",
      qty: -3,
      shortage: 3,
    });
  });

  it("membuang baris yang qty-nya tidak negatif", () => {
    const rows = mapNegativeBalances([
      raw({ qty: 0 }),
      raw({ qty: 5 }),
      raw({ qty: "-2" }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].qty).toBe(-2);
    expect(rows[0].shortage).toBe(2);
  });

  it("menangani embed berbentuk array dan data yang hilang", () => {
    const rows = mapNegativeBalances([
      raw({
        qty: -9,
        inventory_items: [{ sku: "CPU-001", name: "CPU Rakitan", units: [{ code: "UNIT" }] }],
        locations: [{ code: "STOK-BARU", name: "Stok Baru", warehouses: [{ name: "Gudang Utama" }] }],
      }),
      raw({ inventory_items: null, locations: null }),
    ]);
    expect(rows[0].sku).toBe("CPU-001");
    expect(rows[0].unitCode).toBe("UNIT");
    expect(rows[0].kindLabel).toBe("ASSET BARU");
    expect(rows[1].name).toBe("(nama barang tidak ditemukan)");
    expect(rows[1].unitCode).toBe("PCS");
    expect(rows[1].locationName).toBe("—");
  });

  it("mengurutkan paling minus di atas", () => {
    const rows = mapNegativeBalances([
      raw({ qty: -1, inventory_items: { sku: "A-1", name: "Alpha" } }),
      raw({ qty: -28, inventory_items: { sku: "B-1", name: "Beta" } }),
      raw({ qty: -5, inventory_items: { sku: "C-1", name: "Gamma" } }),
    ]);
    expect(rows.map((r) => r.qty)).toEqual([-28, -5, -1]);
  });
});

describe("filterNegativeRows", () => {
  const rows: NegativeStockRow[] = mapNegativeBalances([
    raw({}),
    raw({
      item_id: "item-2",
      qty: -7,
      inventory_items: { sku: "MON-001", name: "Monitor PC LG 19M38A" },
      locations: { code: "STOK-BARU", name: "Stok Baru" },
    }),
  ]);

  it("pencarian toleran kapital, spasi, dan underscore", () => {
    expect(filterNegativeRows(rows, "monitor_pc")).toHaveLength(1);
    expect(filterNegativeRows(rows, "BAG   RACK")).toHaveLength(1);
    expect(filterNegativeRows(rows, "rak-002")).toHaveLength(1);
    expect(filterNegativeRows(rows, "asset baru")).toHaveLength(1);
    expect(filterNegativeRows(rows, "tidak-ada")).toHaveLength(0);
    expect(filterNegativeRows(rows, "")).toHaveLength(2);
  });
});

describe("summarizeNegativeRows", () => {
  it("menghitung jumlah baris, total kekurangan, dan per jenis stok", () => {
    const rows = mapNegativeBalances([
      raw({ qty: -3 }),
      raw({
        qty: -2,
        locations: { code: "STOK-BARU", name: "Stok Baru" },
      }),
      raw({
        qty: -4,
        locations: { code: "STOK-UNREADY", name: "Stok Unready" },
      }),
    ]);
    expect(summarizeNegativeRows(rows)).toEqual({
      rowCount: 3,
      totalShortage: 9,
      baruCount: 1,
      returCount: 1,
      unreadyCount: 1,
    });
    expect(summarizeNegativeRows([])).toEqual({
      rowCount: 0,
      totalShortage: 0,
      baruCount: 0,
      returCount: 0,
      unreadyCount: 0,
    });
  });
});

describe("sortNegativeRows & ekspor", () => {
  it("seri qty diurut nama A–Z dan baris ekspor bernomor", () => {
    const rows = sortNegativeRows(
      mapNegativeBalances([
        raw({ qty: -2, inventory_items: { sku: "Z-1", name: "Zebra" } }),
        raw({ qty: -2, inventory_items: { sku: "A-1", name: "Alpha" } }),
      ])
    );
    expect(rows.map((r) => r.name)).toEqual(["Alpha", "Zebra"]);
    const exp = buildNegativeStockExportRows(rows);
    expect(exp[0]).toMatchObject({ NO: 1, SKU: "A-1", "Stok Akhir": -2, Kurang: 2 });
    expect(exp[1].NO).toBe(2);
  });
});
