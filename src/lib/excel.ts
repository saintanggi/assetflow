import { loadXlsx } from "./xlsxLazy";

/**
 * Export object rows to a filterable, frozen-header Excel workbook.
 * Pustaka xlsx dimuat dinamis di sini — chunk Excel hanya diunduh saat
 * pertama kali export dipanggil, bukan saat aplikasi dibuka.
 */
export async function exportToExcel(
  filename: string,
  rows: Record<string, string | number | null | undefined>[],
  sheetName = "Data"
): Promise<void> {
  if (rows.length === 0) return;

  const XLSX = await loadXlsx();

  const headers = Object.keys(rows[0]);
  const worksheet = XLSX.utils.json_to_sheet(rows, { header: headers });
  const range = XLSX.utils.decode_range(worksheet["!ref"] ?? "A1");

  worksheet["!cols"] = headers.map((header) => {
    const maxCellWidth = rows.reduce((maxWidth, row) => {
      const value = row[header];
      return Math.max(maxWidth, String(value ?? "").length);
    }, header.length);
    // Keep wide text fields usable without letting one long note dominate the sheet.
    const maxWidth = ["Keterangan", "Bukti Surat Jalan", "Referensi", "Lokasi"].includes(header)
      ? 48
      : 32;
    return { wch: Math.min(Math.max(maxCellWidth + 2, 12), maxWidth) };
  });
  worksheet["!autofilter"] = { ref: XLSX.utils.encode_range(range) };
  worksheet["!freeze"] = {
    xSplit: 0,
    ySplit: 1,
    topLeftCell: "A2",
    activePane: "bottomLeft",
    state: "frozen",
  };

  const workbook = XLSX.utils.book_new();
  workbook.Props = {
    Title: filename,
    Subject: "Laporan pergerakan persediaan",
    Author: "AssetFlow",
    CreatedDate: new Date(),
  };
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName.slice(0, 31));
  XLSX.writeFile(workbook, filename.toLowerCase().endsWith(".xlsx") ? filename : `${filename}.xlsx`, {
    bookType: "xlsx",
    compression: true,
  });
}
