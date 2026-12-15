// =============================================================================
// SALINAN OTOMATIS dari src/lib/shippingUpload.ts — JANGAN EDIT DI SINI.
// Ubah parser di src/lib/shippingUpload.ts lalu jalankan: npm run sync:parser
// (tes src/lib/__sheetSyncSame.test.ts akan gagal bila kedua file berbeda).
// =============================================================================
// =============================================================================
// Logika baca & agregasi file "Dokumen Pengiriman" (menu Upload Dokumen).
//
// Dipisah dari komponen halaman supaya bisa diuji (src/lib/shippingUpload.test.ts).
//
// Perbaikan bug penting yang ditangani di sini:
// 1. QTY membengkak (contoh nyata: 23 jadi 45).
//    File pengiriman sering hanya mengisi kolom QTY pada baris pertama sebuah
//    blok (satu sel QTY di-merge untuk beberapa baris / beberapa resi), baris
//    lanjutannya kosong. Kode lama mengubah setiap baris tanpa QTY menjadi 1
//    sehingga total = QTY eksplisit + jumlah baris kosong (23 + 22 = 45).
//    Aturan baru:
//      - QTY berisi angka > 0            -> dipakai apa adanya (otoritatif),
//      - QTY kosong + ada BARCODE        -> 1 unit (satu fisik barang),
//      - QTY kosong + tanpa BARCODE      -> 0, baris hanya membawa RESI/KETERANGAN,
//      - satu grup tidak punya QTY sama sekali -> qty = jumlah baris (perilaku lama,
//        ditandai `qtyFromRowCount` supaya bisa diperingatkan ke pengguna).
// 2. Tanggal bergeser 1 hari di zona WIB/UTC+7 (Excel mengembalikan tengah malam
//    waktu lokal, kode lama memakai toISOString() yang mengonversi ke UTC).
// 3. Tanggal teks seperti "14-Oct-26" / "14/10/2026" dulu jatuh ke tanggal hari ini.
// 4. Deteksi duplikat: baris tanpa BARCODE (mis. baris resi) dulu tidak pernah
//    dianggap duplikat sehingga upload ulang file yang sama menggandakan qty.
// =============================================================================
/**
 * Potongan SheetJS yang dipakai parser ini. Modul xlsx dioper sebagai
 * parameter oleh pemanggil (web: dimuat dinamis via loadXlsx();
 * Edge Function Deno: ./xlsx.ts) supaya file ini tidak mengimpor xlsx
 * secara statis — dan salinan Edge Function-nya tetap jalan tanpa
 * dependensi baru.
 */
export interface XlsxLike {
  SSF: {
    parse_date_code(v: number): { y: number; m: number; d: number } | null;
  };
  utils: {
    sheet_to_json<T>(ws: unknown, opts: { header: 1; defval: string }): T[];
  };
}

export const SHIPPING_HEADERS = [
  "In Progress Date",
  "NO TICKET",
  "CABANG/GERAI",
  "KODE GERAI",
  "NAMA BARANG",
  "QTY",
  "KETERANGAN",
  "RESI",
  "BARCODE",
  "TYPE BARANG",
  "STATUS REQUEST",
  "STATUS ASSET",
  "STATUS TERKIRIM",
] as const;

/** Lokasi stok kanonis per kondisi aset. */
export type KodeKondisi = "STOK-BARU" | "STOK-RETUR" | "STOK-UNREADY";

export interface ParsedShippingRow {
  /** Nomor baris asli di Excel (1-based) — dipakai untuk pesan peringatan. */
  rowNo: number;
  date: string;
  /** false bila kolom In Progress Date kosong (dipakai tanggal hari ini). */
  dateExplicit: boolean;
  ticket: string;
  branch: string;
  branchCode: string;
  itemName: string;
  /** Qty efektif baris ini (0 = baris lanjutan yang hanya membawa resi/keterangan). */
  qty: number;
  /** true bila kolom QTY memang diisi angka > 0 di file. */
  qtyExplicit: boolean;
  /** true bila kolom QTY diisi tapi tidak terbaca sebagai angka. */
  qtyUnreadable: boolean;
  hasBarcode: boolean;
  ket: string;
  resi: string;
  barcode: string;
  typeBarang: string;
  statusRequest: string;
  statusAset: string;
  terkirim: string;
}

export interface AggLine {
  /** Kunci barang yang dipakai pengelompokan (nama barang atau id barang). */
  itemKey: string;
  itemName: string;
  kodeKondisi: KodeKondisi;
  isPending: boolean;
  /** Jumlah unit final yang dipakai sistem. */
  qty: number;
  /** Sumber angka qty — ditampilkan di pratinjau supaya bisa dicek. */
  qtySource: "qty-kolom" | "barcode" | "jumlah-baris" | "alokasi";
  /** Bagian angka QTY file yang jatuh ke baris-baris ini (0 bila kolom QTY kosong). */
  qtyFile: number;
  /** Jumlah barcode/unit unik pada baris-baris ini (tiap barcode = 1 unit). */
  qtyBarcode: number;
  /** Jumlah baris data pada blok ini. */
  rowCount: number;
  /** Jumlah baris tanpa QTY & tanpa BARCODE (baris lanjutan blok ber-QTY). */
  blankQtyRows: number;
  rows: ParsedShippingRow[];
}

export interface ParsedSheet {
  headerIndex: number;
  rows: ParsedShippingRow[];
}

// ---------------------------------------------------------------- util dasar

/** Pecah sel yang menyimpan beberapa nilai per baris (hasil agregasi upload). */
const splitText = (v: string | null | undefined): string[] =>
  (v ?? "").split("\n").map((s) => s.trim()).filter(Boolean);

/**
 * Gabungkan SEMUA resi unik dari beberapa baris file menjadi satu teks
 * multi-baris (format simpan yang sama seperti barcode). Satu blok barang
 * bisa punya banyak resi (tiap unit resi sendiri) — semuanya harus ikut
 * tersimpan, bukan hanya resi pertama (kasus tiket A2612020162, 15 Des 2026:
 * resi kedua hilang karena jalur kirim hanya mengambil resi pertama lalu
 * RPC menimpa kolom resi baris permintaan dengannya).
 */
export function joinResiText(values: (string | null | undefined)[]): string {
  const out: string[] = [];
  for (const v of values) {
    for (const r of splitText(v)) {
      if (!out.includes(r)) out.push(r);
    }
  }
  return out.join("\n");
}

export const toText = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  return String(v).trim();
};

/**
 * Normalisasi nama barang untuk pencocokan toleran — aturan yang sama dengan
 * pencarian di aplikasi: huruf besar/kecil, spasi, underscore, dan strip
 * dianggap sama. "MONITOR_PC_LG 19M38A" == "Monitor PC LG 19M38A".
 * Dipakai saat mencocokkan NAMA BARANG file upload dengan master barang.
 */
export function normalizeItemName(name: string): string {
  return name.toUpperCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Kode/nomor (resi, barcode, kode gerai) — angka besar tidak boleh jadi notasi ilmiah. */
export const toCode = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number") return Number.isInteger(v) ? v.toFixed(0) : String(v);
  return String(v).trim();
};

const pad2 = (n: number): string => String(n).padStart(2, "0");
const round3 = (n: number): number => Math.round(n * 1000) / 1000;
export const todayIso = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, mei: 5, jun: 6, jul: 7, agu: 8, aug: 8,
  sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, des: 12,
};

const isoOf = (y: number, m: number, d: number): string | null => {
  if (!(y > 1900 && y < 2200) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
};

const fullYear = (y: number): number => (y < 100 ? 2000 + y : y);

/** "14-Oct-26", "14/10/2026", "2026-10-14", "20261014" -> "YYYY-MM-DD". */
export function parseDateText(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return isoOf(Number(m[1]), Number(m[2]), Number(m[3]));
  m = t.match(/^(\d{8})$/);
  if (m) return isoOf(Number(t.slice(0, 4)), Number(t.slice(4, 6)), Number(t.slice(6, 8)));
  m = t.match(/^(\d{1,2})[-/.\s]+([A-Za-z]{3,})[-/.\s]+(\d{2,4})/);
  if (m) {
    const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mo) return isoOf(fullYear(Number(m[3])), mo, Number(m[1]));
  }
  m = t.match(/^([A-Za-z]{3,})\s+(\d{1,2}),?\s+(\d{4})/);
  if (m) {
    const mo = MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (mo) return isoOf(Number(m[3]), mo, Number(m[2]));
  }
  // Format Indonesia dd/mm/yyyy (hari dulu).
  m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (m) return isoOf(fullYear(Number(m[3])), Number(m[2]), Number(m[1]));
  return null;
}

/**
 * Tanggal dari sel Excel. PENTING: jangan pakai toISOString() — untuk pengguna
 * WIB (UTC+7) tanggal 14-10 lokal jadi 13-10 UTC sehingga request_date bergeser.
 */
/** Sama seperti parseSheetDate, tetapi null bila sel tanggalnya kosong/tidak valid. */
export function parseSheetDateOrNull(v: unknown, xlsx: XlsxLike): string | null {
  if (v instanceof Date && !isNaN(v.getTime())) {
    // BUG 6 Nov 2026: SheetJS (cellDates) mengubah serial tanggal tengah malam
    // menjadi Date beberapa detik SEBELUM tengah malam lokal — 23:59:56 hari
    // sebelumnya — karena acuan konversinya memakai offset zona waktu
    // historis 1899 (untuk WIB +06:42:04, bukan +07:00; selisih 4 detiknya
    // lolos karena getTimezoneOffset() dibulatkan ke menit). Tanpa koreksi,
    // tanggal pengiriman tercatat mundur 1 hari (file 6 Nov -> 5 Nov).
    // Sel tanggal pengiriman tidak punya jam, jadi geser +10 menit dulu:
    // 23:59:56 jadi 00:09:56 di hari yang benar, tanggal siang tidak berubah.
    const d = new Date(v.getTime() + 10 * 60 * 1000);
    return isoOf(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  if (typeof v === "number" && v > 20000 && v < 80000) {
    const d = xlsx.SSF.parse_date_code(v);
    if (d) return isoOf(d.y, d.m, d.d);
  }
  return parseDateText(toText(v));
}

export function parseSheetDate(v: unknown, fallback: string = todayIso(), xlsx: XlsxLike): string {
  return parseSheetDateOrNull(v, xlsx) ?? fallback;
}

/** Angka dari sel: 23 / "23" / "23 unit" / "1.234" (ribuan) / "23,5". */
export function parseNumberLike(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.replace(/[\s\u00a0]/g, "");
  if (!s) return null;
  // "1.234" (pemisah ribuan gaya Indonesia) harus dicek sebelum desimal.
  if (/^\d{1,3}(\.\d{3})+$/.test(s)) return Number(s.replace(/\./g, ""));
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (/^-?\d+(,\d+)?$/.test(s)) return Number(s.replace(",", "."));
  const m = s.match(/^-?\d+(?:[.,]\d+)?/);
  return m ? Number(m[0].replace(",", ".")) : null;
}

/**
 * Qty satu baris.
 * - angka > 0        -> dipakai (otoritatif)
 * - kosong + barcode -> 1
 * - kosong tanpa barcode -> 0 (baris lanjutan: hanya resi/keterangan)
 */
export function parseQtyCell(v: unknown, hasBarcode: boolean): { qty: number; explicit: boolean; unreadable: boolean } {
  const num = parseNumberLike(v);
  if (num !== null && num > 0) return { qty: round3(num), explicit: true, unreadable: false };
  // Angka 0 atau sel kosong diperlakukan sama: baris lanjutan (0) atau
  // 1 unit bila baris itu membawa BARCODE sendiri.
  if (num !== null) return { qty: hasBarcode ? 1 : 0, explicit: false, unreadable: false };
  const raw = toText(v);
  if (!raw) return { qty: hasBarcode ? 1 : 0, explicit: false, unreadable: false };
  return { qty: hasBarcode ? 1 : 0, explicit: false, unreadable: true };
}

// ---------------------------------------------------------------- baca sheet

export function findHeaderRow(aoa: unknown[][]): number {
  const idx = aoa.findIndex((r) => Array.isArray(r) && r.some((c) => toText(c).toUpperCase() === "NAMA BARANG"));
  return idx >= 0 ? idx : 0;
}

/** Apakah sheet ini berisi tabel dokumen pengiriman (punya kolom NAMA BARANG)? */
export function hasShippingHeader(aoa: unknown[][]): boolean {
  return aoa.some((r) => Array.isArray(r) && r.some((c) => toText(c).toUpperCase() === "NAMA BARANG"));
}

export interface SheetCandidate {
  name: string;
  rows: ParsedShippingRow[];
}

export interface WorkbookParse {
  /** Sheet yang berisi tabel pengiriman + minimal 1 baris data. */
  sheets: SheetCandidate[];
  /** Sheet lain (kosong / bukan tabel pengiriman). */
  skipped: { name: string; reason: string }[];
}

/**
 * Baca semua sheet di workbook dan kembalikan yang berisi data pengiriman.
 * Penting untuk file gabungan (mis. "DOKUMEN PENGIRIMAN 2026" yang punya satu
 * sheet per tanggal): sheet pertama belum tentu berisi data yang mau di-upload.
 */
export function parseWorkbook(wb: {
  SheetNames: string[];
  Sheets: Record<string, unknown>;
}, xlsx: XlsxLike): WorkbookParse {
  const sheets: SheetCandidate[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets?.[name];
    if (!ws) {
      skipped.push({ name, reason: "sheet kosong" });
      continue;
    }
    let aoa: unknown[][];
    try {
      aoa = xlsx.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: "" });
    } catch {
      skipped.push({ name, reason: "gagal dibaca" });
      continue;
    }
    if (aoa.length < 2 || !hasShippingHeader(aoa)) {
      skipped.push({ name, reason: "bukan tabel pengiriman" });
      continue;
    }
    const rows = parseShippingSheet(aoa, xlsx).rows;
    if (rows.length === 0) {
      skipped.push({ name, reason: "tidak ada baris data" });
      continue;
    }
    sheets.push({ name, rows });
  }
  return { sheets, skipped };
}

export function parseShippingSheet(aoa: unknown[][], xlsx: XlsxLike): ParsedSheet {
  const headerIndex = findHeaderRow(aoa);
  const headers = (aoa[headerIndex] ?? []).map((c) => toText(c).toUpperCase());
  const col = (...names: string[]): number => {
    for (const n of names) {
      const i = headers.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const cDate =
    col("IN PROGRESS DATE", "IN PROGRESS", "IN PROGRES", "TANGGAL", "TANGGAL KIRIM", "TANGGAL PENGIRIMAN") >= 0
      ? col("IN PROGRESS DATE", "IN PROGRESS", "IN PROGRES", "TANGGAL", "TANGGAL KIRIM", "TANGGAL PENGIRIMAN")
      : headers.findIndex((h) => h.startsWith("IN PROGRES"));
  const cTicket = col("NO TICKET");
  const cBranch = col("CABANG/GERAI", "GERAI");
  const cBranchCode = col("KODE GERAI");
  const cItem = col("NAMA BARANG");
  const cQty = col("QTY");
  const cKet = col("KETERANGAN");
  const cResi = col("RESI");
  const cBarcode = col("BARCODE");
  const cType = col("TYPE BARANG");
  const cStatusReq = col("STATUS REQUEST");
  const cStatusAset = col("STATUS ASSET");
  const cTerkirim = col("STATUS TERKIRIM");

  if (cItem < 0) {
    throw new Error("Kolom NAMA BARANG tidak ditemukan. Pakai template yang disediakan.");
  }

  const cell = (r: unknown[], c: number): unknown => (c >= 0 ? r[c] : "");
  const rows: ParsedShippingRow[] = [];
  for (let i = headerIndex + 1; i < aoa.length; i++) {
    const r = aoa[i];
    if (!Array.isArray(r)) continue;
    const itemName = toText(cell(r, cItem));
    if (!itemName || itemName.toUpperCase() === "NAMA BARANG") continue;
    const barcode = toCode(cell(r, cBarcode));
    const qtyParsed = parseQtyCell(cell(r, cQty), Boolean(barcode));
    const tanggal = cDate >= 0 ? parseSheetDateOrNull(cell(r, cDate), xlsx) : null;
    rows.push({
      rowNo: i + 1,
      date: tanggal ?? todayIso(),
      dateExplicit: tanggal !== null,
      ticket: toText(cell(r, cTicket)),
      branch: toText(cell(r, cBranch)) || "TANPA GERAI",
      branchCode: toCode(cell(r, cBranchCode)),
      itemName,
      qty: qtyParsed.qty,
      qtyExplicit: qtyParsed.explicit,
      qtyUnreadable: qtyParsed.unreadable,
      hasBarcode: Boolean(barcode),
      ket: toText(cell(r, cKet)),
      resi: toCode(cell(r, cResi)),
      barcode,
      typeBarang: toText(cell(r, cType)),
      statusRequest: toText(cell(r, cStatusReq)),
      statusAset: toText(cell(r, cStatusAset)),
      terkirim: toText(cell(r, cTerkirim)).toUpperCase(),
    });
  }
  return { headerIndex, rows };
}

// ---------------------------------------------------------------- agregasi

export function kondisiOf(statusAset: string | null | undefined): KodeKondisi {
  const s = toText(statusAset).toUpperCase();
  if (s.includes("RETUR") || s.includes("RETURN")) return "STOK-RETUR";
  if (s.includes("UNREADY")) return "STOK-UNREADY";
  return "STOK-BARU";
}

export const asetLabelOf = (kode: KodeKondisi): string =>
  kode === "STOK-RETUR" ? "ASSET RETUR" : kode === "STOK-UNREADY" ? "ASSET UNREADY" : "ASSET BARU";

export function groupKeyOf(row: ParsedShippingRow): string {
  return row.ticket
    ? `${row.date}|${row.branch}|${row.ticket}`
    : `${row.date}|${row.branch}|ITEM:${row.itemName.toUpperCase()}`;
}

export interface ExistingRequestRef {
  id: string;
  ticket_no: string;
  branch_name: string;
  request_date: string;
  created_at: string;
}

/**
 * Pilih permintaan yang akan digabung saat upload: nomor tiket + gerai harus
 * sama (kapital/spasi tidak peduli). Bila tiket itu sudah ada beberapa kali
 * (hasil upload lama yang terpecah), yang terbaru — dibuat paling akhir —
 * yang dipakai, supaya barang baru menempel ke catatan tiket yang paling segar.
 */
export function pickMergeTarget(
  existing: ExistingRequestRef[],
  ticket: string,
  branch: string,
): ExistingRequestRef | null {
  const t = ticket.trim().toUpperCase();
  const b = branch.trim().toUpperCase();
  if (!t) return null;
  const matches = existing.filter(
    (r) =>
      r.ticket_no.trim().toUpperCase() === t &&
      r.branch_name.trim().toUpperCase() === b,
  );
  if (matches.length === 0) return null;
  matches.sort((a, b2) =>
    a.created_at < b2.created_at ? 1 : a.created_at > b2.created_at ? -1 : 0,
  );
  return matches[0];
}

/**
 * Gabungkan baris-baris satu permintaan (satu tiket/gerai/tanggal) menjadi baris item
 * (barang + kondisi aset + status terkirim).
 *
 * Cara file pengiriman diisi (terverifikasi pada file lapangan):
 *  - Satu blok barang = beberapa baris berurutan dengan nama barang sama.
 *  - Kolom QTY di-merge dan ditulis sekali di baris pertama blok = **total unit blok
 *    itu**, bukan qty baris tersebut (mis. QTY 23 untuk 23 baris KURSI TRAINING).
 *  - Umumnya 1 baris = 1 unit fisik (punya resi/SN sendiri), tetapi ada blok seperti
 *    "oSD Ezviz ... QTY 3" yang hanya ditulis 1 baris.
 *
 * Aturan qty: total blok = angka tertinggi antara QTY yang tertulis, jumlah
 * barcode/unit unik, dan jumlah baris; lalu dibagikan rata ke baris-baris blok
 * (tiap baris minimal 1 unit, sisanya ke baris awal). Hasil akhirnya dijumlahkan
 * per barang + kondisi aset + status terkirim.
 */
export interface RowAllocation {
  /** Unit yang dibebankan ke baris ini (hasil pembagian total blok). */
  qty: number;
  /** Bagian angka QTY file untuk baris ini (0 bila kolom QTY kosong). */
  fileShare: number;
}

/**
 * Tentukan unit per baris untuk seluruh baris satu permintaan.
 * Blok dimulai ketika nama barang berubah ATAU muncul angka QTY baru (satu angka
 * QTY hasil merge selalu memulai blok berikutnya, walau nama barangnya sama).
 */
export function allocateBlockUnits(
  rows: ParsedShippingRow[],
): Map<ParsedShippingRow, RowAllocation> {
  const blocks: ParsedShippingRow[][] = [];
  for (const r of rows) {
    const last = blocks[blocks.length - 1];
    const continues =
      Boolean(last) &&
      !r.qtyExplicit &&
      last[0].itemName.trim().toUpperCase() === r.itemName.trim().toUpperCase();
    if (continues) last.push(r);
    else blocks.push([r]);
  }

  const alloc = new Map<ParsedShippingRow, RowAllocation>();
  for (const block of blocks) {
    const explicit = round3(block.reduce((s, r) => s + (r.qtyExplicit ? r.qty : 0), 0));
    const barcodes = new Set<string>();
    for (const r of block) for (const b of splitText(r.barcode)) barcodes.add(b);
    const n = block.length;
    // Total unit blok = angka QTY yang tertulis, jumlah barcode unik, dan jumlah
    // baris (tiap baris = satu unit fisik dengan resi/SN sendiri).
    const total = round3(Math.max(explicit, barcodes.size, n));
    const base = Math.floor(total / n);
    const remainder = Math.round(total - base * n);
    block.forEach((r, i) => {
      alloc.set(r, {
        qty: round3(base + (i < remainder ? 1 : 0)),
        fileShare: explicit > 0 ? explicit / n : 0,
      });
    });
  }
  return alloc;
}

/**
 * Propagasi STATUS ASSET yang di-merge di sheet.
 *
 * Seperti kolom QTY, kolom STATUS ASSET umumnya ditulis sekali (sel merge) untuk
 * satu blok barang berurutan — baris-baris lanjutannya terbaca kosong ("").
 * Tanpa propagasi, baris lanjutan digolongkan `kondisiOf("")` = STOK-BARU
 * sehingga stok terpotong dari lokasi yang salah.
 *
 * Aturan: dalam satu blok berurutan (nama barang sama & tanpa angka QTY baru,
 * persis definisi blok di `allocateBlockUnits`), bila hanya ada SATU nilai
 * STATUS ASSET tak-kosong yang berbeda, baris kosong mewarisi nilai itu.
 * Blok yang memang berisi beberapa status eksplisit tidak diubah.
 */
export function propagateBlockStatusAset(rows: ParsedShippingRow[]): void {
  const sameItem = (a: ParsedShippingRow, b: ParsedShippingRow) =>
    a.itemName.trim().toUpperCase() === b.itemName.trim().toUpperCase();

  let start = 0;
  const flush = (end: number) => {
    const vals = new Set<string>();
    for (let i = start; i < end; i++) {
      const s = rows[i].statusAset;
      if (s !== "") vals.add(s);
    }
    if (vals.size === 1) {
      const v = [...vals][0];
      for (let i = start; i < end; i++) {
        if (rows[i].statusAset === "") rows[i].statusAset = v;
      }
    }
    start = end;
  };

  for (let i = 1; i <= rows.length; i++) {
    const cur = rows[i];
    const continues =
      cur !== undefined && !cur.qtyExplicit && sameItem(rows[i - 1], cur);
    if (!continues) flush(i);
  }
}

export function aggregateGroup(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string,
): AggLine[] {
  // STATUS ASSET yang di-merge per blok: baris lanjutan yang kosong mewarisi
  // nilai bloknya supaya tidak salah digolongkan sebagai STOK-BARU.
  propagateBlockStatusAset(rows);
  const alloc = allocateBlockUnits(rows);

  // Kumpulkan per barang + kondisi aset + status terkirim.
  const byKey = new Map<string, AggLine>();
  for (const r of rows) {
    const itemKey = itemKeyOf(r);
    const kodeKondisi = kondisiOf(r.statusAset);
    const isPending = r.terkirim === "PENDING";
    const key = `${itemKey}|${kodeKondisi}|${isPending ? "PENDING" : "TERKIRIM"}`;
    let line = byKey.get(key);
    if (!line) {
      line = {
        itemKey, itemName: r.itemName, kodeKondisi, isPending,
        qty: 0, qtySource: "qty-kolom", qtyFile: 0, qtyBarcode: 0, rowCount: 0,
        blankQtyRows: 0, rows: [],
      };
      byKey.set(key, line);
    }
    line.rows.push(r);
    const a = alloc.get(r);
    if (a) {
      line.qty += a.qty;
      line.qtyFile += a.fileShare;
    }
    if (!r.qtyExplicit && !r.hasBarcode) line.blankQtyRows++;
  }

  for (const line of byKey.values()) {
    line.qty = round3(line.qty);
    line.qtyFile = round3(line.qtyFile);
    const barcodes = new Set<string>();
    for (const r of line.rows) for (const b of splitText(r.barcode)) barcodes.add(b);
    line.rowCount = line.rows.length;
    line.qtyBarcode = barcodes.size;
    if (line.qtyFile === 0) {
      line.qtySource = "jumlah-baris";
    } else if (line.qty > line.qtyFile) {
      line.qtySource = line.qtyBarcode > line.qtyFile ? "barcode" : "alokasi";
    } else {
      line.qtySource = "qty-kolom";
    }
  }
  return [...byKey.values()];
}

/** Agregasi lintas grup (dipakai untuk pratinjau sebelum import). */
export function aggregateAll(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string = (r) => r.itemName.toUpperCase(),
): AggLine[] {
  return aggregateGroup(rows, itemKeyOf);
}

// ---------------------------------------------------------------- duplikat

export interface StoredItemRow {
  ticket_no: string;
  /**
   * Tanggal permintaan tersimpan. HANYA info — TIDAK dipakai sidik jari
   * duplikat (T-2): request_date bisa berubah saat merge upload berikutnya,
   * sehingga kunci yang memakai tanggal menjadi buta terhadap baris lama.
   */
  request_date: string;
  item_id: string;
  barcode: string | null;
  resi: string | null;
  qty_requested: number | string;
  /**
   * Status baris tersimpan. Opsional: pemanggil lama (mis. Edge Function
   * sync-sheets) tidak mengisinya — baris tanpa status dianggap SUDAH
   * terkirim (perilaku lama, aman).
   */
  item_status?: string | null;
}

/** Status yang berarti baris masih menunggu kirim (belum terkirim). */
export const PENDING_STATUSES = ["pending_sebagian", "menunggu_stok"] as const;

export function isPendingStatus(status: string | null | undefined): boolean {
  return status != null && (PENDING_STATUSES as readonly string[]).includes(status);
}

export interface DupIndex {
  /** Sidik jari baris yang sudah terkirim. */
  counts: Map<string, number>;
  /** Sidik jari baris yang masih pending (belum terkirim). */
  pendingCounts: Map<string, number>;
}

/**
 * Sidik jari baris — SENGAJA tanpa tanggal (T-2, audit 10 Des 2026).
 *
 * Alasan: request_date permintaan lama DIUBAH ke tanggal file terbaru saat
 * merge (RequestUploadPage). Bila kunci memakai tanggal, urutan
 * "upload 5 Des → merge 7 Des → upload ulang file 5 Des" tidak menemukan
 * baris lama (tersimpan 7 Des, dicari 5 Des) → impor ganda, stok terpotong
 * 2x. Tiket + barang + barcode/resi sudah cukup spesifik: satu nomor tiket
 * = satu pengiriman, dan barcode/resi unik per unit.
 */
const dupKey = (ticket: string, itemKey: string, tag: string): string =>
  `${ticket.toUpperCase()}|${itemKey}|${tag}`;

const ANON = "ANON";

/**
 * Kumpulkan "sidik jari" baris yang sudah pernah diimpor:
 * - BARCODE / RESI  -> 1 slot per nilai (baris lama bisa menyimpan banyak nilai
 *   yang dipisah baris baru karena hasil agregasi),
 * - tanpa keduanya  -> slot qty (baris anonim dibandingkan berdasarkan total qty).
 */
export function buildDupIndex(stored: StoredItemRow[]): DupIndex {
  const counts = new Map<string, number>();
  const pendingCounts = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, amount: number) =>
    map.set(key, (map.get(key) ?? 0) + amount);
  for (const s of stored) {
    // Baris pending dipisah: baris TERKIRIM yang melunasi pending BUKAN
    // duplikat (lihat filterDuplicateRows), sementara upload ulang file
    // PENDING yang sama tetap terbuang.
    const map = isPendingStatus(s.item_status) ? pendingCounts : counts;
    const barcodes = splitText(s.barcode);
    const resis = splitText(s.resi);
    if (barcodes.length === 0 && resis.length === 0) {
      const qty = parseNumberLike(s.qty_requested) ?? 1;
      add(map, dupKey(s.ticket_no, s.item_id, ANON), qty > 0 ? qty : 1);
      continue;
    }
    for (const b of barcodes) add(map, dupKey(s.ticket_no, s.item_id, `BC:${b}`), 1);
    for (const r of resis) add(map, dupKey(s.ticket_no, s.item_id, `RS:${r}`), 1);
  }
  return { counts, pendingCounts };
}

export interface DupFilterResult {
  kept: ParsedShippingRow[];
  skipped: ParsedShippingRow[];
}

/** Buang baris yang identitasnya (tiket + barang + barcode/resi) sudah ada di sistem.
 *
 * Aturan per status (pelunasan pending, Nov 2026):
 * - Baris TERKIRIM hanya duplikat bila cocok dengan baris yang SUDAH terkirim.
 *   Cocok dengan baris PENDING berarti barang itu akhirnya dikirim — baris
 *   dipertahankan supaya import melunasi pending-nya (bukan dilewati).
 * - Baris PENDING duplikat bila cocok dengan baris terkirim ATAU pending
 *   (upload ulang file PENDING yang sama tetap terbuang).
 */
export function filterDuplicateRows(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string,
  index: DupIndex,
): DupFilterResult {
  // Pemakaian slot dibedakan per status supaya baris TERKIRIM yang melunasi
  // pending tidak tertelan sebagai duplikat.
  const usedShipped = new Map<string, number>();
  const usedPending = new Map<string, number>();
  const takeFrom = (
    map: Map<string, number>,
    used: Map<string, number>,
    key: string,
    amount: number,
  ): boolean => {
    const have = map.get(key) ?? 0;
    const taken = used.get(key) ?? 0;
    if (have - taken < amount) return false;
    used.set(key, taken + amount);
    return true;
  };
  const isDuplicate = (key: string, amount: number, newIsPending: boolean): boolean => {
    if (takeFrom(index.counts, usedShipped, key, amount)) return true;
    if (!newIsPending) return false;
    return takeFrom(index.pendingCounts, usedPending, key, amount);
  };
  const kept: ParsedShippingRow[] = [];
  const skipped: ParsedShippingRow[] = [];
  for (const r of rows) {
    const itemKey = itemKeyOf(r);
    if (!r.ticket || !itemKey) {
      kept.push(r);
      continue;
    }
    const newIsPending = r.terkirim === "PENDING";
    const barcodes = splitText(r.barcode);
    const resis = splitText(r.resi);
    let duplicate = false;
    if (barcodes.length === 0 && resis.length === 0) {
      duplicate = isDuplicate(dupKey(r.ticket, itemKey, ANON), r.qty > 0 ? r.qty : 1, newIsPending);
    } else {
      for (const b of barcodes) {
        if (isDuplicate(dupKey(r.ticket, itemKey, `BC:${b}`), 1, newIsPending)) { duplicate = true; break; }
      }
      if (!duplicate) {
        for (const s of resis) {
          if (isDuplicate(dupKey(r.ticket, itemKey, `RS:${s}`), 1, newIsPending)) { duplicate = true; break; }
        }
      }
    }
    (duplicate ? skipped : kept).push(r);
  }
  return { kept, skipped };
}

// ---------------------------------------------------------------- rollback impor (T-1)

/**
 * Keputusan rollback bila satu grup tiket gagal di tengah impor dokumen.
 *
 * Aturan (T-1, audit 10 Des 2026): rollback HANYA boleh menghapus baris yang
 * BELUM dikirim. Baris yang sudah terkirim (transaksi OUT-nya sudah tercatat
 * dan stok sudah terpotong) TIDAK PERNAH dihapus — kalau dihapus, stok
 * berkurang tanpa baris permintaan yang menjelaskannya dan rekonsiliasi
 * Stok Awal + IN − OUT jadi tidak tertelusur.
 *
 * Dipakai halaman Upload Dokumen di catch per grup. Sejak RPC
 * ship_upload_groups (migrasi 20261210000004) bersifat atomik, satu grup
 * gagal berarti TIDAK ADA grup yang terkirim di pemanggilan itu
 * (shippedGroups = 0); tapi helper ini tetap jadi pengaman lapis kedua untuk
 * jalur tanpa potong stok dan untuk kegagalan SETELAH kirim berhasil
 * (mis. update status header gagal).
 */
export interface UploadRollbackInput {
  /** Grup ini gabung ke tiket lama (true) atau permintaan baru (false). */
  merged: boolean;
  /** Id permintaan grup ini (baru maupun gabungan). */
  requestId: string | null;
  /** Id baris request_items yang baru dimasukkan grup ini. */
  insertedItemIds: string[];
  /** Id baris (baru maupun pending lama) yang sudah terkirim di grup ini. */
  shippedItemIds: string[];
  /** Jumlah grup kirim yang sudah berhasil sebelum gagal. */
  shippedGroups: number;
}

export interface UploadRollbackDecision {
  /** Hapus header permintaan baru? Hanya bila TIDAK ADA yang terkirim. */
  deleteRequest: boolean;
  /** Id baris yang boleh dihapus: hanya yang belum terkirim. */
  deleteItemIds: string[];
  /** Catatan untuk hasil impor bila ada yang sudah terkirim (null bila tidak ada). */
  shippedNote: string | null;
}

export function decideUploadRollback(input: UploadRollbackInput): UploadRollbackDecision {
  const shipped = new Set(input.shippedItemIds);
  const anyShipped = input.shippedGroups > 0 || shipped.size > 0;
  if (anyShipped) {
    // Ada yang sudah terkirim: JANGAN hapus apa pun. Baris + permintaan
    // dipertahankan supaya transaksi OUT tetap tertelusur; operator
    // memeriksa tiket ini secara manual (pesan ada di shippedNote).
    return {
      deleteRequest: false,
      deleteItemIds: [],
      shippedNote:
        `${input.shippedGroups > 0 ? `${input.shippedGroups} grup sudah terkirim` : "sebagian baris sudah terkirim"}` +
        ` sebelum gagal — baris dipertahankan agar stok tetap tertelusur, cek tiket ini secara manual.`,
    };
  }
  if (!input.merged && input.requestId) {
    // Permintaan baru, belum ada yang terkirim: hapus header-nya saja
    // (baris ikut terhapus via cascade) seperti perilaku lama.
    return { deleteRequest: true, deleteItemIds: [], shippedNote: null };
  }
  if (input.merged && input.insertedItemIds.length > 0) {
    // Gabung ke tiket lama, belum ada yang terkirim: hanya baris baru
    // yang dihapus — permintaan lama beserta isinya tidak boleh hilang.
    return { deleteRequest: false, deleteItemIds: [...input.insertedItemIds], shippedNote: null };
  }
  return { deleteRequest: false, deleteItemIds: [], shippedNote: null };
}

// ---------------------------------------------------------------- pelunasan pending

/**
 * Baris request_items yang masih menunggu kirim (Sisa Belum Terkirim).
 * Dipakai untuk pelunasan otomatis: bila file upload berisi tiket + barang
 * yang sama dengan status TERKIRIM, baris pending ini dilunasi (bukan dibuat
 * baris baru), supaya tidak ada yang kelewat di Sisa Belum Terkirim.
 */
export interface PendingItem {
  id: string;
  request_id: string;
  request_date: string;
  ticket_no: string;
  branch_name: string;
  item_id: string;
  status_aset: string | null;
  qty_requested: number | string;
  qty_approved: number | string | null;
  qty_shipped: number | string;
  item_status: string;
  barcode: string | null;
  resi: string | null;
  /** Catatan baris — dipakai S-8 untuk menulis alasan persetujuan otomatis. */
  notes: string | null;
  created_at: string;
}

/**
 * Sisa yang masih pending pada satu baris — rumus yang sama dengan halaman
 * Sisa Belum Terkirim: dasar = qty_approved (atau qty_requested bila approved
 * NULL / untuk menunggu_stok), dikurangi qty_shipped.
 */
export function pendingSisaOf(p: PendingItem): number {
  const shipped = Number(p.qty_shipped ?? 0) || 0;
  const dasar =
    p.item_status === "menunggu_stok"
      ? Number(p.qty_requested ?? 0) || 0
      : p.qty_approved != null
        ? Number(p.qty_approved) || 0
        : Number(p.qty_requested ?? 0) || 0;
  return Math.max(0, round3(dasar - shipped));
}

export interface PendingFulfillment {
  /** Id baris pending yang dilunasi. */
  pendingId: string;
  /** Id permintaan pemilik baris pending (bisa beda dari permintaan gabungan). */
  pendingRequestId: string;
  /** Qty dari line yang dipakai melunasi baris ini. */
  fulfillQty: number;
  /** Sisa pending baris ini sesudah dilunasi (0 = lunas penuh). */
  pendingSisaAfter: number;
  /** Baris ini butuh disetujui dulu (menunggu_stok atau approved NULL). */
  needsApprove: boolean;
}

export interface LineFulfillmentPlan {
  /** Pelunasan per baris pending (urut FIFO — pending tertua dulu). */
  used: PendingFulfillment[];
  /** Qty line yang tersisa dan tetap jadi baris terkirim baru. */
  excessQty: number;
  /** Total sisa pending (barang + kondisi ini, tiket ini) sesudah line ini. */
  pendingRemainingAfter: number;
}

/**
 * Cocokkan satu AggLine TERKIRIM dengan baris-baris pending pada tiket yang sama.
 *
 * Cocok bila item sama + kondisi aset sama (STATUS ASSET file vs status_aset
 * baris pending, dinormalisasi dengan aturan yang sama). Pending tertua
 * dilunasi dulu (FIFO). Baris PENDING (isPending) tidak pernah dilunasi —
 * hanya baris TERKIRIM yang melunasi.
 */
export function matchPendingForLine(
  line: AggLine,
  pending: PendingItem[],
): LineFulfillmentPlan {
  const same = pending.filter(
    (p) => p.item_id === line.itemKey && kondisiOf(p.status_aset) === line.kodeKondisi,
  );
  const totalSisa = round3(same.reduce((s, p) => s + pendingSisaOf(p), 0));
  if (line.isPending || line.qty <= 0 || totalSisa <= 0) {
    return { used: [], excessQty: round3(line.qty), pendingRemainingAfter: totalSisa };
  }
  const candidates = same
    .map((p) => ({ p, sisa: pendingSisaOf(p) }))
    .filter((x) => x.sisa > 0)
    .sort((a, b) => (a.p.created_at < b.p.created_at ? -1 : a.p.created_at > b.p.created_at ? 1 : 0));
  let remaining = round3(line.qty);
  const used: PendingFulfillment[] = [];
  for (const { p, sisa } of candidates) {
    if (remaining <= 0) break;
    const fulfillQty = round3(Math.min(remaining, sisa));
    if (fulfillQty <= 0) continue;
    used.push({
      pendingId: p.id,
      pendingRequestId: p.request_id,
      fulfillQty,
      pendingSisaAfter: round3(sisa - fulfillQty),
      needsApprove: p.item_status === "menunggu_stok" || p.qty_approved == null,
    });
    remaining = round3(remaining - fulfillQty);
  }
  const fulfilled = round3(line.qty - remaining);
  return { used, excessQty: remaining, pendingRemainingAfter: round3(totalSisa - fulfilled) };
}

/**
 * S-8: pelunasan otomatis baris menunggu_stok disengaja — barangnya memang
 * sudah dikirim (file TERKIRIM cocok), jadi baris itu disetujui tanpa review
 * gudang terpisah. Perilaku dipertahankan, tapi alasannya ditulis ke catatan
 * baris supaya jejaknya jelas.
 */
export const AUTO_APPROVE_NOTE =
  "Disetujui otomatis oleh upload dokumen — barang sudah terkirim.";

/** Tambahkan catatan persetujuan otomatis ke catatan baris (tanpa dobel bila sudah ada). */
export function appendAutoApproveNote(existing: string | null | undefined): string {
  const cur = (existing ?? "").trim();
  if (cur.includes(AUTO_APPROVE_NOTE)) return cur;
  return cur ? `${cur}\n${AUTO_APPROVE_NOTE}` : AUTO_APPROVE_NOTE;
}

/** Satu baris rencana pelunasan untuk pratinjau (per tiket + barang + kondisi). */
export interface FulfillmentPlan {
  ticket: string;
  branch: string;
  itemName: string;
  kodeKondisi: KodeKondisi;
  fulfillQty: number;
  excessQty: number;
  pendingSisaAfter: number;
  needsApprove: boolean;
}

/** Baris dengan tiket + barang + barcode/resi sama di dalam satu file (indikasi dobel isi).
 * Kunci SENGAJA tanpa tanggal (alasan yang sama seperti dupKey, T-2): barcode/resi
 * yang sama dua kali dalam satu file adalah dobel apa pun tanggal barisnya. */
export function findDuplicateRowsInFile(
  rows: ParsedShippingRow[],
  itemKeyOf: (row: ParsedShippingRow) => string,
): ParsedShippingRow[] {
  const seen = new Set<string>();
  const dups: ParsedShippingRow[] = [];
  for (const r of rows) {
    const itemKey = itemKeyOf(r);
    const id = r.barcode || r.resi;
    if (!r.ticket || !itemKey || !id) continue;
    const key = `${r.ticket.toUpperCase()}|${itemKey}|${id}`;
    if (seen.has(key)) dups.push(r);
    else seen.add(key);
  }
  return dups;
}

// ---------------------------------------------------------------- pilih sheet

export interface SheetLabel {
  /** Tanggal yang terbaca dari nama sheet (YYYY-MM-DD), null bila nama bukan tanggal. */
  date: string | null;
  /** true bila nama diawali "Copy of ". */
  isCopy: boolean;
}

/**
 * Baca nama sheet gaya "13 OKT" / "07 SEP" / "Copy of 14 OKT" / "04 JULI".
 * Tahun disimpulkan relatif terhadap tanggal acuan: bulan yang lebih besar dari
 * bulan berjalan dianggap tahun sebelumnya (file berjalan dari tengah tahun).
 */
export function parseSheetLabel(name: string, refDate: Date = new Date()): SheetLabel {
  const raw = toText(name);
  const isCopy = /^copy of\s+/i.test(raw);
  const clean = raw.replace(/^copy of\s+/i, "").replace(/\s+/g, " ").trim();
  const m = clean.match(/^(\d{1,2})\s*[-/.\s]?\s*([A-Za-z]{3,})/);
  if (!m) return { date: null, isCopy };
  const day = Number(m[1]);
  const mo = MONTHS[m[2].slice(0, 3).toLowerCase()];
  if (!mo) return { date: null, isCopy };
  let year = refDate.getFullYear();
  if (mo > refDate.getMonth() + 1) year -= 1;
  return { date: isoOf(year, mo, day), isCopy };
}

/**
 * Pilih sheet yang dipakai sistem: **sheet terbaru** (tanggal pada nama sheet).
 * - "Copy of ..." diabaikan bila ada sheet asli,
 * - saat tanggal sama, sheet dengan baris terbanyak menang,
 * - bila tidak ada nama sheet bertanggal: pakai sheet dengan baris terbanyak.
 */
/**
 * Isi tanggal untuk baris yang kolom tanggalnya kosong di file: pakai **tanggal dari nama
 * sheet** (mis. "15 OKT" → 2026-10-15), bukan tanggal hari ini.
 *
 * Alasan: baris tanpa tanggal harus selalu dapat tanggal yang sama walau sinkron dijalankan
 * berulang (tiap 15 menit) atau dijalankan besok. Kalau memakai "tanggal hari ini", baris yang
 * sama akan dianggap data baru esok hari → stok terpotong dua kali.
 */
export function applySheetDate<T extends { date: string; dateExplicit: boolean }>(
  rows: T[],
  sheetName: string,
  fallback: string = todayIso(),
): T[] {
  const sheetDate = parseSheetLabel(sheetName).date ?? fallback;
  return rows.map((r) => (r.dateExplicit ? r : { ...r, date: sheetDate }));
}

export function pickNewestSheet<T extends { name: string; rows: unknown[] }>(
  sheets: T[],
  refDate: Date = new Date(),
): T | null {
  const nonCopy = sheets.filter((s) => !parseSheetLabel(s.name, refDate).isCopy);
  const pool = nonCopy.length > 0 ? nonCopy : sheets;
  const dated = pool
    .map((s) => ({ s, label: parseSheetLabel(s.name, refDate) }))
    .filter((x) => x.label.date !== null);
  if (dated.length > 0) {
    dated.sort((a, b) => {
      if (a.label.date !== b.label.date) return a.label.date! < b.label.date! ? 1 : -1;
      return b.s.rows.length - a.s.rows.length;
    });
    return dated[0].s;
  }
  if (pool.length === 0) return null;
  return [...pool].sort((a, b) => b.rows.length - a.rows.length)[0];
}
