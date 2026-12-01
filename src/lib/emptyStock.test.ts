import { describe, expect, it } from "vitest";
import {
  buildEmptyStockExportRows,
  classifyMovement,
  getRestockAdvice,
  matchesEmptyScope,
  type EmptyStockRow,
} from "./emptyStock";

describe("emptyStock helpers", () => {
  it("mengklasifikasikan fast, medium, slow, dan never secara konsisten", () => {
    expect(classifyMovement(3, 5, "2026-11-20")).toBe("fast");
    expect(classifyMovement(1, 12, "2026-11-20")).toBe("fast");
    expect(classifyMovement(2, 4, "2026-11-15")).toBe("medium");
    expect(classifyMovement(0, 0, "2026-07-01")).toBe("slow");
    expect(classifyMovement(0, 0, null)).toBe("never");
  });

  it("memfilter cakupan total, ready, dan baru secara akurat", () => {
    const totallyEmpty = { qtyBaru: 0, qtyRetur: 0, qtyTotal: 0 };
    const onlyUnready = { qtyBaru: 0, qtyRetur: 0, qtyTotal: 2 };
    const onlyRetur = { qtyBaru: 0, qtyRetur: 3, qtyTotal: 3 };
    const hasBaru = { qtyBaru: 5, qtyRetur: 0, qtyTotal: 5 };

    expect(matchesEmptyScope(totallyEmpty, "total")).toBe(true);
    expect(matchesEmptyScope(onlyUnready, "total")).toBe(false);
    expect(matchesEmptyScope(onlyUnready, "ready")).toBe(true);
    expect(matchesEmptyScope(onlyRetur, "ready")).toBe(false);
    expect(matchesEmptyScope(onlyRetur, "baru")).toBe(true);
    expect(matchesEmptyScope(hasBaru, "baru")).toBe(false);
  });

  it("memprioritaskan rekomendasi restock saat ada antrean atau fast moving", () => {
    expect(
      getRestockAdvice({ movementClass: "slow", pendingReqQty: 2, qtyRetur: 0, qtyBaru: 0 })
    ).toContain("antrean");
    expect(
      getRestockAdvice({ movementClass: "fast", pendingReqQty: 0, qtyRetur: 0, qtyBaru: 0 })
    ).toContain("Prioritas restock");
    expect(
      getRestockAdvice({ movementClass: "slow", pendingReqQty: 0, qtyRetur: 0, qtyBaru: 0 })
    ).toContain("Slow moving");
  });

  it("membentuk baris ekspor laporan lengkap dengan header periode", () => {
    const sample: EmptyStockRow = {
      itemId: "id-1",
      sku: "PSU-001",
      name: "Power Supply CCTV",
      brand: "Hikvision",
      categoryName: "CCTV",
      unitCode: "PCS",
      minStock: 5,
      qtyBaru: 0,
      qtyRetur: 0,
      qtyUnready: 0,
      qtyTotal: 0,
      outFreq: 4,
      outQty: 15,
      lastOutDate: "2026-11-20",
      daysSinceOut: 5,
      pendingReqQty: 3,
      movementClass: "fast",
    };
    const out = buildEmptyStockExportRows([sample], 90);
    expect(out).toHaveLength(1);
    expect(out[0]["SKU"]).toBe("PSU-001");
    expect(out[0]["Frek. Keluar (90 Hr)"]).toBe(4);
    expect(out[0]["Kategori Pergerakan"]).toBe("Sering Keluar (Fast Moving)");
  });
});
