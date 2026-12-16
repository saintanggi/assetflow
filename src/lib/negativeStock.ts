import { normalizeItemName } from "./shippingUpload";

/**
 * Stok Minus — daftar saldo barang yang qty-nya di bawah nol.
 *
 * Anggi meminta menu khusus supaya stok minus terlihat sekaligus, tanpa
 * memeriksa barang satu per satu. Modul ini murni logika tampilan baca:
 * pemetaan baris saldo, jenis stok dari kode lokasi, pencarian toleran,
 * urutan paling minus, ringkasan, dan baris ekspor Excel. Tidak mengubah
 * data atau logika sistem yang berjalan.
 */

export type NegativeStockKind = "baru" | "retur" | "unready";

export const NEGATIVE_KIND_LABELS: Record<NegativeStockKind, string> = {
  baru: "ASSET BARU",
  retur: "ASSET RETUR",
  unready: "UNREADY",
};

/** Jenis stok dari AKHIRAN kode lokasi (STOK-BARU, CEMPAKA_PUTIH-RETUR, dst.). */
export function negativeStockKindOf(locCode: string): NegativeStockKind {
  const code = (locCode ?? "").trim().toUpperCase();
  if (code.endsWith("-BARU")) return "baru";
  if (code.endsWith("-RETUR")) return "retur";
  return "unready";
}

export interface NegativeStockRow {
  itemId: string;
  sku: string;
  name: string;
  unitCode: string;
  minStock: number;
  locationCode: string;
  locationName: string;
  kind: NegativeStockKind;
  kindLabel: string;
  /** Saldo akhir (negatif). */
  qty: number;
  /** Kekurangan = nilai absolut qty. */
  shortage: number;
}

interface RawUnit {
  code?: string | null;
}

interface RawItem {
  sku?: string | null;
  name?: string | null;
  min_stock?: number | string | null;
  units?: RawUnit | RawUnit[] | null;
}

interface RawLocation {
  code?: string | null;
  name?: string | null;
  warehouses?: { name?: string | null } | { name?: string | null }[] | null;
}

/** Bentuk mentah satu baris inventory_balances + embed item & lokasi. */
export interface RawNegativeBalance {
  item_id: string;
  location_id: string;
  qty: number | string;
  inventory_items?: RawItem | RawItem[] | null;
  locations?: RawLocation | RawLocation[] | null;
}

function first<T>(v: T | T[] | null | undefined): T | null {
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

/**
 * Petakan baris mentah menjadi baris tampilan. Baris yang qty-nya ternyata
 * tidak negatif (mis. data berubah di tengah muat) dibuang — menu ini hanya
 * menampilkan yang benar-benar minus.
 */
export function mapNegativeBalances(raw: RawNegativeBalance[]): NegativeStockRow[] {
  const rows: NegativeStockRow[] = [];
  for (const r of raw) {
    const qty = Number(r.qty ?? 0);
    if (!Number.isFinite(qty) || qty >= 0) continue;
    const item = first(r.inventory_items);
    const loc = first(r.locations);
    const warehouse = first(loc?.warehouses);
    const locationCode = (loc?.code ?? "").trim().toUpperCase();
    const kind = negativeStockKindOf(locationCode);
    const locName = (loc?.name ?? "").trim();
    rows.push({
      itemId: r.item_id,
      sku: (item?.sku ?? "").trim(),
      name: (item?.name ?? "").trim() || "(nama barang tidak ditemukan)",
      unitCode: (first(item?.units)?.code ?? "").trim() || "PCS",
      minStock: Number(item?.min_stock ?? 0),
      locationCode,
      locationName: warehouse?.name
        ? `${warehouse.name} — ${locName || locationCode}`
        : locName || locationCode || "—",
      kind,
      kindLabel: NEGATIVE_KIND_LABELS[kind],
      qty,
      shortage: Math.abs(qty),
    });
  }
  return sortNegativeRows(rows);
}

/** Urut paling minus di atas; seri diurut nama barang A–Z. */
export function sortNegativeRows(rows: NegativeStockRow[]): NegativeStockRow[] {
  return [...rows].sort(
    (a, b) => a.qty - b.qty || a.name.localeCompare(b.name, "id")
  );
}

/**
 * Pencarian toleran aturan tetap Anggi: beda kapital, spasi, atau underscore
 * tetap menemukan barang yang sama (SKU, nama, jenis stok, lokasi).
 */
export function filterNegativeRows(
  rows: NegativeStockRow[],
  search: string
): NegativeStockRow[] {
  const q = normalizeItemName(search ?? "");
  if (!q) return rows;
  return rows.filter((r) =>
    [r.sku, r.name, r.kindLabel, r.locationCode, r.locationName].some((v) =>
      normalizeItemName(v).includes(q)
    )
  );
}

export interface NegativeStockSummary {
  /** Jumlah baris (barang × lokasi) yang minus. */
  rowCount: number;
  /** Total unit kekurangan (jumlah nilai absolut qty). */
  totalShortage: number;
  baruCount: number;
  returCount: number;
  unreadyCount: number;
}

export function summarizeNegativeRows(
  rows: NegativeStockRow[]
): NegativeStockSummary {
  return {
    rowCount: rows.length,
    totalShortage: rows.reduce((a, r) => a + r.shortage, 0),
    baruCount: rows.filter((r) => r.kind === "baru").length,
    returCount: rows.filter((r) => r.kind === "retur").length,
    unreadyCount: rows.filter((r) => r.kind === "unready").length,
  };
}

/** Baris ekspor Excel — angka tetap angka, bukan teks. */
export function buildNegativeStockExportRows(rows: NegativeStockRow[]) {
  return rows.map((r, i) => ({
    NO: i + 1,
    SKU: r.sku,
    "Nama Barang": r.name,
    Satuan: r.unitCode,
    "Stok Minimum": r.minStock,
    "Jenis Stok": r.kindLabel,
    Lokasi: r.locationName,
    "Kode Lokasi": r.locationCode,
    "Stok Akhir": r.qty,
    Kurang: r.shortage,
  }));
}
