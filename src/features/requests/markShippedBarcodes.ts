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
 * menjadi 'terkirim'. Barcode pengiriman yang belum pernah terdaftar
 * sekalian didaftarkan sebagai terkirim (`registerShippedBarcodes`)
 * supaya Daftar Barcode tahu barang itu pernah keluar ke mana.
 * Modul ini hanya mengumpulkan kode + membungkus pemanggilan agar aman
 * dipanggil dari halaman.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  isRealBarcodeToken,
  markBarcodesShipped,
  normalizeBarcode,
  registerShippedBarcodes,
  type KondisiUnit,
  type MarkBarcodesShippedResult,
  type ShippedBarcodeCandidate,
} from "../../lib/unitBarcodes";

export type { KondisiUnit, MarkBarcodesShippedResult, ShippedBarcodeCandidate };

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
  if ((result.registerConflict ?? []).length > 0) {
    parts.push(
      `sudah terdaftar untuk barang/kondisi lain, tidak didaftarkan ulang: ${(result.registerConflict ?? []).join(", ")}`
    );
  }
  if ((result.registerFailed ?? []).length > 0) {
    const err = result.registerError ? ` (${result.registerError})` : "";
    const izinHint =
      result.registerError && /row-level security|permission|policy/i.test(result.registerError)
        ? " — kemungkinan izin inventory.manage/inventory.adjust tidak ada"
        : "";
    parts.push(
      `gagal didaftarkan ke Daftar Barcode: ${(result.registerFailed ?? []).join(", ")}${err}${izinHint}`
    );
  }
  if (parts.length === 0) return null;
  return (
    `Barcode tidak tercatat terkirim di Daftar Barcode (${parts.join("; ")}). ` +
    "Periksa ejaan barcode / status unit di Lacak Barcode — pengiriman tetap tercatat."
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

/** Satu baris pengiriman untuk penandaan + pendaftaran barcode. */
export interface ShipmentBarcodeLine {
  barcode: string | null | undefined;
  qty: number;
  itemId: string;
  kondisi: KondisiUnit;
}

/**
 * Kumpulkan kandidat barcode per baris pengiriman, dibatasi qty kirim
 * baris itu (jumlah yang ditandai/didaftarkan tidak melebihi qty).
 * Token dihitung apa adanya terhadap cap qty — token bukan barcode
 * ("SUDAH", "TANPA BARCODE") menempati slot unitnya lalu dibuang,
 * supaya barcode unit berikutnya yang tidak ikut terkirim tidak
 * ikut tertandai. Duplikat dibuang per (barcode, barang, kondisi)
 * sehingga pasangan AC Indoor+Outdoor dengan barcode sama tetap
 * menghasilkan dua kandidat (satu per barang).
 *
 * mode "slice": tiap baris mengambil token pertamanya sebanyak qty
 * (perilaku collectBarcodesWithQty — Kirim / Kirim Cepat).
 * mode "sequential": baris berikutnya mengambil token berikutnya yang
 * belum diambil untuk barang+kondisi yang sama (perilaku
 * collectBarcodesWithQtySequential — pelunasan pending + excess upload).
 */
export function collectShipmentBarcodeCandidates(
  lines: ShipmentBarcodeLine[],
  mode: "slice" | "sequential" = "slice"
): ShippedBarcodeCandidate[] {
  const out: ShippedBarcodeCandidate[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line.qty || line.qty <= 0 || !line.itemId) continue;
    const tokens = (line.barcode ?? "")
      .split(/[\n,;]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    const cap = Math.floor(line.qty);
    let taken = 0;
    for (const token of tokens) {
      if (taken >= cap) break;
      const barcode = normalizeBarcode(token);
      const key = `${barcode}|${line.itemId}|${line.kondisi}`;
      if (mode === "sequential" && seen.has(key)) continue;
      taken++;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!isRealBarcodeToken(barcode)) continue;
      out.push({ barcode, itemId: line.itemId, kondisi: line.kondisi });
    }
  }
  return out;
}

/**
 * Tandai barcode terkirim DAN daftarkan barcode pengiriman yang belum
 * pernah terdaftar sebagai unit terkirim (gerai tujuan + transaksi
 * keluar + nomor tiket sebagai referensi), supaya Daftar Barcode
 * menunjukkan barang itu sudah keluar ke mana. Best-effort seperti
 * markShippedBarcodesBestEffort: tidak pernah melempar, kegagalan
 * penandaan/pendaftaran dilaporkan di hasil (termasuk kegagalan izin
 * INSERT RLS) dan pengiriman yang sudah tercatat tidak terpengaruh.
 * Null bila tidak ada barcode sungguhan pada baris-baris itu.
 */
export async function markAndRegisterShippedBarcodesBestEffort(
  db: SupabaseClient,
  lines: ShipmentBarcodeLine[],
  keluarTransactionId: string | null,
  gerai: string | null,
  opts?: {
    mode?: "slice" | "sequential";
    referensi?: string | null;
    scope?: { itemIds?: string[]; kondisi?: KondisiUnit[] };
  }
): Promise<MarkBarcodesShippedResult | null> {
  const candidates = collectShipmentBarcodeCandidates(lines, opts?.mode ?? "slice");
  if (candidates.length === 0) return null;
  const codes = [...new Set(candidates.map((c) => c.barcode))];
  let marking: MarkBarcodesShippedResult;
  try {
    marking = await markBarcodesShipped(db, codes, keluarTransactionId, gerai, opts?.scope);
  } catch (err) {
    console.warn("[penerimaan-barcode] gagal menandai barcode terkirim:", err);
    marking = { marked: [], unknown: [], alreadyShipped: [], failed: [...codes] };
  }
  let registered: string[] = [];
  let registerFailed: string[] = [];
  let registerConflict: string[] = [];
  let registerError: string | undefined;
  try {
    const reg = await registerShippedBarcodes(db, candidates, {
      keluar_transaction_id: keluarTransactionId,
      gerai,
      referensi: opts?.referensi ?? null,
    });
    registered = reg.registered;
    registerFailed = reg.failed;
    registerConflict = reg.skippedConflict;
    registerError = reg.error;
  } catch (err) {
    console.warn("[penerimaan-barcode] gagal mendaftarkan barcode terkirim:", err);
    registerFailed = [...codes];
    registerError = err instanceof Error ? err.message : String(err);
  }
  // Kode yang baru didaftarkan / dilewati karena konflik bukan lagi
  // "tidak dikenal" — jangan diperingatkan dua kali dengan label salah.
  const settled = new Set([...registered, ...registerConflict]);
  return {
    ...marking,
    unknown: marking.unknown.filter((c) => !settled.has(c)),
    registered,
    registerFailed,
    registerConflict,
    ...(registerError ? { registerError } : {}),
  };
}
