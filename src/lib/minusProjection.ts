import type { AggLine, KodeKondisi } from "./shippingUpload";

/** Barang yang stoknya akan minus kalau file ini diimpor (potong stok aktif). */
export interface MinusWarning {
  itemName: string;
  kondisi: KodeKondisi;
  stockNow: number;
  qtyOut: number;
  /** Sisa stok setelah dipotong — selalu negatif di daftar ini. */
  projected: number;
}

/**
 * Agregasi qty keluar per barang + kondisi dari baris pratinjau.
 * Hanya baris TERKIRIM yang memotong stok; baris PENDING dan barang baru
 * (itemKey "NAME:…" — belum ada di master) dilewati, sama seperti kotak
 * peringatan pratinjau.
 */
export function aggregateOutQty(
  lines: AggLine[]
): Map<string, { itemName: string; kondisi: KodeKondisi; qty: number }> {
  const out = new Map<string, { itemName: string; kondisi: KodeKondisi; qty: number }>();
  for (const l of lines) {
    if (l.isPending) continue;
    if (l.itemKey.startsWith("NAME:")) continue;
    const key = `${l.itemKey}|${l.kodeKondisi}`;
    const cur = out.get(key) ?? { itemName: l.itemName, kondisi: l.kodeKondisi, qty: 0 };
    cur.qty += l.qty;
    out.set(key, cur);
  }
  return out;
}

/**
 * Proyeksi minus dari agregasi qty keluar + saldo live per (item, lokasi).
 * `stockByItemLoc` memakai kunci `${itemId}|${locationId}`; `locByKode`
 * memetakan kode kondisi (STOK-BARU/RETUR/UNREADY) ke id lokasi.
 * Mengembalikan hanya barang yang proyeksinya negatif, diurutkan dari
 * proyeksi paling minus.
 */
export function projectMinusWarnings(
  out: Map<string, { itemName: string; kondisi: KodeKondisi; qty: number }>,
  stockByItemLoc: Map<string, number>,
  locByKode: Map<string, string>
): MinusWarning[] {
  const warnings: MinusWarning[] = [];
  for (const [key, v] of out) {
    const [itemId, kode] = key.split("|");
    const locId = locByKode.get(kode);
    if (!locId) continue;
    const now = stockByItemLoc.get(`${itemId}|${locId}`) ?? 0;
    const projected = now - v.qty;
    if (projected < 0) {
      warnings.push({
        itemName: v.itemName,
        kondisi: kode as KodeKondisi,
        stockNow: now,
        qtyOut: v.qty,
        projected,
      });
    }
  }
  warnings.sort((a, b) => a.projected - b.projected);
  return warnings;
}
