/**
 * Urutan baris untuk file Excel Log Transaksi: kronologis NAIK — tanggal
 * tertua di atas, tanggal terbaru di bawah (tampilan layar tetap terbaru
 * di atas). Diurutkan berdasarkan tanggal transaksi, lalu waktu pencatatan,
 * lalu id sebagai penyeimbang untuk baris yang tanggal dan waktunya sama.
 * Logika murni di sini (bukan di halaman) supaya bisa di-unit-test tanpa
 * mengimpor komponen halaman.
 */
export function sortLogRowsOldestFirst<T extends { txnDate: string; createdAt: string; id: string }>(
  rows: T[]
): T[] {
  return [...rows].sort(
    (a, b) =>
      a.txnDate.localeCompare(b.txnDate) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id)
  );
}
