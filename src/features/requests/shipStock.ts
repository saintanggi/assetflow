/**
 * Aturan lokasi pemotong stok saat pengiriman permintaan + penerjemah pesan
 * error RPC `ship_request_items` ke bahasa yang bisa ditindaklanjuti.
 *
 * Kenapa dipisah dari halaman: menu Persediaan menampilkan stok TOTAL semua
 * lokasi, sedangkan RPC memotong stok dari SATU lokasi sesuai Status Aset
 * (lihat migrasi 20261016000032):
 *
 *     ASSET BARU   -> STOK-BARU
 *     ASSET RETUR  -> STOK-RETUR
 *     UNREADY      -> STOK-UNREADY
 *
 * Jadi stok bisa terlihat "ada 22" di Persediaan tetapi pengiriman tetap gagal
 * karena saldo lokasi pemotongnya 0 atau minus. Helper di sini dipakai untuk
 * menampilkan saldo per lokasi dan menjelaskan penolakan tersebut.
 */
import {
  EXCEL_STATUS_ASET_LOKASI,
  type ExcelStatusAset,
} from "../../types/database";
import { parseStatusAset } from "../../lib/requestStatus";

export type LocationRow = { id: string; code: string; name: string };

/** Saldo per barang (total semua lokasi), key: item_id. */
export interface StockMap {
  [itemId: string]: number;
}

/** Saldo per kombinasi barang + lokasi, key: `item_id|location_id`. */
export interface StockByLocationMap {
  [itemLocationKey: string]: number;
}

export const locKey = (itemId: string, locationId: string) => `${itemId}|${locationId}`;

/** Kebalikan dari EXCEL_STATUS_ASET_LOKASI: kode lokasi -> jenis aset. */
export const ASET_BY_LOCATION_CODE: Record<string, ExcelStatusAset> = {
  "STOK-BARU": "ASSET BARU",
  "STOK-RETUR": "ASSET RETUR",
  "STOK-UNREADY": "UNREADY",
};

const fmtQty = (n: number) =>
  Number(n).toLocaleString("id-ID", { maximumFractionDigits: 3 });

/** Lokasi pemotong stok untuk satu baris permintaan (sama dengan aturan RPC). */
export function targetLocationOf(
  item: { status_aset?: string | null },
  locations: LocationRow[]
) {
  const aset = parseStatusAset(item.status_aset);
  const code = EXCEL_STATUS_ASET_LOKASI[aset];
  const loc = locations.find((l) => l.code.toUpperCase() === code.toUpperCase());
  return { aset, code, loc };
}

/** Rincian saldo semua lokasi, mis. "STOK-RETUR 22, STOK-BARU 0". */
export function stockBreakdown(
  itemId: string,
  locations: LocationRow[],
  stockByLoc: StockByLocationMap
): string {
  return locations
    .map((l) => ({ code: l.code, qty: stockByLoc[locKey(itemId, l.id)] ?? 0 }))
    .filter((x) => x.qty !== 0)
    .sort((a, b) => b.qty - a.qty)
    .map((x) => `${x.code} ${fmtQty(x.qty)}`)
    .join(", ");
}

/** Lokasi lain yang saldonya cukup untuk qty tertentu (kandidat pemindahan). */
export function bestAlternativeLocation(
  itemId: string,
  locations: LocationRow[],
  stockByLoc: StockByLocationMap,
  qty: number,
  excludeLocationId?: string
) {
  return locations
    .map((l) => ({ l, qty: stockByLoc[locKey(itemId, l.id)] ?? 0 }))
    .filter((x) => x.l.id !== excludeLocationId && x.qty >= qty && qty > 0)
    .sort((a, b) => b.qty - a.qty)[0];
}

/** Baris permintaan minimal yang dibutuhkan formatShipError: id baris
 *  (request_item_id) + id barang + nama barang. RequestItem lengkap tetap
 *  cocok; pemanggil yang hanya punya peta id→nama (Upload Dokumen) boleh
 *  membangunnya dari peta itu. */
export interface ShipErrorItem {
  id: string;
  item_id: string;
  status_aset?: string | null;
  inventory_items?: { name?: string | null } | null;
}

export interface ShipErrorContext {
  items: ShipErrorItem[];
  /** Lokasi + saldo boleh kosong (Upload Dokumen tidak memuatnya) — cabang
   *  "Stok tidak mencukupi" tetap menyebut nama barang, tanpa rincian saldo. */
  locations?: LocationRow[];
  stock?: StockMap;
  stockByLoc?: StockByLocationMap;
}

/**
 * Ubah pesan error teknis (berisi UUID) menjadi bahasa yang mudah dipahami:
 * nama barang, lokasi pemotong, saldo lokasi itu (termasuk bila negatif),
 * rincian stok semua lokasi, dan langkah perbaikan.
 *
 * Satu-satunya formatShipError di codebase (R-2): dipakai RequestDetailPage
 * (konteks lengkap: lokasi + saldo) dan RequestUploadPage (hanya peta
 * id→nama). Pesan RPC baru (migrasi 20261210000012) sudah menyebut nama
 * barang; pemetaan id→nama di sini menjaga pesan lama / jalur lain yang
 * masih membawa UUID.
 */
export function formatShipError(raw: string, ctx: ShipErrorContext): string {
  const locations = ctx.locations ?? [];
  const stock = ctx.stock ?? {};
  const stockByLoc = ctx.stockByLoc ?? {};
  const m = raw.match(
    /Stok tidak mencukupi \(item ([0-9a-f-]{36}),?\s*lokasi ([0-9a-f-]{36})\):\s*tersedia\s*(-?[\d.,]+),\s*perubahan\s*(-?[\d.,]+)/i
  );
  if (m) {
    const item = ctx.items.find((x) => x.item_id === m[1]);
    const itemName = item?.inventory_items?.name ?? "barang";
    const loc = locations.find((l) => l.id === m[2]);
    const locLabel = loc ? `${loc.code} — ${loc.name}` : "lokasi pemotong stok";
    const avail = Number(m[3].replace(/\s/g, ""));
    const need = Math.abs(Number(m[4].replace(/\s/g, "")));
    const hasStock = item ? item.item_id in stock : false;
    const total = item ? (stock[item.item_id] ?? 0) : 0;
    const rincian = item ? stockBreakdown(item.item_id, locations, stockByLoc) : "";
    const parts: string[] = [
      `Stok "${itemName}" di lokasi ${locLabel} tidak cukup: tersedia ${fmtQty(avail)}, dibutuhkan ${fmtQty(need)}.`,
    ];

    if (item && hasStock) {
      const target = targetLocationOf(item, locations);
      parts.push(
        `Stok total semua lokasi ${fmtQty(total)}${rincian ? ` (${rincian})` : ""}. ` +
          `Baris ini dipotong dari ${target.code} karena Status Aset ${target.aset}.`
      );
    }
    if (avail < 0) {
      parts.push(
        "Saldo lokasi ini minus, sehingga setiap pengiriman ditolak. Perbaiki dulu saldonya di menu Stock Opname, atau pindahkan stok dari lokasi lain."
      );
    }

    if (item && hasStock) {
      const alt = bestAlternativeLocation(
        item.item_id,
        locations,
        stockByLoc,
        need,
        loc?.id
      );
      if (alt) {
        const current = parseStatusAset(item.status_aset ?? null);
        const asetForAlt = ASET_BY_LOCATION_CODE[alt.l.code.toUpperCase()];
        parts.push(
          `Stok ${fmtQty(alt.qty)} ada di ${alt.l.code} — pindahkan stoknya ke ${
            loc?.code ?? "lokasi pemotong"
          } (Transfers/Stock Opname)${
            asetForAlt && asetForAlt !== current
              ? `, atau ubah Status Aset baris ini dari ${current} ke ${asetForAlt}`
              : ""
          }.`
        );
      }
    }
    return parts.join(" ");
  }
  // "Item belum di-approve (id <uuid>)" — uuid-nya request_item_id: petakan
  // ke nama barang bila dikenal, bukan sekadar disamarkan jadi "[id]".
  const mApprove = raw.match(/Item belum di-approve \(id ([0-9a-f-]{36})\)/i);
  if (mApprove) {
    const found =
      ctx.items.find((x) => x.id === mApprove[1]) ??
      ctx.items.find((x) => x.item_id === mApprove[1]);
    const name = found?.inventory_items?.name;
    if (name) {
      return `Item "${name}" belum di-approve — setujui dulu di menu Review sebelum dikirim.`;
    }
  }
  return (
    raw
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]")
      .trim() || "Gagal mengirim."
  );
}

/* ------------------------------------------------------------------ */
/* Ringkasan stok untuk form Buat Permintaan                           */
/* ------------------------------------------------------------------ */

/** Urutan tampilan ringkasan stok: Baru, Retur, Unready. */
export const STOCK_SUMMARY_CODES = ["STOK-BARU", "STOK-RETUR", "STOK-UNREADY"] as const;

export interface ItemStockLine {
  code: string;
  /** Label pendek untuk UI, mis. "Baru" / "Retur" / "Unready". */
  label: string;
  qty: number;
}

const SHORT_LABEL: Record<string, string> = {
  "STOK-BARU": "Baru",
  "STOK-RETUR": "Retur",
  "STOK-UNREADY": "Unready",
};

/**
 * Sisa stok satu barang per lokasi kategori (Baru/Retur/Unready), siap
 * ditampilkan di bawah kolom pilih barang pada form permintaan.
 */
export function itemStockLines(
  itemId: string,
  locations: LocationRow[],
  stockByLoc: StockByLocationMap
): ItemStockLine[] {
  const lines: ItemStockLine[] = [];
  for (const code of STOCK_SUMMARY_CODES) {
    const loc = locations.find((l) => l.code.toUpperCase() === code);
    if (!loc) continue;
    lines.push({
      code,
      label: SHORT_LABEL[code] ?? code,
      qty: stockByLoc[locKey(itemId, loc.id)] ?? 0,
    });
  }
  return lines;
}

/**
 * Saldo lokasi yang akan dipotong untuk Status Asset tertentu, dipakai untuk
 * memperingatkan lebih awal bila qty permintaan melebihi stok lokasi itu.
 */
export function stockForAset(
  itemId: string,
  aset: ExcelStatusAset,
  locations: LocationRow[],
  stockByLoc: StockByLocationMap
): { code: string; qty: number; loc?: LocationRow } {
  const code = EXCEL_STATUS_ASET_LOKASI[aset];
  const loc = locations.find((l) => l.code.toUpperCase() === code.toUpperCase());
  return {
    code,
    qty: loc ? (stockByLoc[locKey(itemId, loc.id)] ?? 0) : 0,
    loc,
  };
}

/** Pesan peringatan singkat bila qty melebihi stok lokasi pemotong. */
export function stockShortageHint(
  qty: number,
  aset: ExcelStatusAset,
  stock: { code: string; qty: number }
): string | null {
  if (!(qty > 0)) return null;
  if (stock.qty >= qty) return null;
  const kurang = qty - stock.qty;
  return (
    `Qty ${fmtQty(qty)} melebihi stok ${stock.code} (${fmtQty(stock.qty)}). ` +
    `Kurang ${fmtQty(kurang)} untuk Status Asset ${aset} — sisa bisa menunggu stok atau pilih Status Asset lain.`
  );
}
