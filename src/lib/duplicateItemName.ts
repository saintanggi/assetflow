/**
 * T-3 (audit 10 Des 2026): cek duplikat nama barang sebelum tambah master.
 *
 * Normalisasi dilakukan di server oleh RPC find_item_by_normalized_name()
 * (migrasi 20261210000004) dengan aturan yang sama seperti normalizeItemName()
 * di shippingUpload.ts: kapital, spasi, underscore, dan strip dianggap sama
 * ("Kabel UTP" == "kabel_utp"). Cek di server — bukan di state halaman —
 * karena halaman Master memakai paginasi server (K-4) dan tidak memegang
 * seluruh master di client.
 *
 * Bila RPC gagal (mis. migrasi belum diterapkan / gangguan jaringan),
 * kembalikan null dan biarkan insert jalan: pengaman lapis kedua — UNIQUE
 * index uq_inventory_items_name_norm — tetap menolak duplikat di DB
 * (error 23505), yang diterjemahkan onAddItem ke pesan yang sama.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/** Barang yang sudah ada di master — dipakai pesan penolakan duplikat (T-3). */
export interface ExistingItemRef {
  id: string;
  sku: string;
  name: string;
}

/**
 * Pesan penolakan duplikat — menyebut NAMA barang yang sudah ada (bukan UUID)
 * dan mengarahkan untuk mengedit barang itu, sesuai aturan tetap
 * "barang yang sudah ada jangan didobel (timpa/update)".
 */
export function duplicateItemMessage(existing: ExistingItemRef): string {
  return `Barang "${existing.name}" sudah ada (SKU ${existing.sku}) — edit barang yang sudah ada, jangan menambah duplikat.`;
}

/**
 * Cari barang di master yang namanya sama setelah dinormalisasi.
 * Mengembalikan null bila belum ada. Melempar hanya bila respons RPC
 * bentuknya tidak dikenali; error RPC sendiri dianggap "tidak ketemu"
 * (pengaman lapis kedua di DB tetap berlaku).
 */
export async function findItemByNormalizedName(
  client: SupabaseClient,
  name: string
): Promise<ExistingItemRef | null> {
  const { data, error } = await client.rpc("find_item_by_normalized_name", {
    p_name: name,
  });
  if (error) {
    console.warn(
      "[T-3] cek duplikat nama gagal, lanjut insert (index unik tetap menjaga):",
      error.message
    );
    return null;
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.name !== "string") return null;
  return {
    id: r.id,
    sku: typeof r.sku === "string" ? r.sku : "",
    name: r.name,
  };
}
