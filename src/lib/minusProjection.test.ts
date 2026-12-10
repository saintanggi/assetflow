import { describe, expect, it } from "vitest";
import {
  aggregateOutQty,
  projectMinusWarnings,
} from "./minusProjection";
import type { AggLine } from "./shippingUpload";

function line(partial: Partial<AggLine> & { itemKey: string }): AggLine {
  return {
    itemKey: partial.itemKey,
    itemName: partial.itemName ?? partial.itemKey,
    kodeKondisi: partial.kodeKondisi ?? "STOK-BARU",
    isPending: partial.isPending ?? false,
    qty: partial.qty ?? 0,
    qtySource: "qty-kolom",
    qtyFile: partial.qty ?? 0,
    qtyBarcode: 0,
    rowCount: 1,
    blankQtyRows: 0,
    rows: [],
  };
}

describe("aggregateOutQty (S-7)", () => {
  it("menjumlah qty TERKIRIM per barang + kondisi", () => {
    const out = aggregateOutQty([
      line({ itemKey: "item-a", qty: 3 }),
      line({ itemKey: "item-a", qty: 2 }),
      line({ itemKey: "item-b", kodeKondisi: "STOK-RETUR", qty: 4 }),
    ]);
    expect(out.get("item-a|STOK-BARU")).toEqual({
      itemName: "item-a",
      kondisi: "STOK-BARU",
      qty: 5,
    });
    expect(out.get("item-b|STOK-RETUR")?.qty).toBe(4);
  });

  it("melewati baris PENDING dan barang baru (NAME:…)", () => {
    const out = aggregateOutQty([
      line({ itemKey: "item-a", isPending: true, qty: 10 }),
      line({ itemKey: "NAME:Kipas Baru", qty: 7 }),
      line({ itemKey: "item-a", qty: 1 }),
    ]);
    expect([...out.keys()]).toEqual(["item-a|STOK-BARU"]);
    expect(out.get("item-a|STOK-BARU")?.qty).toBe(1);
  });
});

describe("projectMinusWarnings (S-7)", () => {
  it("hanya mengembalikan barang yang proyeksinya negatif, urut paling minus dulu", () => {
    const out = aggregateOutQty([
      line({ itemKey: "item-a", itemName: "Kipas", qty: 10 }),
      line({ itemKey: "item-b", itemName: "Kabel", qty: 3 }),
      line({ itemKey: "item-c", itemName: "Printer", qty: 5 }),
    ]);
    const stock = new Map([
      ["item-a|loc-baru", 4],
      ["item-b|loc-baru", 5],
      // item-c tanpa saldo -> 0
    ]);
    const locByKode = new Map([["STOK-BARU", "loc-baru"]]);
    const warnings = projectMinusWarnings(out, stock, locByKode);
    expect(warnings.map((w) => w.itemName)).toEqual(["Kipas", "Printer"]);
    expect(warnings[0]).toEqual({
      itemName: "Kipas",
      kondisi: "STOK-BARU",
      stockNow: 4,
      qtyOut: 10,
      projected: -6,
    });
    expect(warnings[1].projected).toBe(-5);
  });

  it("mengembalikan [] bila semua stok cukup", () => {
    const out = aggregateOutQty([line({ itemKey: "item-a", qty: 2 })]);
    const warnings = projectMinusWarnings(
      out,
      new Map([["item-a|loc-baru", 2]]),
      new Map([["STOK-BARU", "loc-baru"]])
    );
    expect(warnings).toEqual([]);
  });

  it("melewati kondisi tanpa lokasi kanonis", () => {
    const out = aggregateOutQty([
      line({ itemKey: "item-a", kodeKondisi: "STOK-UNREADY", qty: 9 }),
    ]);
    const warnings = projectMinusWarnings(
      out,
      new Map(),
      new Map([["STOK-BARU", "loc-baru"]])
    );
    expect(warnings).toEqual([]);
  });
});
