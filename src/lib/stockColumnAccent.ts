/**
 * Aksen warna kolom stok — satu bahasa warna di semua tabel stok:
 * STOK AWAL netral, IN hijau, OUT merah, STOK AKHIR biru paling menonjol,
 * STOK AMAN URGENT / ambang amber.
 *
 * Pasangan latar+teks memakai CSS variable --acc-* (src/index.css) yang
 * nilainya berganti mengikuti tema aplikasi: di mode gelap latar tua +
 * teks terang, di mode terang latar pastel + teks tua — dua-duanya
 * kontras tinggi, tulisan tidak tersamar warna. Sengaja mengikuti tema
 * aplikasi, bukan prop `dark` tabel: permukaan tabel (token ikut tema)
 * berubah bersama tema walau varian tabel dipin.
 *
 * Kepala STOK AKHIR biru penuh (info-600) + teks putih literal: paling
 * menonjol dan terbaca sama di kedua mode.
 *
 * String ditulis literal penuh supaya pemindai Tailwind menemukannya.
 */
export const stockHeadAccent = {
  awal: "",
  masuk: "bg-[rgb(var(--acc-in-bg))] text-[rgb(var(--acc-in-text))]",
  keluar: "bg-[rgb(var(--acc-out-bg))] text-[rgb(var(--acc-out-text))]",
  akhir: "bg-info-600 text-[#ffffff]",
  urgent: "bg-[rgb(var(--acc-urgent-bg))] text-[rgb(var(--acc-urgent-text))]",
} as const;

export const stockCellAccent = {
  masuk: "text-[rgb(var(--acc-in-text))]",
  keluar: "text-[rgb(var(--acc-out-text))]",
  akhir: "bg-[rgb(var(--acc-akhir-cell-bg))] text-[rgb(var(--acc-akhir-cell-text))]",
  urgent: "text-[rgb(var(--acc-urgent-text))]",
} as const;
