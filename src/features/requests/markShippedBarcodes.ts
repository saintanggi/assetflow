/**
 * Penanda status terkirim (best-effort) untuk barcode unit setelah
 * pengiriman keluar berhasil — bagian dari fitur "Penerimaan Barcode".
 *
 * Dipakai SEMUA call site pengiriman (Kirim Cepat, Kirim, Upload Dokumen)
 * tepat setelah RPC pengiriman sukses, dan HANYA setelah sukses. Sengaja
 * best-effort: kegagalan penandaan tidak boleh menggagalkan / menunda
 * pengiriman yang sudah tercatat — error hanya dicatat ke console.
 *
 * Library barcode-nya sendiri tinggal di `src/lib/unitBarcodes.ts`
 * (`markBarcodesShipped`): mengupdate baris berstatus 'di_gudang'
 * menjadi 'terkirim'. Modul ini hanya mengumpulkan kode + membungkus
 * pemanggilan agar aman dipanggil dari halaman.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  markBarcodesShipped,
  type MarkBarcodesShippedResult,
} from "../../lib/unitBarcodes";

export type { MarkBarcodesShippedResult };

/**
 * Susun peringatan untuk kode yang TIDAK berhasil ditandai terkirim (tidak
 * dikenal / sudah terkirim sebelumnya). Null bila semua kode berhasil.
 * Pesan menyebut kodenya supaya operator bisa memeriksa ejaannya (R-1).
 */
export function formatUnmarkedBarcodeWarning(
  result: MarkBarcodesShippedResult
): string | null {
  const parts: string[] = [];
  if (result.unknown.length > 0) {
    parts.push(`tidak dikenal: ${result.unknown.join(", ")}`);
  }
  if (result.alreadyShipped.length > 0) {
    parts.push(`sudah terkirim sebelumnya: ${result.alreadyShipped.join(", ")}`);
  }
  if ((result.failed ?? []).length > 0) {
    parts.push(`gagal ditandai (error sistem): ${(result.failed ?? []).join(", ")}`);
  }
  if (parts.length === 0) return null;
  return (
    `Barcode tidak ditandai terkirim (${parts.join("; ")}). ` +
    "Periksa ejaan barcode / status unit di Lacak Barcode — pengiriman tetap tercatat, tapi unit di atas masih berstatus di gudang."
  );
}

/**
 * Tandai barcode sebagai terkirim. Diam bila tidak ada kode (bukan error).
 * Menelan error apa pun dari `markBarcodesShipped` — pemanggil tidak perlu
 * try/catch sendiri dan alur/return value pengiriman tidak berubah.
 * Mengembalikan rincian (atau null bila tidak ada kode / panggilan gagal)
 * supaya pemanggil bisa memperingatkan kode yang tidak ketemu (R-1).
 */
export async function markShippedBarcodesBestEffort(
  db: SupabaseClient,
  codes: string[],
  keluarTransactionId: string | null,
  gerai: string | null,
  scope?: { itemIds?: string[]; kondisi?: ("BARU" | "RETUR" | "UNREADY")[] }
): Promise<MarkBarcodesShippedResult | null> {
  if (codes.length === 0) return null;
  try {
    return await markBarcodesShipped(db, codes, keluarTransactionId, gerai, scope);
  } catch (err) {
    // Kegagalan dilaporkan sebagai failed (bukan null diam-diam) supaya
    // operator tahu unit mana yang statusnya belum berubah.
    console.warn("[penerimaan-barcode] gagal menandai barcode terkirim:", err);
    return { marked: [], unknown: [], alreadyShipped: [], failed: [...codes] };
  }
}

/**
 * Pecah nilai barcode yang bisa berisi banyak kode dipisah baris baru
 * (kolom `barcode` request_items / input kirim cepat), rapikan, buang
 * yang kosong, dan hilangkan duplikat dengan urutan pertama dipertahankan.
 */
export function collectBarcodes(values: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    for (const part of (v ?? "").split(/[\n,;]+/)) {
      const code = part.trim();
      if (code && !seen.has(code)) {
        seen.add(code);
        out.push(code);
      }
    }
  }
  return out;
}

/**
 * Seperti collectBarcodes, tapi dibatasi sebanyak qty kirim per baris.
 * Dipakai saat kirim sebagian: bila satu baris mencantumkan 5 barcode
 * tapi hanya 3 yang dikirim, hanya 3 kode pertama yang ditandai terkirim
 * — sisanya tetap di_gudang. `qty` 0 / kosong = tidak ada kode yang diambil.
 */
export function collectBarcodesWithQty(
  pairs: { barcode: string | null | undefined; qty: number }[]
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { barcode, qty } of pairs) {
    if (!qty || qty <= 0) continue;
    const codes = (barcode ?? "")
      .split(/[\n,;]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    for (const code of codes.slice(0, qty)) {
      if (!seen.has(code)) {
        seen.add(code);
        out.push(code);
      }
    }
  }
  return out;
}

/**
 * Seperti collectBarcodesWithQty, tetapi konsumsi kode BERURUTAN antar
 * pasangan: pasangan berikutnya mengambil kode BERIKUTNYA yang belum
 * diambil, bukan mengiris ulang dari awal. Dipakai jalur Upload Dokumen
 * untuk pelunasan pending + kelebihan qty — pasangan pending qty 6 dan
 * pasangan excess qty 4 atas daftar 10 kode yang sama harus menandai
 * 10 kode, bukan 6 (audit 15 Des 2026). Fungsi lama tidak diubah supaya
 * perilaku halaman Kirim yang sudah berjalan tidak berubah.
 */
export function collectBarcodesWithQtySequential(
  pairs: { barcode: string | null | undefined; qty: number }[]
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { barcode, qty } of pairs) {
    if (!qty || qty <= 0) continue;
    const codes = (barcode ?? "")
      .split(/[\n,;]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    let taken = 0;
    for (const code of codes) {
      if (taken >= qty) break;
      if (seen.has(code)) continue;
      seen.add(code);
      out.push(code);
      taken++;
    }
  }
  return out;
}
