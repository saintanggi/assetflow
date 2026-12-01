/**
 * Helper murni untuk halaman & laporan Stok Kosong (/persediaan/stok-kosong).
 * Memisahkan logika filter cakupan stok kosong, label klasifikasi pergerakan
 * (Fast / Medium / Slow Moving / Belum Pernah Keluar), dan pembentukan baris ekspor
 * agar mudah diuji dan konsisten antara tampilan tabel, Excel, dan CSV.
 */

export type EmptyScope = "total" | "ready" | "baru";
export type MovementClass = "fast" | "medium" | "slow" | "never";

export interface EmptyStockRow {
  itemId: string;
  sku: string;
  name: string;
  brand: string | null;
  categoryName: string | null;
  unitCode: string;
  minStock: number;
  qtyBaru: number;
  qtyRetur: number;
  qtyUnready: number;
  qtyTotal: number;
  outFreq: number;
  outQty: number;
  lastOutDate: string | null;
  daysSinceOut: number | null;
  pendingReqQty: number;
  movementClass: MovementClass;
}

export const MOVEMENT_LABELS: Record<MovementClass, string> = {
  fast: "Sering Keluar (Fast Moving)",
  medium: "Sedang (Medium Moving)",
  slow: "Slow Moving",
  never: "Belum Pernah Keluar",
};

export const MOVEMENT_SHORT_LABELS: Record<MovementClass, string> = {
  fast: "Sering Keluar",
  medium: "Sedang",
  slow: "Slow Moving",
  never: "Belum Pernah",
};

export const SCOPE_LABELS: Record<EmptyScope, string> = {
  total: "Kosong Total (Semua Kondisi = 0)",
  ready: "Kosong Siap Kirim (Baru + Retur = 0)",
  baru: "Kosong Asset Baru (= 0)",
};

/** Cek apakah suatu barang termasuk dalam cakupan stok kosong yang dipilih. */
export function matchesEmptyScope(row: Pick<EmptyStockRow, "qtyBaru" | "qtyRetur" | "qtyTotal">, scope: EmptyScope): boolean {
  if (scope === "total") return row.qtyTotal <= 0;
  if (scope === "ready") return row.qtyBaru + row.qtyRetur <= 0;
  return row.qtyBaru <= 0;
}

/** Rekomendasi tindakan singkat berdasarkan pergerakan & antrean permintaan. */
export function getRestockAdvice(row: Pick<EmptyStockRow, "movementClass" | "pendingReqQty" | "qtyRetur" | "qtyBaru">): string {
  if (row.pendingReqQty > 0) return "Segera restock — ada antrean permintaan";
  if (row.movementClass === "fast") return "Prioritas restock — barang sering keluar";
  if (row.movementClass === "medium") {
    return row.qtyBaru <= 0 && row.qtyRetur > 0
      ? "Cek stok retur atau siapkan restock"
      : "Pertimbangkan restock berkala";
  }
  if (row.movementClass === "slow") return "Slow moving — restock hanya jika diminta";
  return "Belum ada pemakaian — cek apakah masih aktif";
}

/** Klasifikasi pergerakan (sama persis dengan RPC SQL `get_empty_stock`). */
export function classifyMovement(
  outFreq: number,
  outQty: number,
  lastOutDate: string | null
): MovementClass {
  if (outFreq >= 3 || outQty >= 10) return "fast";
  if (outFreq >= 1 || outQty > 0) return "medium";
  if (lastOutDate) return "slow";
  return "never";
}

/** Bentuk baris data siap ekspor untuk Excel (.xlsx) & CSV. */
export function buildEmptyStockExportRows(rows: EmptyStockRow[], windowDays: number) {
  return rows.map((r, idx) => ({
    No: idx + 1,
    SKU: r.sku,
    "Nama Barang": r.name,
    Merek: r.brand ?? "",
    Kategori: r.categoryName ?? "",
    Satuan: r.unitCode,
    "Stok Baru": r.qtyBaru,
    "Stok Retur": r.qtyRetur,
    "Stok Unready": r.qtyUnready,
    "Total Stok": r.qtyTotal,
    "Stok Min": r.minStock,
    "Antrean Permintaan": r.pendingReqQty,
    [`Frek. Keluar (${windowDays} Hr)`]: r.outFreq,
    [`Qty Keluar (${windowDays} Hr)`]: r.outQty,
    "Terakhir Keluar": r.lastOutDate ?? "Belum pernah",
    "Kategori Pergerakan": MOVEMENT_LABELS[r.movementClass],
    "Rekomendasi": getRestockAdvice(r),
  }));
}
