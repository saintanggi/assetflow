import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import {
  SHIPPING_HEADERS,
  aggregateGroup,
  splitText,
  planPreviewFulfillment,
  escapeIlikePattern,
  aggregateByGroup,
  appendAutoApproveNote,
  buildDupIndex,
  decideUploadRollback,
  filterDuplicateRows,
  findDuplicateRowsInFile,
  groupKeyOf,
  isPendingStatus,
  isPendingTerkirim,
  collectStatusWarnings,
  shouldCallShipRpc,
  summarizeImportGroups,
  joinResiText,
  kondisiOf,
  matchPendingForLine,
  parseDateText,
  parseQtyCell,
  parseSheetDate,
  parseSheetDateOrNull,
  parseShippingSheet,
  parseSheetLabel,
  parseWorkbook,
  pendingSisaOf,
  pickNewestSheet,
  normalizeItemName,
  pickMergeTarget,
  type AggLine,
  type ExistingRequestRef,
  type ParsedShippingRow,
  type PendingItem,
  applySheetDate,
} from "./shippingUpload";

/** Bangun sheet seperti file "Dokumen Pengiriman" lalu baca dengan parser produksi. */
function readSheet(rows: (string | number | Date | "")[][], merges?: XLSX.Range[]) {
  const aoa: (string | number | Date | "")[][] = [[...SHIPPING_HEADERS], ...rows];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  if (merges) ws["!merges"] = merges;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "PENGIRIMAN");
  const raw = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  const wb2 = XLSX.read(raw, { cellDates: true });
  const aoaBack = XLSX.utils.sheet_to_json<unknown[]>(wb2.Sheets["PENGIRIMAN"], { header: 1, defval: "" });
  return parseShippingSheet(aoaBack, XLSX);
}

const NAME_KEY = (r: ParsedShippingRow) => r.itemName.toUpperCase();

const kursiRow = (qty: number | "", resi: string): (string | number)[] => [
  "2026-10-14", "EMAIL", "Semarang Sortation (HLDP Batch 2)", "1401007", "KURSI TRAINING",
  qty, "SUDAH", resi, "", "", "PINJAM 1 MINGGU", "ASSET RETUR", "TERKIRIM",
];

describe("QTY baris lanjutan (bug 23 jadi 45)", () => {
  it("baris tanpa QTY tidak lagi dihitung 1, jadi total tetap 23", () => {
    const rows = [
      ["2026-10-14", "A2610140947", "Kalideres", "S1103001", "PRINTER TSC", 1, "", "999006740020", "A130026831", "", "PENAMBAHAN", "ASSET RETUR", "TERKIRIM"],
      // 1 baris membawa QTY 23, 22 baris berikutnya kosong (satu sel QTY di-merge).
      kursiRow(23, "RESI-KURSI-0"),
      ...Array.from({ length: 22 }, (_, i) => kursiRow("", `RESI-KURSI-${i + 1}`)),
    ];
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    const kursi = lines.find((l) => l.itemKey === "KURSI TRAINING");
    const printer = lines.find((l) => l.itemKey === "PRINTER TSC");
    expect(kursi?.qty).toBe(23); // sebelum diperbaiki: 23 + 22 = 45
    expect(kursi?.blankQtyRows).toBe(22);
    expect(kursi?.qtyFile).toBe(23);
    expect(kursi?.qtySource).toBe("qty-kolom");
    // 23 resi tetap tercatat (tidak ada data yang hilang).
    expect(kursi?.rows.map((r) => r.resi)).toHaveLength(23);
    expect(new Set(kursi?.rows.map((r) => r.resi)).size).toBe(23);
    expect(printer?.qty).toBe(1);
  });

  it("satu sel QTY yang di-merge untuk 23 baris tetap terbaca 23", () => {
    const rows: (string | number)[][] = [
      ["2026-10-14", "EMAIL", "Semarang Sortation (HLDP Batch 2)", "1401007", "KURSI TRAINING", 23, "SUDAH", "999006742866", "", "", "", "ASSET RETUR", "TERKIRIM"],
      ...Array.from({ length: 22 }, (_, i) => kursiRow("", `RESI-KURSI-${i + 1}`)),
    ];
    // Kolom QTY (index 5) di-merge dari baris pertama blok ke 22 baris berikutnya.
    const { rows: parsed } = readSheet(rows, [{ s: { r: 1, c: 5 }, e: { r: 23, c: 5 } }]);
    const line = aggregateGroup(parsed, NAME_KEY)[0];
    expect(parsed.every((r) => r.qtyExplicit || r.qty === 0)).toBe(true);
    expect(line.qty).toBe(23);
  });

  it("QTY kosong + BARCODE tetap dihitung 1 unit", () => {
    const rows = [
      ["2026-10-14", "T1", "Gerai", "1", "LAPTOP", "", "", "RESI-1", "BC-1", "", "", "ASSET BARU", "TERKIRIM"],
      ["2026-10-14", "T1", "Gerai", "1", "LAPTOP", "", "", "RESI-2", "BC-2", "", "", "ASSET BARU", "TERKIRIM"],
    ];
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    expect(lines).toHaveLength(1);
    expect(lines[0].qty).toBe(2);
    expect(lines[0].blankQtyRows).toBe(0);
  });

  it("bila kolom QTY kosong di semua baris, qty = jumlah baris (ditandai)", () => {
    const rows = Array.from({ length: 4 }, (_, i) => kursiRow("", `R-${i}`));
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    expect(lines[0].qty).toBe(4);
    expect(lines[0].qtyFile).toBe(0);
    expect(lines[0].qtySource).toBe("jumlah-baris");
  });

  it("baris ASSET BARU dan ASSET RETUR tidak digabung", () => {
    const rows = [
      kursiRow(2, "R-1"),
      ["2026-10-14", "EMAIL", "Semarang Sortation (HLDP Batch 2)", "1401007", "KURSI TRAINING", 3, "", "R-2", "", "", "", "ASSET BARU", "TERKIRIM"],
    ];
    const { rows: parsed } = readSheet(rows);
    const byKondisi = Object.fromEntries(aggregateGroup(parsed, NAME_KEY).map((l) => [l.kodeKondisi, l.qty]));
    expect(byKondisi).toEqual({ "STOK-RETUR": 2, "STOK-BARU": 3 });
  });
});

describe("simulasi file pengguna (screenshot 14-Okt-26)", () => {
  it("menghasilkan 2 permintaan dan qty KURSI TRAINING = 23 (bukan 45)", () => {
    const rows: (string | number)[][] = [
      ["14-Oct-26", "A2610140947", "SiCepat Ekspres Jakarta Kalideres Sortation", "S1103001", "PRINTER TSC", 1, "24P24350274", "999006740020", "A130026831", "", "PENAMBAHAN", "ASSET RETUR", "TERKIRIM"],
      ["14-Oct-26", "A2610140947", "SiCepat Ekspres Jakarta Kalideres Sortation", "S1103001", "TIMBANGAN TOLEDO + KABEL", 1, "B929986917", "999006740071", "A0700054332", "", "PENAMBAHAN", "ASSET RETUR", "TERKIRIM"],
      ["14-Oct-26", "A2610140947", "SiCepat Ekspres Jakarta Kalideres Sortation", "S1103001", "CAMERA IPEVO", 1, "332037VAF09195", "999006740005", "202610006552", "", "PENAMBAHAN", "ASSET RETUR", "TERKIRIM"],
      // 23 baris KURSI TRAINING, hanya baris pertama yang mengisi QTY (sel di-merge).
      ["14-Oct-26", "EMAIL", "Semarang Sortation (HLDP Batch 2)", "1401007", "KURSI TRAINING", 23, "SUDAH", "999006742866", "", "", "PINJAM 1 MINGGU", "ASSET RETUR", "TERKIRIM"],
      ...Array.from({ length: 22 }, (_, i) => [
        "14-Oct-26", "EMAIL", "Semarang Sortation (HLDP Batch 2)", "1401007", "KURSI TRAINING",
        "", "SUDAH", `99900674${2831 + i * 2}`, "", "", "PINJAM 1 MINGGU", "ASSET RETUR", "TERKIRIM",
      ] as (string | number)[]),
    ];
    const { rows: parsed } = readSheet(rows);

    // Semua tanggal teks "14-Oct-26" harus jadi 2026-10-14 (dulu jatuh ke tanggal hari ini).
    expect(new Set(parsed.map((r) => r.date))).toEqual(new Set(["2026-10-14"]));

    // Dikelompokkan per tanggal + gerai + tiket.
    const groups = new Map<string, ParsedShippingRow[]>();
    for (const r of parsed) {
      const key = groupKeyOf(r);
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    expect(groups.size).toBe(2);

    const kursiGroup = groups.get("2026-10-14|Semarang Sortation (HLDP Batch 2)|EMAIL") ?? [];
    const lines = aggregateGroup(kursiGroup, NAME_KEY);
    expect(lines).toHaveLength(1);
    expect(lines[0].itemName).toBe("KURSI TRAINING");
    expect(lines[0].kodeKondisi).toBe("STOK-RETUR");
    // Nilai yang masuk ke request_items.qty_requested/qty_approved:
    expect(lines[0].qty).toBe(23);
    // resi digabung (satu per baris) seperti payload upload:
    const resiGabung = [...new Set(lines[0].rows.map((x) => x.resi).filter(Boolean))];
    expect(resiGabung).toHaveLength(23);
  });
});

describe("pola file lapangan (screenshot 13/14-Okt-26)", () => {
  // Baris nyata dari file: satu blok barang bisa 1..25 baris dan kolom QTY
  // di-merge di baris pertama blok.
  const row = (
    ticket: string, branch: string, item: string, qty: number | "", ket: string,
    resi: string, barcode: string, aset = "ASSET RETUR",
  ): (string | number)[] => [
    "13-Oct-26", ticket, branch, "1420006", item, qty, ket, resi, barcode, "", "PERGANTIAN", aset, "TERKIRIM",
  ];

  it("blok 4 baris dengan QTY 4 (SCANNER WIRELESS) tetap 4 unit", () => {
    const rows = [
      row("A2610130880", "Klaten Utara", "SCANNER WIRELESS", 4, "CS22036219819", "999006738631", "40259"),
      row("A2610130880", "Klaten Utara", "SCANNER WIRELESS", "", "CS22036219816", "999006738631", "39959"),
      row("A2610130880", "Klaten Utara", "SCANNER WIRELESS", "", "CS22036219824", "999006738631", "41659"),
      row("A2610130880", "Klaten Utara", "SCANNER WIRELESS", "", "CS22036219808", "999006738631", "40059"),
    ];
    const { rows: parsed } = readSheet(rows);
    const line = aggregateGroup(parsed, NAME_KEY)[0];
    expect(line.qty).toBe(4); // dulu 4 + 3 baris kosong = 7
    expect(line.qtySource).toBe("qty-kolom");
    expect(line.qtyFile).toBe(4);
    expect(line.qtyBarcode).toBe(4);
  });

  it("blok 25 baris (SCANNER KABEL 2D) dengan QTY 25 tetap 25", () => {
    const rows: (string | number)[][] = [
      row("A2610120822", "Bogor Sukaraja FM", "SCANNER KABEL 2D", 25, "21051817902", "999006738856", "A1100064419"),
      ...Array.from({ length: 20 }, (_, i) =>
        row("A2610120822", "Bogor Sukaraja FM", "SCANNER KABEL 2D", "", "tanpa sn", "999006738856", `A1100033${820 + i}`)),
      // 4 baris tanpa barcode sama sekali (tanpa sn).
      ...Array.from({ length: 4 }, () =>
        row("A2610120822", "Bogor Sukaraja FM", "SCANNER KABEL 2D", "", "TANPA SN", "999006738856", "")),
    ];
    const { rows: parsed } = readSheet(rows);
    const line = aggregateGroup(parsed, NAME_KEY)[0];
    expect(line.qty).toBe(25); // dulu 25 + 24 = 49
    expect(line.rowCount).toBe(25);
    expect(line.qtyBarcode).toBe(21);
  });

  it("QTY 15 dengan 13 barcode (ada baris tanpa SN) tetap 15", () => {
    const rows = [
      row("A2610120823", "Cibitung Eureup FM", "SCANNER KABEL 2D", 15, "CS21060913342", "999006738877", "A0800094454"),
      ...Array.from({ length: 12 }, (_, i) =>
        row("A2610120823", "Cibitung Eureup FM", "SCANNER KABEL 2D", "", "sn", "999006738877", `A070008${170 + i}`)),
      row("A2610120823", "Cibitung Eureup FM", "SCANNER KABEL 2D", "", "TANPA SN", "999006738877", ""),
    ];
    const { rows: parsed } = readSheet(rows);
    const line = aggregateGroup(parsed, NAME_KEY)[0];
    expect(line.qty).toBe(15);
    expect(line.qtySource).toBe("qty-kolom");
  });

  it("QTY lebih kecil dari jumlah barcode -> dipakai jumlah barcode + ditandai", () => {
    // Di file nyata: SCANNER WIRELESS Demak LM tertulis QTY 1 tetapi ada 2 baris
    // dengan 2 barcode berbeda (2 unit fisik) — jangan sampai tercatat 1.
    const rows = [
      row("A2610080540", "SiCepat Ekspres Demak LM", "PRINTER CANON LASERJET", 1, "NQSA111830", "999006738290", "A1300027867", "ASSET RETUR"),
      row("A2610080540", "SiCepat Ekspres Demak LM", "SCANNER WIRELESS", 1, "CS22036219812", "999006738290", "39559", "ASSET BARU"),
      row("A2610080540", "SiCepat Ekspres Demak LM", "SCANNER WIRELESS", "", "CS22036219827", "999006738290", "41559", "ASSET BARU"),
    ];
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    const scanner = lines.find((l) => l.itemName === "SCANNER WIRELESS")!;
    expect(scanner.qty).toBe(2);
    expect(scanner.qtySource).toBe("barcode");
    expect(scanner.qtyFile).toBe(1);
    const printer = lines.find((l) => l.itemName === "PRINTER CANON LASERJET")!;
    expect(printer.qty).toBe(1);
  });

  it("blok 15 baris dengan 1 baris ASSET BARU di dalamnya: QTY file 15 dibagi 14 + 1", () => {
    // Kasus nyata A2610120823 (Bogor Citeureup): QTY 15 di-merge, 14 baris
    // ASSET RETUR + 1 baris ASSET BARU, jadi tidak boleh 15 + 1.
    const rows: (string | number)[][] = [
      ["13-Oct-26", "A2610120823", "SiCepat Ekspres Bogor Citeureup FM", "1223009", "SCANNER KABEL 2D", 15, "CS21060913342", "", "", "", "PERGANTIAN", "ASSET RETUR", "TERKIRIM"],
      ...Array.from({ length: 13 }, (_, i) => [
        "13-Oct-26", "A2610120823", "SiCepat Ekspres Bogor Citeureup FM", "1223009", "SCANNER KABEL 2D",
        "", i === 7 || i === 9 ? "TANPA SN" : `CS21040${905970 + i}`, "", "", "", "PERGANTIAN", "ASSET RETUR", "TERKIRIM",
      ] as (string | number)[]),
      ["13-Oct-26", "A2610120823", "SiCepat Ekspres Bogor Citeureup FM", "1223009", "SCANNER KABEL 2D", "", "5J202009104", "", "", "", "PERGANTIAN", "ASSET BARU", "TERKIRIM"],
    ];
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    const byKondisi = Object.fromEntries(lines.map((l) => [l.kodeKondisi, l.qty]));
    expect(byKondisi).toEqual({ "STOK-RETUR": 14, "STOK-BARU": 1 });
    expect(lines.reduce((s, l) => s + l.qty, 0)).toBe(15);
  });

  it("QTY 3 yang hanya ditulis 1 baris tetap 3 unit (kasus oSD Ezviz)", () => {
    const rows = [
      ["13-Oct-26", "A2610130910", "SiCepat Ekspres Deli Serdang Tanjung Morawa", "T0216002", "oSD Ezviz Smart Micro SD Card 64 Gb", 3, "SUDAH", "", "", "", "PENAMBAHAN", "ASSET BARU", "TERKIRIM"],
    ];
    const { rows: parsed } = readSheet(rows);
    const line = aggregateGroup(parsed, NAME_KEY)[0];
    expect(line.qty).toBe(3);
    expect(line.qtyFile).toBe(3);
    expect(line.rowCount).toBe(1);
  });

  it("satu tiket berisi banyak barang: qty tiap barang dihitung terpisah", () => {
    const rows = [
      row("A2610130921", "Depok Margonda", "MOUSE", 2, "2A113479", "999006739585", ""),
      row("A2610130921", "Depok Margonda", "MOUSE", "", "2A1134795", "999006739585", ""),
      row("A2610130921", "Depok Margonda", "TROLLY BARANG", 6, "SUDAH", "999006739585", ""),
      ...Array.from({ length: 5 }, () => row("A2610130921", "Depok Margonda", "TROLLY BARANG", "", "SUDAH", "999006739585", "")),
      row("A2610130921", "Depok Margonda", "KEYBOARD", 3, "2145SC32", "999006739596", ""),
      row("A2610130921", "Depok Margonda", "KEYBOARD", "", "TL74PSS", "999006739596", ""),
      row("A2610130921", "Depok Margonda", "KEYBOARD", "", "TL75Q2YH", "999006739596", ""),
    ];
    const { rows: parsed } = readSheet(rows);
    const got = Object.fromEntries(aggregateGroup(parsed, NAME_KEY).map((l) => [l.itemName, l.qty]));
    expect(got).toEqual({ MOUSE: 2, "TROLLY BARANG": 6, KEYBOARD: 3 });
  });
});

describe("parseQtyCell", () => {
  it("menerima angka, teks, dan pemisah ribuan Indonesia", () => {
    expect(parseQtyCell(23, false)).toEqual({ qty: 23, explicit: true, unreadable: false });
    expect(parseQtyCell("23 unit", false).qty).toBe(23);
    expect(parseQtyCell("1.234", false).qty).toBe(1234);
    expect(parseQtyCell("23,5", false).qty).toBe(23.5);
  });
  it("angka 0 / sel kosong = baris lanjutan (0), kecuali ada barcode", () => {
    expect(parseQtyCell(0, false).qty).toBe(0);
    expect(parseQtyCell(0, true).qty).toBe(1);
    expect(parseQtyCell("", false)).toEqual({ qty: 0, explicit: false, unreadable: false });
    expect(parseQtyCell("", true).qty).toBe(1);
  });
  it("menandai QTY yang tidak terbaca", () => {
    const p = parseQtyCell("dua puluh", false);
    expect(p.unreadable).toBe(true);
    expect(p.qty).toBe(0);
    expect(parseQtyCell("dua puluh", true).qty).toBe(1);
  });
});

describe("tanggal", () => {
  it("Date tengah malam lokal tidak bergeser satu hari (WIB/UTC+7)", () => {
    // Sebelum diperbaiki: toISOString() -> "2026-10-13" untuk pengguna WIB.
    expect(parseSheetDate(new Date(2026, 9, 14), undefined, XLSX)).toBe("2026-10-14");
  });
  it("Date hasil SheetJS (23:59:56 hari sebelumnya) tidak mundur 1 hari", () => {
    // SheetJS 0.18.5 cellDates: serial tanggal tengah malam (mis. 6 Nov 2026)
    // dibaca sebagai 23:59:56 WIB 5 Nov karena offset historis 1899 (+06:42:04).
    // Tanpa koreksi, request_date tercatat 2026-11-05 padahal file 2026-11-06.
    expect(parseSheetDateOrNull(new Date(2026, 10, 5, 23, 59, 56), XLSX)).toBe("2026-11-06");
    expect(parseSheetDateOrNull(new Date(2026, 10, 6, 0, 0, 4), XLSX)).toBe("2026-11-06");
    expect(parseSheetDateOrNull(new Date(2026, 10, 6, 0, 0, 0), XLSX)).toBe("2026-11-06");
    expect(parseSheetDateOrNull(new Date(2026, 10, 6, 12, 0, 0), XLSX)).toBe("2026-11-06");
  });
  it("serial tanggal Excel tengah malam terbaca tanggal yang benar (end-to-end)", () => {
    // Jalur produksi penuh: tulis serial 46332 (= 6 Nov 2026) ke xlsx,
    // baca lagi dengan cellDates:true seperti halaman upload.
    const ws = XLSX.utils.aoa_to_sheet([
      [...SHIPPING_HEADERS],
      [46332, "T1", "Gerai A", "1", "MEJA", 1, "", "R-1", "B-1", "", "", "ASSET BARU", "TERKIRIM"],
    ]);
    ws["A2"].z = "mm-dd-yy"; // sel tanggal berformat tanggal seperti file lapangan
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "PENGIRIMAN");
    const raw = XLSX.write(wb, { type: "array", bookType: "xlsx" });
    const wb2 = XLSX.read(raw, { cellDates: true });
    const aoaBack = XLSX.utils.sheet_to_json<unknown[]>(wb2.Sheets["PENGIRIMAN"], { header: 1, defval: "" });
    const { rows: parsed } = parseShippingSheet(aoaBack, XLSX);
    expect(parsed[0].date).toBe("2026-11-06");
    expect(parsed[0].dateExplicit).toBe(true);
  });
  it("menerima tanggal teks format Excel Indonesia", () => {
    expect(parseDateText("14-Oct-26")).toBe("2026-10-14");
    expect(parseDateText("14/10/2026")).toBe("2026-10-14");
    expect(parseDateText("2026-10-14")).toBe("2026-10-14");
    expect(parseDateText("14 Oktober 2026")).toBe("2026-10-14");
    expect(parseDateText("bukan tanggal")).toBeNull();
    expect(parseDateText("45/13/2026")).toBeNull();
  });
});

describe("tanggal kosong di file", () => {
  it("menandai baris tanpa tanggal (dipakai tanggal hari ini)", () => {
    const rows = [
      ["", "", "Semarang Sortation (HLDP Batch 2)", "1401007", "KURSI TRAINING", 23, "SUDAH", "R-1", "", "", "PINJAM 1 MINGGU", "ASSET RETUR", "TERKIRIM"],
      ["2026-10-14", "T1", "Gerai A", "1", "MEJA", 6, "", "R-2", "", "", "", "ASSET BARU", "TERKIRIM"],
    ].map((r) => r.map((c) => (c === null ? "" : c))) as (string | number)[][];
    const { rows: parsed } = readSheet(rows as (string | number)[][]);
    expect(parsed[0].dateExplicit).toBe(false);
    expect(parsed[0].ticket).toBe("");
    expect(parsed[1].dateExplicit).toBe(true);
    expect(parsed[1].date).toBe("2026-10-14");
  });
});

describe("deteksi duplikat", () => {
  const storedFromAggregated = [
    {
      ticket_no: "EMAIL",
      request_date: "2026-10-14",
      item_id: "item-kursi",
      // hasil upload sebelumnya: 1 baris item dengan 23 resi digabung
      barcode: null,
      resi: Array.from({ length: 23 }, (_, i) => `R-${i}`).join("\n"),
      qty_requested: 23,
    },
  ];

  it("upload ulang file yang sama tidak menggandakan qty", () => {
    const rows = [
      { ...({} as ParsedShippingRow), rowNo: 1, ticket: "EMAIL", date: "2026-10-14", itemName: "KURSI TRAINING", qty: 0, qtyExplicit: false, qtyUnreadable: false, hasBarcode: false, barcode: "", resi: "R-0", branch: "G", branchCode: "", ket: "", typeBarang: "", statusRequest: "", statusAset: "", terkirim: "TERKIRIM" },
      { ...({} as ParsedShippingRow), rowNo: 2, ticket: "EMAIL", date: "2026-10-14", itemName: "KURSI TRAINING", qty: 0, qtyExplicit: false, qtyUnreadable: false, hasBarcode: false, barcode: "", resi: "NEW-1", branch: "G", branchCode: "", ket: "", typeBarang: "", statusRequest: "", statusAset: "", terkirim: "TERKIRIM" },
    ];
    const index = buildDupIndex(storedFromAggregated);
    // itemKey harus sama dengan yang dipakai buildDupIndex (id barang), bukan nama.
    const { kept, skipped } = filterDuplicateRows(rows, () => "item-kursi", index);
    expect(skipped.map((r) => r.resi)).toEqual(["R-0"]);
    expect(kept.map((r) => r.resi)).toEqual(["NEW-1"]);
  });

  it("baris anonim dibandingkan berdasarkan total qty yang sudah tersimpan", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-10-14", item_id: "I1", barcode: null, resi: null, qty_requested: 5 },
    ]);
    const rows = Array.from({ length: 7 }, (_, i) => ({
      ...({} as ParsedShippingRow), rowNo: i + 1, ticket: "T1", date: "2026-10-14", itemName: "ITEM", qty: 1,
      qtyExplicit: true, qtyUnreadable: false, hasBarcode: false, barcode: "", resi: "", branch: "G",
      branchCode: "", ket: "", typeBarang: "", statusRequest: "", statusAset: "", terkirim: "TERKIRIM",
    }));
    const { kept, skipped } = filterDuplicateRows(rows, () => "I1", index);
    expect(skipped).toHaveLength(5);
    expect(kept).toHaveLength(2);
  });

  it("baris dengan barcode sudah ada di sistem ikut dilewati", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-10-14", item_id: "I1", barcode: "BC-9", resi: null, qty_requested: 1 },
    ]);
    const rows = [
      { ...({} as ParsedShippingRow), rowNo: 1, ticket: "T1", date: "2026-10-14", itemName: "ITEM", qty: 1, qtyExplicit: true, qtyUnreadable: false, hasBarcode: true, barcode: "BC-9", resi: "", branch: "G", branchCode: "", ket: "", typeBarang: "", statusRequest: "", statusAset: "", terkirim: "TERKIRIM" },
    ];
    expect(filterDuplicateRows(rows, () => "I1", index).skipped).toHaveLength(1);
  });
});

describe("util lain", () => {
  it("memetakan STATUS ASSET ke lokasi stok", () => {
    expect(kondisiOf("ASSET RETUR")).toBe("STOK-RETUR");
    expect(kondisiOf("ASSET RETURN")).toBe("STOK-RETUR");
    expect(kondisiOf("ASSET UNREADY")).toBe("STOK-UNREADY");
    expect(kondisiOf("ASSET BARU")).toBe("STOK-BARU");
    expect(kondisiOf("")).toBe("STOK-BARU");
  });

  it("mengelompokkan per tanggal + gerai + tiket", () => {
    const row = { date: "2026-10-14", branch: "Gerai A", ticket: "T1", itemName: "X" } as ParsedShippingRow;
    expect(groupKeyOf(row)).toBe("2026-10-14|Gerai A|T1");
    expect(groupKeyOf({ ...row, ticket: "" })).toBe("2026-10-14|Gerai A|ITEM:X");
  });

  it("menemukan baris dobel di dalam satu file", () => {
    const base = {
      date: "2026-10-14", branch: "G", branchCode: "", itemName: "ITEM", qty: 1, qtyExplicit: true,
      qtyUnreadable: false, hasBarcode: true, ket: "", typeBarang: "", statusRequest: "", statusAset: "",
      terkirim: "TERKIRIM",
    } as const;
    const rows = [
      { ...base, rowNo: 2, ticket: "T1", barcode: "BC-1", resi: "R1" },
      { ...base, rowNo: 3, ticket: "T1", barcode: "BC-1", resi: "R1" },
      { ...base, rowNo: 4, ticket: "T1", barcode: "BC-2", resi: "R2" },
    ] as ParsedShippingRow[];
    expect(findDuplicateRowsInFile(rows, NAME_KEY).map((r) => r.rowNo)).toEqual([3]);
  });

  it("melewati baris tanpa NAMA BARANG dan mencari baris header", () => {
    const { rows } = parseShippingSheet([
      ["LAPORAN PENGIRIMAN"],
      [...SHIPPING_HEADERS],
      ["2026-10-14", "T1", "G", "", "", "", "", "", "", "", "", "", ""],
      ["2026-10-14", "T1", "G", "", "KURSI", 23, "", "R1", "", "", "", "", ""],
    ], XLSX);
    expect(rows).toHaveLength(1);
    expect(rows[0].rowNo).toBe(4);
    expect(rows[0].qty).toBe(23);
  });

  it("menolak file tanpa kolom NAMA BARANG", () => {
    expect(() => parseShippingSheet([["A", "B"], ["1", "2"]], XLSX)).toThrow(/NAMA BARANG/);
  });

  it("menggabungkan SEMUA resi blok, bukan hanya yang pertama (tiket A2612020162)", () => {
    // Dua unit timbangan, dua resi berbeda dalam satu blok.
    expect(joinResiText(["999007512905", "999007512926"]))
      .toBe("999007512905\n999007512926");
    // Resi sama berulang + kosong/null tidak ikut.
    expect(joinResiText(["R1", "", null, undefined, "R1", "R2"])).toBe("R1\nR2");
    // Nilai tersimpan multi-baris (resi lama pending) digabung tanpa dobel.
    expect(joinResiText(["R1\nR2", "R2", "R3"])).toBe("R1\nR2\nR3");
    expect(joinResiText([])).toBe("");
    expect(joinResiText(["", null])).toBe("");
  });
});

describe("pilih sheet dari file dengan banyak sheet", () => {
  it("melewati sheet kosong / bukan tabel pengiriman dan menemukan sheet valid", async () => {
    const XLSX2 = await import("xlsx");
    const wb = XLSX2.utils.book_new();
    XLSX2.utils.book_append_sheet(wb, XLSX2.utils.aoa_to_sheet([["LAPORAN"]]), "02 JUN");
    XLSX2.utils.book_append_sheet(wb, XLSX2.utils.aoa_to_sheet([[...SHIPPING_HEADERS], ["2026-10-13", "T1", "G", "", "KURSI", 23, "", "R1", "", "", "", "ASSET RETUR", "TERKIRIM"]]), "13 OKT");
    XLSX2.utils.book_append_sheet(wb, XLSX2.utils.aoa_to_sheet([[...SHIPPING_HEADERS], ["2026-10-14", "T2", "G", "", "MEJA", 6, "", "R2", "", "", "", "ASSET BARU", "TERKIRIM"], ["2026-10-14", "T2", "G", "", "MEJA", "", "", "R3", "", "", "", "ASSET BARU", "TERKIRIM"]]), "14 OKT");
    const raw = XLSX2.write(wb, { type: "array", bookType: "xlsx" });
    const parsed = parseWorkbook(XLSX2.read(raw, { cellDates: true }), XLSX2);
    expect(parsed.sheets.map((s) => s.name)).toEqual(["13 OKT", "14 OKT"]);
    expect(parsed.sheets.map((s) => s.rows.length)).toEqual([1, 2]);
    expect(parsed.skipped).toEqual([{ name: "02 JUN", reason: "bukan tabel pengiriman" }]);
    // qty tetap benar per sheet
    expect(aggregateGroup(parsed.sheets[1].rows, (r) => r.itemName)[0].qty).toBe(6);
  });
});

describe("pilih sheet terbaru", () => {
  const mk = (n: number) => [...Array(n)].map(() => ({}));
  const sheets = [
    { name: "13 OKT", rows: mk(120) },
    { name: "14 OKT", rows: mk(150) },
    { name: "Copy of 14 OKT", rows: mk(9) },
    { name: "01 SEP", rows: mk(80) },
    { name: "ASSET BESI 2026", rows: mk(500) },
    { name: "SCANER", rows: mk(50) },
  ];
  const ref = new Date(2026, 9, 15); // 15 Okt 2026

  it("memilih sheet dengan tanggal terbaru, bukan sheet pertama/paling besar", () => {
    expect(pickNewestSheet(sheets, ref)?.name).toBe("14 OKT");
  });

  it("mengabaikan 'Copy of' selama ada sheet asli lain", () => {
    const tanpaAsli = sheets.map((s) => (s.name === "14 OKT" ? { ...s, name: "00 XYZ" } : s));
    // "Copy of 14 OKT" tidak dipakai walau tanggalnya paling baru, karena ada sheet asli.
    expect(pickNewestSheet(tanpaAsli, ref)?.name).toBe("13 OKT");
    // kalau semua sheet adalah copy, baru copy dipakai
    const semuaCopy = sheets.map((s) => ({ ...s, name: `Copy of ${s.name}` }));
    expect(pickNewestSheet(semuaCopy, ref)?.name).toBe("Copy of 14 OKT");
  });

  it("membaca nama sheet berbagai format", () => {
    expect(parseSheetLabel("13 OKT", ref).date).toBe("2026-10-13");
    expect(parseSheetLabel("04 JULI", ref).date).toBe("2026-07-04");
    expect(parseSheetLabel("Copy of 14 OKT", ref)).toEqual({ date: "2026-10-14", isCopy: true });
    // Desember belum lewat? dianggap tab sisa tahun lalu, bukan sheet terbaru
    expect(parseSheetLabel("31 DES", ref).date).toBe("2025-12-31");
    expect(parseSheetLabel("02 JAN", ref).date).toBe("2026-01-02");
    expect(parseSheetLabel("ASSET BESI 2026", ref).date).toBeNull();
  });

  it("fallback ke sheet terbesar bila tidak ada nama bertanggal", () => {
    expect(pickNewestSheet([{ name: "DATA", rows: [1, 2] }, { name: "TERBARU", rows: [1, 2, 3] }], ref)?.name).toBe("TERBARU");
  });

  it("bulan yang belum lewat dianggap tahun sebelumnya", () => {
    expect(parseSheetLabel("31 DES", new Date(2026, 0, 5)).date).toBe("2025-12-31");
  });
});

describe("tanggal baris tanpa tanggal memakai tanggal sheet", () => {
  const row = (over: Partial<ParsedShippingRow>) =>
    ({
      rowNo: 3,
      date: "1999-01-01",
      dateExplicit: false,
      ticket: "T1",
      branch: "G",
      branchCode: "",
      itemName: "KURSI TRAINING",
      qty: 2,
      ...over,
    }) as ParsedShippingRow;

  it("baris tanpa tanggal dapat tanggal dari nama sheet", () => {
    const out = applySheetDate([row({})], "15 OKT", "2026-10-20");
    expect(out[0].date).toBe(parseSheetLabel("15 OKT").date);
    expect(out[0].dateExplicit).toBe(false);
  });

  it("baris yang tanggalnya sudah ada di file tidak diubah", () => {
    const out = applySheetDate([row({ date: "2026-09-30", dateExplicit: true })], "15 OKT", "2026-10-20");
    expect(out[0].date).toBe("2026-09-30");
  });

  it("nama sheet tanpa tanggal memakai fallback", () => {
    const out = applySheetDate([row({})], "TERBARU", "2026-10-20");
    expect(out[0].date).toBe("2026-10-20");
  });
});

describe("propagasi STATUS ASSET yang di-merge per blok", () => {
  // Kolom: date, ticket, branch, branchCode, item, qty, ket, resi, barcode,
  //         typeBarang, statusRequest, statusAset, terkirim
  const mk = (item: string, qty: number | "", resi: string, aset: string): (string | number)[] => [
    "2026-10-15", "T-RETUR-1", "Gerai A", "", item,
    qty, "", resi, "", "", "", aset, "TERKIRIM",
  ];

  it("baris lanjutan tanpa STATUS ASSET mewarisi bloknya (tidak jadi STOK-BARU)", () => {
    const rows = [
      mk("KOMPUTER RAKITAN", 3, "RESI-1", "ASSET RETUR"),
      mk("KOMPUTER RAKITAN", "", "RESI-2", ""),
      mk("KOMPUTER RAKITAN", "", "RESI-3", ""),
    ];
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    // Sebelum diperbaiki: terbelah jadi 2 baris (RETUR + BARU).
    expect(lines).toHaveLength(1);
    expect(lines[0].kodeKondisi).toBe("STOK-RETUR");
    expect(lines[0].qty).toBe(3);
  });

  it("blok dengan status eksplisit berbeda tetap terpisah", () => {
    const rows = [
      mk("KOMPUTER RAKITAN", 1, "RESI-1", "ASSET RETUR"),
      mk("KOMPUTER RAKITAN", "", "RESI-2", ""),
      mk("KOMPUTER RAKITAN", 2, "RESI-3", "ASSET BARU"),
      mk("KOMPUTER RAKITAN", "", "RESI-4", ""),
    ];
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    expect(lines).toHaveLength(2);
    const retur = lines.find((l) => l.kodeKondisi === "STOK-RETUR");
    const baru = lines.find((l) => l.kodeKondisi === "STOK-BARU");
    expect(retur?.qty).toBe(2); // blok 1: 2 baris, QTY 1 -> total = max(1, 0, 2) = 2
    expect(baru?.qty).toBe(2);
  });

  it("status tidak bocor ke barang lain", () => {
    const rows = [
      mk("KOMPUTER RAKITAN", 2, "RESI-1", "ASSET RETUR"),
      mk("KOMPUTER RAKITAN", "", "RESI-2", ""),
      mk("KEYBOARD", 1, "RESI-3", ""),
    ];
    const { rows: parsed } = readSheet(rows);
    const lines = aggregateGroup(parsed, NAME_KEY);
    expect(lines.find((l) => l.itemKey === "KOMPUTER RAKITAN")?.kodeKondisi).toBe("STOK-RETUR");
    expect(lines.find((l) => l.itemKey === "KEYBOARD")?.kodeKondisi).toBe("STOK-BARU");
  });
});

describe("File lapangan: header 'In Progres' + nama ber-underscore", () => {
  const HEADER_LAPANGAN = [
    "In Progres", "NO TICKET", "CABANG/GERAI", "KODE GERAI", "NAMA BARANG", "QTY",
    "KETERANGAN", "RESI", "BARCODE", "TYPE BARANG", "STATUS REQUEST", "STATUS ASSET", "STATUS TERKIRIM",
  ];

  /** Baca sheet dengan header kustom (seperti file lapangan) lewat round-trip XLSX. */
  function readSheetCustom(header: string[], rows: (string | number | Date | "")[][]) {
    const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "PENGIRIMAN");
    const raw = XLSX.write(wb, { type: "array", bookType: "xlsx" });
    const wb2 = XLSX.read(raw, { cellDates: true });
    const aoaBack = XLSX.utils.sheet_to_json<unknown[]>(wb2.Sheets["PENGIRIMAN"], { header: 1, defval: "" });
    return parseShippingSheet(aoaBack, XLSX);
  }

  const barisLapangan: (string | number)[][] = [
    ["04-Nov-26", "A2611040365", "SiCepat Ekspres Lampung Kedaton", "T1001051", "IP CAMERA_OUTDOOR_EZVIZ", "", "BK8601152", "", "124379", "( TANPA SD CARD)", "", "ASSET BARU", ""],
    ["04-Nov-26", "A2611040365", "SiCepat Ekspres Lampung Kedaton", "T1001051", "MONITOR_PC_LG 19M38A", 2, "102INWA49737", "999007078343", "A1100027165", "LG", "PENAMBAHAN", "ASSET RETUR", ""],
  ];

  it("header 'In Progres' dikenali sebagai kolom tanggal (bukan tanggal hari ini)", () => {
    const { rows } = readSheetCustom(HEADER_LAPANGAN, barisLapangan);
    expect(rows).toHaveLength(2);
    expect(rows[0].date).toBe("2026-11-04");
    expect(rows[0].dateExplicit).toBe(true);
    expect(rows[1].date).toBe("2026-11-04");
  });

  it("header 'In Progress' (tanpa 'Date') juga dikenali", () => {
    const header = HEADER_LAPANGAN.map((h) => (h === "In Progres" ? "In Progress" : h));
    const { rows } = readSheetCustom(header, barisLapangan);
    expect(rows[0].date).toBe("2026-11-04");
  });

  it("nama ber-underscore cocok dengan nama master ber-spasi", () => {
    expect(normalizeItemName("IP CAMERA_OUTDOOR_EZVIZ")).toBe("IP CAMERA OUTDOOR EZVIZ");
    expect(normalizeItemName("Monitor_PC_LG 19M38A")).toBe("MONITOR PC LG 19M38A");
    expect(normalizeItemName("MODEM_WIFI_TP-LINK")).toBe("MODEM WIFI TP LINK");
    expect(normalizeItemName("DISPENSER_KECIL")).toBe("DISPENSER KECIL");
    expect(normalizeItemName("  Scanner   Wireless_WC220SWG ")).toBe("SCANNER WIRELESS WC220SWG");
  });

  it("baris lapangan teragregasi dengan kunci nama ternormalisasi", () => {
    const { rows } = readSheetCustom(HEADER_LAPANGAN, barisLapangan);
    const keyOf = (r: ParsedShippingRow) => normalizeItemName(r.itemName);
    const lines = aggregateGroup(rows, keyOf);
    const kamera = lines.find((l) => l.itemKey === "IP CAMERA OUTDOOR EZVIZ")!;
    const monitor = lines.find((l) => l.itemKey === "MONITOR PC LG 19M38A")!;
    expect(kamera.qty).toBe(1); // QTY kosong + barcode = 1 unit
    expect(kamera.kodeKondisi).toBe("STOK-BARU");
    expect(monitor.qty).toBe(2);
    expect(monitor.kodeKondisi).toBe("STOK-RETUR");
  });
});

describe("Gabung tiket yang sama (pickMergeTarget)", () => {
  const req = (id: string, ticket: string, branch: string, created_at: string): ExistingRequestRef => ({
    id, ticket_no: ticket, branch_name: branch, request_date: "2026-10-26", created_at,
  });

  it("memilih salinan terbaru dari tiket + gerai yang sama", () => {
    const list = [
      req("lama", "A2610261707", "SiCepat Ekspres Makassar Tamalate LM", "2026-11-03T07:51:04Z"),
      req("baru", "A2610261707", "SiCepat Ekspres Makassar Tamalate LM", "2026-11-05T07:58:19Z"),
    ];
    expect(pickMergeTarget(list, "A2610261707", "SiCepat Ekspres Makassar Tamalate LM")?.id).toBe("baru");
  });

  it("gerai beda tidak digabung, pencocokan tidak peduli kapital", () => {
    const list = [req("a", "A2610261707", "SiCepat Ekspres Makassar Tamalate LM", "2026-11-05T07:58:19Z")];
    expect(pickMergeTarget(list, "A2610261707", "SiCepat Ekspres Gowa Pallangga LM")).toBeNull();
    expect(pickMergeTarget(list, "a2610261707", "sicepat ekspres makassar tamalate lm")?.id).toBe("a");
  });

  it("tanpa tiket atau tanpa calon -> null", () => {
    expect(pickMergeTarget([], "A2610261707", "X")).toBeNull();
    expect(pickMergeTarget([req("a", "A2610261707", "X", "2026-11-05T07:58:19Z")], "", "X")).toBeNull();
  });
});

describe("filter duplikat sadar status pending (pelunasan otomatis)", () => {
  const shipRow = (resiOrBarcode: string, terkirim = "TERKIRIM", barcode = ""): ParsedShippingRow => ({
    ...({} as ParsedShippingRow), rowNo: 1, ticket: "T1", date: "2026-11-20", itemName: "ITEM",
    qty: 1, qtyExplicit: true, qtyUnreadable: false, hasBarcode: Boolean(barcode),
    barcode, resi: barcode ? "" : resiOrBarcode, branch: "G", branchCode: "", ket: "",
    typeBarang: "", statusRequest: "", statusAset: "", terkirim,
  });

  it("baris TERKIRIM yang cocok dengan pending dipertahankan (bukan duplikat)", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-11-20", item_id: "I1", barcode: "BC-9", resi: null, qty_requested: 1, item_status: "pending_sebagian" },
    ]);
    const { kept, skipped } = filterDuplicateRows([shipRow("", "TERKIRIM", "BC-9")], () => "I1", index);
    expect(kept).toHaveLength(1);
    expect(skipped).toHaveLength(0);
  });

  it("baris PENDING yang cocok dengan pending tetap terbuang (upload ulang)", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-11-20", item_id: "I1", barcode: "BC-9", resi: null, qty_requested: 1, item_status: "pending_sebagian" },
    ]);
    const { kept, skipped } = filterDuplicateRows([shipRow("", "PENDING", "BC-9")], () => "I1", index);
    expect(kept).toHaveLength(0);
    expect(skipped).toHaveLength(1);
  });

  it("baris PENDING yang cocok dengan yang sudah terkirim tetap terbuang", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-11-20", item_id: "I1", barcode: null, resi: "R-1", qty_requested: 1, item_status: "terkirim" },
    ]);
    const { kept, skipped } = filterDuplicateRows([shipRow("R-1", "PENDING")], () => "I1", index);
    expect(kept).toHaveLength(0);
    expect(skipped).toHaveLength(1);
  });

  it("baris TERKIRIM anonim tidak tertelan slot pending (kelebihan tetap masuk)", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-11-20", item_id: "I1", barcode: null, resi: null, qty_requested: 5, item_status: "pending_sebagian" },
    ]);
    const rows = Array.from({ length: 7 }, (_, i) => ({ ...shipRow("", "TERKIRIM"), rowNo: i + 1 }));
    const { kept, skipped } = filterDuplicateRows(rows, () => "I1", index);
    expect(kept).toHaveLength(7);
    expect(skipped).toHaveLength(0);
  });

  it("baris tanpa status dianggap sudah terkirim (perilaku lama, aman untuk sync)", () => {
    expect(isPendingStatus(undefined)).toBe(false);
    expect(isPendingStatus("terkirim")).toBe(false);
    expect(isPendingStatus("pending_sebagian")).toBe(true);
    expect(isPendingStatus("menunggu_stok")).toBe(true);
  });
});

describe("pelunasan pending (matchPendingForLine)", () => {
  const pending = (over: Partial<PendingItem> = {}): PendingItem => ({
    id: "P1", request_id: "R1", request_date: "2026-11-18", ticket_no: "T1", branch_name: "G", item_id: "I1",
    status_aset: "ASSET RETUR", qty_requested: 6, qty_approved: 6, qty_shipped: 0,
    item_status: "pending_sebagian", barcode: null, resi: null, created_at: "2026-11-18T00:00:00Z",
    ...over,
    // Spread Partial<> bisa membawa notes: undefined — normalisasi ke null.
    notes: over.notes ?? null,
  });
  const line = (qty: number, kodeKondisi: AggLine["kodeKondisi"] = "STOK-RETUR", isPending = false): AggLine => ({
    itemKey: "I1", itemName: "ITEM", kodeKondisi, isPending, qty, qtySource: "qty-kolom",
    qtyFile: qty, qtyBarcode: 0, rowCount: 1, blankQtyRows: 0, rows: [],
  });

  it("melunasi penuh bila qty sama dengan sisa pending", () => {
    const plan = matchPendingForLine(line(6), [pending()]);
    expect(plan.used).toHaveLength(1);
    expect(plan.used[0]).toMatchObject({ pendingId: "P1", fulfillQty: 6, pendingSisaAfter: 0 });
    expect(plan.excessQty).toBe(0);
    expect(plan.pendingRemainingAfter).toBe(0);
  });

  it("melunasi sebagian dan menyisakan pending", () => {
    const plan = matchPendingForLine(line(4), [pending()]);
    expect(plan.used[0]).toMatchObject({ fulfillQty: 4, pendingSisaAfter: 2 });
    expect(plan.excessQty).toBe(0);
    expect(plan.pendingRemainingAfter).toBe(2);
  });

  it("kelebihan dari sisa pending jadi baris baru", () => {
    const plan = matchPendingForLine(line(10), [pending()]);
    expect(plan.used[0]).toMatchObject({ fulfillQty: 6, pendingSisaAfter: 0 });
    expect(plan.excessQty).toBe(4);
    expect(plan.pendingRemainingAfter).toBe(0);
  });

  it("kondisi aset beda tidak dilunasi", () => {
    const plan = matchPendingForLine(line(6, "STOK-BARU"), [pending()]);
    expect(plan.used).toHaveLength(0);
    expect(plan.excessQty).toBe(6);
  });

  it("baris PENDING di file tidak pernah melunasi", () => {
    const plan = matchPendingForLine(line(6, "STOK-RETUR", true), [pending()]);
    expect(plan.used).toHaveLength(0);
    expect(plan.excessQty).toBe(6);
  });

  it("FIFO: pending tertua dilunasi dulu", () => {
    const plan = matchPendingForLine(line(5), [
      pending({ id: "P1", created_at: "2026-11-18T00:00:00Z", qty_approved: 3, qty_requested: 3 }),
      pending({ id: "P2", created_at: "2026-11-19T00:00:00Z", qty_approved: 4, qty_requested: 4 }),
    ]);
    expect(plan.used.map((u) => [u.pendingId, u.fulfillQty, u.pendingSisaAfter])).toEqual([
      ["P1", 3, 0],
      ["P2", 2, 2],
    ]);
    expect(plan.pendingRemainingAfter).toBe(2);
  });

  it("menunggu_stok dan approved NULL butuh disetujui dulu", () => {
    expect(matchPendingForLine(line(2), [pending({ item_status: "menunggu_stok" })]).used[0].needsApprove).toBe(true);
    expect(matchPendingForLine(line(2), [pending({ qty_approved: null })]).used[0].needsApprove).toBe(true);
    expect(matchPendingForLine(line(2), [pending()]).used[0].needsApprove).toBe(false);
  });

  it("pendingSisaOf memakai qty_requested untuk menunggu_stok / approved NULL", () => {
    expect(pendingSisaOf(pending({ item_status: "menunggu_stok", qty_requested: 5, qty_approved: null, qty_shipped: 2 }))).toBe(3);
    expect(pendingSisaOf(pending({ qty_approved: null, qty_requested: 5, qty_shipped: 1 }))).toBe(4);
    expect(pendingSisaOf(pending({ qty_approved: 6, qty_shipped: 6 }))).toBe(0);
  });
});

describe("deteksi duplikat tanpa tanggal (T-2)", () => {
  const fileRow = (over: Partial<ParsedShippingRow>): ParsedShippingRow => ({
    ...({} as ParsedShippingRow), rowNo: 1, ticket: "A2612050001", date: "2026-12-05",
    itemName: "ITEM", qty: 1, qtyExplicit: true, qtyUnreadable: false, hasBarcode: false,
    barcode: "", resi: "", branch: "G", branchCode: "", ket: "", typeBarang: "",
    statusRequest: "", statusAset: "", terkirim: "TERKIRIM", ...over,
  });

  it("upload ulang file 5 Des setelah merge 7 Des tetap terdeteksi duplikat", () => {
    // Urutan pemicu T-2: upload file 5 Des → upload file 7 Des tiket sama
    // (merge mengubah request_date baris lama jadi 7 Des) → upload ulang
    // file 5 Des. Baris tersimpan bertanggal 7 Des, baris file bertanggal
    // 5 Des — dengan kunci lama (pakai tanggal) ketiganya lolos sebagai
    // baris baru dan stok terpotong 2x.
    const index = buildDupIndex([
      { ticket_no: "A2612050001", request_date: "2026-12-07", item_id: "I1", barcode: "BC-1", resi: null, qty_requested: 1 },
      { ticket_no: "A2612050001", request_date: "2026-12-07", item_id: "I1", barcode: null, resi: "RS-1", qty_requested: 1 },
      { ticket_no: "A2612050001", request_date: "2026-12-07", item_id: "I2", barcode: null, resi: null, qty_requested: 3 },
    ]);
    const rows = [
      fileRow({ rowNo: 1, itemName: "ITEM", barcode: "BC-1", hasBarcode: true }),
      fileRow({ rowNo: 2, itemName: "ITEM", resi: "RS-1" }),
      fileRow({ rowNo: 3, itemName: "ITEM-2", qty: 3 }),
    ];
    const keyOf = (r: ParsedShippingRow) => (r.itemName === "ITEM-2" ? "I2" : "I1");
    const { kept, skipped } = filterDuplicateRows(rows, keyOf, index);
    expect(skipped).toHaveLength(3);
    expect(kept).toHaveLength(0);
  });

  it("tiket berbeda tetap bukan duplikat walau barang + tanggal sama", () => {
    const index = buildDupIndex([
      { ticket_no: "A2612050001", request_date: "2026-12-07", item_id: "I1", barcode: "BC-1", resi: null, qty_requested: 1 },
    ]);
    const { kept, skipped } = filterDuplicateRows(
      [fileRow({ ticket: "A2612050002", barcode: "BC-1", hasBarcode: true })],
      () => "I1",
      index,
    );
    expect(kept).toHaveLength(1);
    expect(skipped).toHaveLength(0);
  });

  it("barcode yang sama dua kali dalam satu file tetap terdeteksi dobel tanpa peduli tanggal", () => {
    const dups = findDuplicateRowsInFile(
      [
        fileRow({ rowNo: 1, date: "2026-12-05", barcode: "BC-1", hasBarcode: true }),
        fileRow({ rowNo: 2, date: "2026-12-07", barcode: "BC-1", hasBarcode: true }),
      ],
      () => "I1",
    );
    expect(dups).toHaveLength(1);
    expect(dups[0].rowNo).toBe(2);
  });
});

describe("keputusan rollback impor (T-1, decideUploadRollback)", () => {
  it("permintaan baru yang belum terkirim: header boleh dihapus", () => {
    expect(decideUploadRollback({
      merged: false, requestId: "R1", insertedItemIds: ["A", "B"],
      shippedItemIds: [], shippedGroups: 0,
    })).toEqual({ deleteRequest: true, deleteItemIds: [], shippedNote: null });
  });

  it("gabung tiket lama yang belum terkirim: hanya baris baru yang dihapus", () => {
    expect(decideUploadRollback({
      merged: true, requestId: "R1", insertedItemIds: ["A", "B"],
      shippedItemIds: [], shippedGroups: 0,
    })).toEqual({ deleteRequest: false, deleteItemIds: ["A", "B"], shippedNote: null });
  });

  it("ada grup yang sudah terkirim: TIDAK ADA yang dihapus, ada catatan", () => {
    const d = decideUploadRollback({
      merged: false, requestId: "R1", insertedItemIds: ["A", "B"],
      shippedItemIds: ["A"], shippedGroups: 1,
    });
    expect(d.deleteRequest).toBe(false);
    expect(d.deleteItemIds).toEqual([]);
    expect(d.shippedNote).toContain("1 grup sudah terkirim");
    expect(d.shippedNote).toContain("dipertahankan");
  });

  it("baris sudah terkirim tanpa info grup tetap tidak dihapus", () => {
    const d = decideUploadRollback({
      merged: true, requestId: "R1", insertedItemIds: ["A", "B"],
      shippedItemIds: ["B"], shippedGroups: 0,
    });
    expect(d.deleteRequest).toBe(false);
    expect(d.deleteItemIds).toEqual([]);
    expect(d.shippedNote).toContain("sudah terkirim");
  });

  it("tidak ada request / tidak ada baris: tidak menghapus apa pun", () => {
    expect(decideUploadRollback({
      merged: false, requestId: null, insertedItemIds: [],
      shippedItemIds: [], shippedGroups: 0,
    })).toEqual({ deleteRequest: false, deleteItemIds: [], shippedNote: null });
  });
});

describe("catatan persetujuan otomatis menunggu_stok (S-8)", () => {
  it("menulis alasan ke catatan kosong", () => {
    expect(appendAutoApproveNote(null)).toBe(
      "Disetujui otomatis oleh upload dokumen — barang sudah terkirim."
    );
    expect(appendAutoApproveNote("")).toBe(
      "Disetujui otomatis oleh upload dokumen — barang sudah terkirim."
    );
  });

  it("menambahkan ke catatan yang sudah ada tanpa menimpa", () => {
    expect(appendAutoApproveNote("Ket: kirim susulan")).toBe(
      "Ket: kirim susulan\nDisetujui otomatis oleh upload dokumen — barang sudah terkirim."
    );
  });

  it("tidak mendobel bila alasan sudah ada", () => {
    const once = appendAutoApproveNote("Disetujui otomatis oleh upload dokumen — barang sudah terkirim.");
    expect(appendAutoApproveNote(once)).toBe(once);
  });
});

describe("audit upload 15 Des 2026 — Batch 1", () => {
  const row = (over: Partial<ParsedShippingRow> = {}): ParsedShippingRow => ({
    ...({} as ParsedShippingRow), rowNo: 1, ticket: "T1", date: "2026-12-15",
    itemName: "KURSI TRAINING", qty: 0, qtyExplicit: false, qtyUnreadable: false,
    hasBarcode: false, barcode: "", resi: "", branch: "G", branchCode: "", ket: "",
    typeBarang: "", statusRequest: "", statusAset: "ASSET RETUR", terkirim: "TERKIRIM",
    ...over,
  });

  it("upload ulang blok QTY-merge anonim 23 tidak menggandakan qty", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-12-15", item_id: "I1", barcode: null, resi: null, qty_requested: 23 },
    ]);
    const rows = [
      row({ rowNo: 1, qty: 23, qtyExplicit: true }),
      ...Array.from({ length: 22 }, (_, i) => row({ rowNo: i + 2 })),
    ];
    const { kept, skipped } = filterDuplicateRows(rows, () => "I1", index);
    expect(kept).toHaveLength(0);
    expect(skipped).toHaveLength(23);
  });

  it("tumpang tindih sebagian anonim dipangkas: tersimpan 5, file 23 → masuk 18", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-12-15", item_id: "I1", barcode: null, resi: null, qty_requested: 5 },
    ]);
    const rows = [row({ rowNo: 1, qty: 23, qtyExplicit: true })];
    const { kept, skipped } = filterDuplicateRows(rows, () => "I1", index);
    expect(skipped).toHaveLength(0);
    expect(kept).toHaveLength(1);
    const lines = aggregateGroup(kept, () => "I1");
    expect(lines.reduce((s, l) => s + l.qty, 0)).toBe(18);
  });

  it("tumpang tindih sebagian blok merge: tersimpan 5 dari blok 23 → sisa 18", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-12-15", item_id: "I1", barcode: null, resi: null, qty_requested: 5 },
    ]);
    const rows = [
      row({ rowNo: 1, qty: 23, qtyExplicit: true }),
      ...Array.from({ length: 22 }, (_, i) => row({ rowNo: i + 2 })),
    ];
    const { kept } = filterDuplicateRows(rows, () => "I1", index);
    const lines = aggregateGroup(kept, () => "I1");
    expect(lines.reduce((s, l) => s + l.qty, 0)).toBe(18);
  });

  it("satu resi untuk 2 unit: upload ulang tidak lolos sebagian", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-12-15", item_id: "I1", barcode: null, resi: "R-SAMA", qty_requested: 2 },
    ]);
    const rows = [
      row({ rowNo: 1, qty: 2, qtyExplicit: true, resi: "R-SAMA" }),
      row({ rowNo: 2, resi: "R-SAMA" }),
    ];
    const { kept, skipped } = filterDuplicateRows(rows, () => "I1", index);
    expect(kept).toHaveLength(0);
    expect(skipped).toHaveLength(2);
  });

  it("status terkirim varian pending dikenali, bukan dianggap terkirim", () => {
    for (const v of ["PENDING", "PENDING SEBAGIAN", "BELUM TERKIRIM", "BELUM KIRIM", "MENUNGGU", "MENUNGGU STOK", "PROSES", "DALAM PROSES", "TERTUNDA"]) {
      expect(isPendingTerkirim(v), v).toBe(true);
    }
    for (const v of ["TERKIRIM", "SUDAH TERKIRIM", "DIKIRIM", "DONE", "SELESAI", ""]) {
      expect(isPendingTerkirim(v), v).toBe(false);
    }
    // Nilai tak dikenal: aman = pending (stok tidak terpotong), diperingatkan terpisah.
    expect(isPendingTerkirim("ENTAH APA")).toBe(true);
  });

  it("agregasi memakai status pending varian", () => {
    const lines = aggregateGroup(
      [row({ qty: 2, qtyExplicit: true, terkirim: "BELUM TERKIRIM" })],
      () => "I1",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0].isPending).toBe(true);
    expect(lines[0].qty).toBe(2);
  });

  it("status aset RUSAK/REPAIR dipetakan UNREADY, bukan BARU", () => {
    expect(kondisiOf("ASSET RUSAK")).toBe("STOK-UNREADY");
    expect(kondisiOf("REPAIR")).toBe("STOK-UNREADY");
    expect(kondisiOf("ASSET BARU")).toBe("STOK-BARU");
  });

  it("peringatan status menyebut nilai tak dikenal + barisnya", () => {
    const w = collectStatusWarnings([
      row({ rowNo: 3, terkirim: "ENTAH APA", statusAset: "ASSET ANEH" }),
      row({ rowNo: 4, terkirim: "", statusAset: "" }),
      row({ rowNo: 5, terkirim: "TERKIRIM", statusAset: "ASSET RETUR" }),
    ]);
    expect(w.unknownTerkirim).toEqual([{ value: "ENTAH APA", rowNos: [3] }]);
    expect(w.unknownStatusAset).toEqual([{ value: "ASSET ANEH", rowNos: [3] }]);
    expect(w.emptyTerkirimRowNos).toEqual([4]);
  });

  it("grup semua pending tidak memanggil RPC kirim", () => {
    expect(shouldCallShipRpc(true, 0)).toBe(false);
    expect(shouldCallShipRpc(true, 2)).toBe(true);
    expect(shouldCallShipRpc(false, 2)).toBe(false);
  });

  it("angka hasil impor tidak menghitung grup gagal", () => {
    const totals = summarizeImportGroups([
      { success: true, shippedBeforeFail: false, merged: false, itemCount: 2, totalQty: 10, fulfilledRows: 0, fulfilledQty: 0, autoApprovedRows: 0 },
      { success: false, shippedBeforeFail: false, merged: true, itemCount: 3, totalQty: 7, fulfilledRows: 1, fulfilledQty: 2, autoApprovedRows: 1 },
      { success: false, shippedBeforeFail: true, merged: true, itemCount: 1, totalQty: 4, fulfilledRows: 1, fulfilledQty: 4, autoApprovedRows: 0 },
    ]);
    expect(totals.reqCount).toBe(1);
    expect(totals.mergedCount).toBe(0);
    expect(totals.itemCount).toBe(2);
    expect(totals.totalQty).toBe(10);
    // Pelunasan yang benar-benar terkirim sebelum gagal tetap dihitung jujur.
    expect(totals.fulfilledRows).toBe(1);
    expect(totals.fulfilledQty).toBe(4);
    expect(totals.autoApprovedRows).toBe(0);
  });
});

describe("audit upload 15 Des 2026 — Batch 2", () => {
  const row = (over: Partial<ParsedShippingRow> = {}): ParsedShippingRow => ({
    ...({} as ParsedShippingRow), rowNo: 1, ticket: "T1", date: "2026-12-15",
    itemName: "TIMBANGAN", qty: 1, qtyExplicit: true, qtyUnreadable: false,
    hasBarcode: false, barcode: "", resi: "", branch: "Gerai A", branchCode: "", ket: "",
    typeBarang: "", statusRequest: "", statusAset: "ASSET RETUR", terkirim: "TERKIRIM",
    ...over,
  });

  it("nama barang merge vertikal: baris lanjutan beresi mewarisi nama + tiket + gerai", () => {
    const { rows, droppedRows } = readSheet([
      ["2026-12-15", "T1", "Gerai A", "", "TIMBANGAN", 2, "", "R-1", "", "", "", "ASSET RETUR", "TERKIRIM"],
      ["", "", "", "", "", "", "", "R-2", "", "", "", "", ""],
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[1].itemName).toBe("TIMBANGAN");
    expect(rows[1].ticket).toBe("T1");
    expect(rows[1].branch).toBe("Gerai A");
    expect(rows[1].resi).toBe("R-2");
    expect(rows[1].inheritedItemName).toBe(true);
    expect(droppedRows).toHaveLength(0);
    const lines = aggregateGroup(rows, NAME_KEY);
    expect(lines[0].qty).toBe(2);
  });

  it("baris nama kosong tanpa identitas dihitung terbuang beserta alasannya", () => {
    const { rows, droppedRows } = readSheet([
      ["2026-12-15", "T1", "Gerai A", "", "", 5, "catatan", "", "", "", "", "", ""],
      ["2026-12-15", "T1", "Gerai A", "", "TIMBANGAN", 1, "", "R-1", "", "", "", "ASSET RETUR", "TERKIRIM"],
    ]);
    expect(rows).toHaveLength(1);
    expect(droppedRows).toHaveLength(1);
    expect(droppedRows[0].rowNo).toBe(2);
    expect(droppedRows[0].reason).toContain("NAMA BARANG kosong");
  });

  it("dedup sadar gerai: tiket+barang+resi sama beda gerai bukan duplikat", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-12-15", item_id: "I1", barcode: null, resi: "R-1", qty_requested: 1, branch_name: "Gerai A", status_aset: "ASSET RETUR" },
    ]);
    const bedaGerai = filterDuplicateRows([row({ branch: "Gerai B", resi: "R-1" })], () => "I1", index);
    expect(bedaGerai.kept).toHaveLength(1);
    const samaGerai = filterDuplicateRows([row({ branch: " gerai  a ", resi: "R-1" })], () => "I1", index);
    expect(samaGerai.skipped).toHaveLength(1);
  });

  it("dedup sadar kondisi: BARU vs RETUR bukan duplikat", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-12-15", item_id: "I1", barcode: null, resi: "R-1", qty_requested: 1, branch_name: "Gerai A", status_aset: "ASSET RETUR" },
    ]);
    const baru = filterDuplicateRows([row({ statusAset: "ASSET BARU", resi: "R-1" })], () => "I1", index);
    expect(baru.kept).toHaveLength(1);
    const retur = filterDuplicateRows([row({ statusAset: "ASSET RETUR", resi: "R-1" })], () => "I1", index);
    expect(retur.skipped).toHaveLength(1);
  });

  it("data lama tanpa gerai/kondisi tetap terdeteksi duplikat (wildcard)", () => {
    const index = buildDupIndex([
      { ticket_no: "T1", request_date: "2026-12-15", item_id: "I1", barcode: null, resi: "R-1", qty_requested: 1 },
    ]);
    const { skipped } = filterDuplicateRows(
      [row({ branch: "Gerai Mana Pun", statusAset: "ASSET BARU", resi: "R-1" })],
      () => "I1",
      index,
    );
    expect(skipped).toHaveLength(1);
  });

  it("baris tanpa tiket: barcode yang sudah terkirim terdeteksi duplikat", () => {
    const index = buildDupIndex([
      { ticket_no: "T-LAMA", request_date: "2026-12-15", item_id: "I1", barcode: "BC-1", resi: null, qty_requested: 1, branch_name: "Gerai A", status_aset: "ASSET RETUR" },
    ]);
    const dup = filterDuplicateRows(
      [row({ ticket: "", barcode: "BC-1", hasBarcode: true })],
      () => "I1",
      index,
    );
    expect(dup.skipped).toHaveLength(1);
    const baru = filterDuplicateRows(
      [row({ ticket: "", barcode: "BC-2", hasBarcode: true })],
      () => "I1",
      index,
    );
    expect(baru.kept).toHaveLength(1);
  });

  it("blok campuran TERKIRIM + PENDING: qty terkirim tidak menyusut, pending tidak dikarang", () => {
    const lines = aggregateGroup(
      [
        row({ rowNo: 1, qty: 2, qtyExplicit: true, terkirim: "TERKIRIM" }),
        row({ rowNo: 2, qty: 0, qtyExplicit: false, terkirim: "PENDING" }),
      ],
      () => "I1",
    );
    const terkirim = lines.find((l) => !l.isPending);
    const pending = lines.find((l) => l.isPending);
    expect(terkirim?.qty).toBe(2);
    expect(pending?.qty ?? 0).toBe(0);
  });
});

describe("audit upload 15 Des 2026 — Batch 3", () => {
  const row = (over: Partial<ParsedShippingRow> = {}): ParsedShippingRow => ({
    ...({} as ParsedShippingRow), rowNo: 1, ticket: "T1", date: "2026-12-15",
    itemName: "KABEL", qty: 1, qtyExplicit: true, qtyUnreadable: false,
    hasBarcode: false, barcode: "", resi: "", branch: "Gerai A", branchCode: "", ket: "",
    typeBarang: "", statusRequest: "", statusAset: "ASSET BARU", terkirim: "TERKIRIM",
    ...over,
  });

  it("header varian dikenali: STATUS ASET, NO. TIKET, STATUS KIRIM, JUMLAH, NO RESI", () => {
    const aoa = [
      ["TANGGAL", "NO. TIKET", "GERAI", "NAMA BARANG", "JUMLAH", "NO RESI", "STATUS ASET", "STATUS KIRIM"],
      ["2026-12-15", "T9", "Gerai B", "KABEL", 3, "R-9", "ASSET RETUR", "PENDING"],
    ];
    const { rows, missingColumns } = parseShippingSheet(aoa, XLSX);
    expect(rows).toHaveLength(1);
    expect(rows[0].ticket).toBe("T9");
    expect(rows[0].qty).toBe(3);
    expect(rows[0].resi).toBe("R-9");
    expect(rows[0].statusAset).toBe("ASSET RETUR");
    expect(rows[0].terkirim).toBe("PENDING");
    expect(missingColumns).toEqual([]);
  });

  it("kolom penting tidak ditemukan dilaporkan namanya", () => {
    const aoa = [
      ["NAMA BARANG", "QTY"],
      ["KABEL", 2],
    ];
    const { rows, missingColumns } = parseShippingSheet(aoa, XLSX);
    expect(rows).toHaveLength(1);
    expect(missingColumns).toContain("STATUS TERKIRIM");
    expect(missingColumns).toContain("STATUS ASSET");
    expect(missingColumns).toContain("NO TICKET");
  });

  it("qty desimal 0,5 dan 2,5 tidak membengkak", () => {
    const lines = aggregateGroup(
      [row({ rowNo: 1, qty: 0.5 }), row({ rowNo: 2, itemName: "PIPA", qty: 2.5 })],
      (r) => r.itemName,
    );
    expect(lines.find((l) => l.itemName === "KABEL")?.qty).toBe(0.5);
    expect(lines.find((l) => l.itemName === "PIPA")?.qty).toBe(2.5);
  });

  it("STATUS ASSET campuran dalam blok dibagi per kondisi", () => {
    const rows = [
      row({ rowNo: 1, qty: 3, statusAset: "ASSET BARU" }),
      row({ rowNo: 2, qty: 0, qtyExplicit: false, statusAset: "ASSET RETUR", resi: "R-2" }),
      row({ rowNo: 3, qty: 0, qtyExplicit: false, statusAset: "ASSET RETUR", resi: "R-3" }),
    ];
    const lines = aggregateGroup(rows, () => "I1");
    expect(lines.find((l) => l.kodeKondisi === "STOK-BARU")?.qty).toBe(1);
    expect(lines.find((l) => l.kodeKondisi === "STOK-RETUR")?.qty).toBe(2);
  });

  it("kontinuitas blok toleran underscore vs spasi", () => {
    const lines = aggregateGroup(
      [
        row({ rowNo: 1, itemName: "KABEL_OTG", qty: 2 }),
        row({ rowNo: 2, itemName: "KABEL OTG", qty: 0, qtyExplicit: false, resi: "R-2" }),
      ],
      () => "I1",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0].qty).toBe(2);
  });

  it("agregasi per grup: pratinjau sama dengan import untuk tiket terpisah gerai", () => {
    const rows = [
      row({ rowNo: 1, branch: "Gerai A", qty: 2 }),
      row({ rowNo: 2, branch: "Gerai B", qty: 3 }),
    ];
    const perGroup = aggregateByGroup(rows, () => "I1");
    expect(perGroup).toHaveLength(2);
    expect(perGroup.map((g) => g.lines[0].qty).sort()).toEqual([2, 3]);
  });

  it("rencana pelunasan pratinjau mengonsumsi pending antar-grup", () => {
    const line = (qty: number): AggLine => ({
      itemKey: "I1", itemName: "KABEL", kodeKondisi: "STOK-BARU", qty,
      isPending: false, qtySource: "qty-kolom", qtyFile: qty, qtyBarcode: 0,
      rowCount: 1, blankQtyRows: 0, rows: [],
    });
    const plan = planPreviewFulfillment(
      [
        { ticket: "T1", lines: [line(4)] },
        { ticket: "T1", lines: [line(4)] },
      ],
      [{ id: "P1", ticket: "T1", itemId: "I1", kodeKondisi: "STOK-BARU", sisa: 5 }],
    );
    // Pending sisa 5: grup pertama melunasi 4, grup kedua hanya 1.
    expect(plan.fulfilledQty).toBe(5);
    expect(plan.fulfilledRows).toBe(2);
  });

  it("tanggal mustahil 31/02 ditolak dan ditandai di baris", () => {
    expect(parseSheetDateOrNull("31/02/2026", XLSX)).toBeNull();
    expect(parseSheetDateOrNull("29/02/2028", XLSX)).toBe("2028-02-29");
    expect(parseSheetLabel("31 FEB", new Date(2026, 1, 1)).date).toBeNull();
    const { rows } = readSheet([
      ["31/02/2026", "T1", "Gerai A", "", "KABEL", 1, "", "R-1", "", "", "", "ASSET BARU", "TERKIRIM"],
    ]);
    expect(rows[0].dateInvalid).toBe("31/02/2026");
  });

  it("barcode/resi multi-nilai dipisah koma dan titik koma", () => {
    expect(splitText("BC-1, BC-2;BC-3\nBC-4")).toEqual(["BC-1", "BC-2", "BC-3", "BC-4"]);
    expect(joinResiText(["R-1, R-2", "R-3;R-1"])).toBe("R-1\nR-2\nR-3");
  });

  it("merge gerai toleran spasi ganda", () => {
    const target = pickMergeTarget(
      [{ id: "1", ticket_no: "T1", branch_name: "SiCepat  Ekspres  Bekasi", request_date: "2026-12-15", created_at: "2026-12-15" }],
      "T1",
      "SiCepat Ekspres Bekasi",
    );
    expect(target?.id).toBe("1");
  });

  it("pola ilike tiket di-escape", () => {
    expect(escapeIlikePattern("a2612_0162%")).toBe("a2612\\_0162\\%");
  });
});
