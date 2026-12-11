/** Pasangan barang yang berbagi barcode (mis. AC Indoor ↔ AC Outdoor).

Satu set AC split punya SATU nomor barcode untuk kedua unitnya (indoor +
outdoor), jadi aturan "1 barcode = 1 unit" perlu pengecualian: barcode yang
sudah terdaftar di satu sisi pasangan BOLEH didaftarkan juga di sisi lain,
asal kondisinya sama (BARU↔BARU / RETUR↔RETUR). Daftar pasangan hidup di
tabel public.inventory_item_pairs (migrasi 20261211000001_item_pairs.sql)
dan dimuat sekali per halaman — jangan fetch per barcode.

Logika murni (buildItemPairMap / arePaired / getPartner /
isPairAllowedDuplicate) dipisah dari fetch (loadItemPairs) supaya bisa
dites unit tanpa Supabase.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** Map dua arah: item_id -> item_id pasangannya. */
export type ItemPairMap = Map<string, string>;

export interface ItemPairRow {
  item_a_id: string;
  item_b_id: string;
}

/**
 * Bangun map dua arah dari baris inventory_item_pairs. Baris yang
 * item-nya sama di kedua sisi dilewati; bila satu item muncul di dua
 * pasang (data aneh), pasangan pertama yang menang.
 */
export function buildItemPairMap(rows: ItemPairRow[]): ItemPairMap {
  const map = new Map<string, string>();
  for (const row of rows) {
    const a = row.item_a_id;
    const b = row.item_b_id;
    if (!a || !b || a === b) continue;
    // Bila salah satu sisi sudah punya pasangan (data aneh: satu item di
    // dua pasang), seluruh baris dilewati supaya map tetap simetris —
    // pasangan pertama menang untuk kedua sisinya.
    if (map.has(a) || map.has(b)) continue;
    map.set(a, b);
    map.set(b, a);
  }
  return map;
}

/** Muat semua pasangan dari DB menjadi map dua arah. */
export async function loadItemPairs(db: SupabaseClient): Promise<ItemPairMap> {
  const { data, error } = await db
    .from("inventory_item_pairs")
    .select("item_a_id, item_b_id");
  if (error) throw new Error(error.message);
  return buildItemPairMap((data ?? []) as ItemPairRow[]);
}

/** True bila kedua item berbeda dan tercatat sebagai pasangan. */
export function arePaired(map: ItemPairMap, itemA: string, itemB: string): boolean {
  if (!itemA || !itemB || itemA === itemB) return false;
  return map.get(itemA) === itemB;
}

/** Item pasangan dari satu item, atau null bila tidak berpasangan. */
export function getPartner(map: ItemPairMap, itemId: string): string | null {
  if (!itemId) return null;
  return map.get(itemId) ?? null;
}

/**
 * Catatan info untuk satu hit lookup yang diizinkan karena pasangan
 * (dipakai semua jalur input supaya teksnya sama): menyebut nama barang
 * pemiliknya. Null bila hit ini BUKAN pengecualian pasangan.
 */
export function pairAllowedNote(
  pairs: ItemPairMap,
  ownerItemId: string | null | undefined,
  ownerItemName: string | null | undefined,
  ownerKondisi: string | null | undefined,
  targetItemId: string | null | undefined,
  targetKondisi: string | null | undefined
): string | null {
  if (!ownerItemId || !targetItemId || !targetKondisi) return null;
  if (!isPairAllowedDuplicate(pairs, ownerItemId, ownerKondisi ?? "", targetItemId, targetKondisi)) {
    return null;
  }
  return `juga terdaftar di ${ownerItemName ?? "barang pasangan"}${ownerKondisi ? ` (${ownerKondisi})` : ""} — barang pasangan`;
}
/**
 * SATU-SATUNYA aturan pengecualian dobel barcode, dipakai semua jalur
 * input (modal Tambah Barcode, template registrasi, Barang Masuk).
 *
 * Barcode yang sudah terdaftar di `ownerItemId` BOLEH didaftarkan lagi ke
 * (`targetItemId`, `targetKondisi`) hanya bila pemilik dan target
 * berpasangan DAN kondisinya sama (BARU↔BARU / RETUR↔RETUR).
 * Item yang sama selalu ditolak (duplikat), apa pun kondisinya; barang
 * yang tidak berpasangan juga ditolak. Status pemilik (di_gudang /
 * terkirim) tidak memengaruhi keputusan ini.
 */
export function isPairAllowedDuplicate(
  pairs: ItemPairMap,
  ownerItemId: string,
  ownerKondisi: string,
  targetItemId: string,
  targetKondisi: string
): boolean {
  if (!ownerItemId || !targetItemId || ownerItemId === targetItemId) return false;
  if (ownerKondisi.trim().toUpperCase() !== targetKondisi.trim().toUpperCase()) {
    return false;
  }
  return arePaired(pairs, ownerItemId, targetItemId);
}
