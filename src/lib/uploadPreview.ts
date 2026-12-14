// =============================================================================
// Helper tampilan pratinjau Upload Dokumen (murni, tanpa akses database).
//
// Masalah yang diperbaiki: bila semua baris file sudah ada di sistem
// (kept = 0, skipped = semua baris), pratinjau lama hanya menampilkan
// counter serba 0 dan tabel baris baru yang kosong — nama barang tidak
// muncul sama sekali, seolah file tidak terbaca. Padahal impornya benar:
// baris-baris itu memang sudah pernah masuk dan dilewati.
//
// Helper di sini hanya untuk TAMPILAN: ringkasan jumlah baris yang dibaca
// dan pengelompokan baris yang dilewati per nama barang + status asset.
// Logika impor / dedup / stok tidak disentuh.
// =============================================================================
import {
  aggregateAll,
  asetLabelOf,
  normalizeItemName,
  type KodeKondisi,
  type ParsedShippingRow,
} from "./shippingUpload";

/**
 * Ringkasan satu kalimat di atas tabel pratinjau, mis.:
 * "Sheet 30 NOV — 115 baris dibaca: 0 baris baru akan diimpor, 115 baris
 * sudah ada di sistem (dilewati)."
 *
 * Total baris yang dibaca = baris baru (kept) + baris dilewati (skipped).
 * Nama sheet kosong tidak ditampilkan (tidak ada "Sheet  —" yang menggantung).
 */
export function formatUploadPreviewSummary(
  sheetName: string | null | undefined,
  keptCount: number,
  skippedCount: number,
): string {
  const total = keptCount + skippedCount;
  const isi =
    `${total} baris dibaca: ${keptCount} baris baru akan diimpor, ` +
    `${skippedCount} baris sudah ada di sistem (dilewati).`;
  const sheet = (sheetName ?? "").trim();
  return sheet ? `Sheet ${sheet} — ${isi}` : isi;
}

/** Satu kelompok baris yang dilewati: nama barang + status asset yang sama. */
export interface SkippedRowGroup {
  /** Nama barang seperti tertulis di file (varian pertama yang ditemukan). */
  itemName: string;
  /** Kode kondisi stok: STOK-BARU / STOK-RETUR / STOK-UNREADY. */
  kodeKondisi: KodeKondisi;
  /** Label status asset untuk ditampilkan: ASSET BARU / ASSET RETUR / ASSET UNREADY. */
  statusLabel: string;
  /**
   * Total qty kelompok ini, dihitung dengan aturan blok yang sama seperti
   * impor (aggregateAll) — BUKAN jumlah qty mentah per baris. Blok merge
   * QTY 23 untuk 23 baris tetap 23, tidak membengkak jadi 45.
   */
  qty: number;
  /** Jumlah baris file dalam kelompok ini. */
  rowCount: number;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Kelompokkan baris yang dilewati (sudah ada di sistem) per nama barang +
 * status asset, urut nama barang. Nama yang hanya beda kapital / spasi /
 * underscore digabung jadi satu kelompok (normalizeItemName, aturan yang
 * sama dengan pencocokan master barang).
 *
 * Qty dihitung lewat aggregateAll dari shippingUpload — aturan blok merge
 * yang sama persis dengan yang dipakai impor — lalu digabung per
 * nama + kondisi (status TERKIRIM/PENDING tidak memisah kelompok).
 * Baris asli tidak diubah: agregasi jalan di atas salinan dangkal.
 */
export function groupSkippedRows(rows: ParsedShippingRow[]): SkippedRowGroup[] {
  if (rows.length === 0) return [];

  // Samakan penulisan nama per barang (varian pertama yang dipakai sebagai
  // nama tampil) supaya blok merge yang namanya beda kapital/underscore
  // tetap terbaca sebagai satu blok oleh agregasi, bukan blok terpisah
  // yang qty-nya membengkak.
  const displayNameByKey = new Map<string, string>();
  for (const r of rows) {
    const key = normalizeItemName(r.itemName);
    if (!displayNameByKey.has(key)) displayNameByKey.set(key, r.itemName.trim());
  }
  const copies = rows.map((r) => ({
    ...r,
    itemName: displayNameByKey.get(normalizeItemName(r.itemName)) ?? r.itemName,
  }));

  const lines = aggregateAll(copies, (r) => normalizeItemName(r.itemName));

  const byKey = new Map<string, SkippedRowGroup>();
  for (const line of lines) {
    const key = `${normalizeItemName(line.itemName)}|${line.kodeKondisi}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        itemName: line.itemName,
        kodeKondisi: line.kodeKondisi,
        statusLabel: asetLabelOf(line.kodeKondisi),
        qty: 0,
        rowCount: 0,
      };
      byKey.set(key, group);
    }
    group.qty = round3(group.qty + line.qty);
    group.rowCount += line.rowCount;
  }

  return [...byKey.values()].sort(
    (a, b) =>
      a.itemName.localeCompare(b.itemName, "id", { sensitivity: "base" }) ||
      a.kodeKondisi.localeCompare(b.kodeKondisi),
  );
}
