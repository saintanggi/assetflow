/**
 * Muat pustaka SheetJS (xlsx) secara dinamis — chunk hanya diunduh saat
 * pertama kali ada export/baca file Excel, bukan saat aplikasi dibuka.
 * Janji (promise) di-cache supaya import berikutnya langsung pakai modul
 * yang sama tanpa unduh ulang.
 */
let cached: Promise<typeof import("xlsx")> | null = null;

export function loadXlsx(): Promise<typeof import("xlsx")> {
  if (!cached) cached = import("xlsx");
  return cached;
}

/** Tipe modul SheetJS hasil loadXlsx() — dipakai sebagai tipe parameter. */
export type XlsxModule = Awaited<ReturnType<typeof loadXlsx>>;
