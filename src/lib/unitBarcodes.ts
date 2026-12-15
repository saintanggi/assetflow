/** Library inti fitur "Penerimaan Barcode" (Barang Masuk per unit barcode/SN). */
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadXlsx } from "./xlsxLazy";
import type { XlsxModule } from "./xlsxLazy";
import { exportToExcel } from "./excel.js";
import { buildSearchPattern, escapeLikePattern, todayLocalDate } from "./format.js";
import { parseSheetDateOrNull, toCode } from "./shippingUpload.js";

export type KondisiUnit = "BARU" | "RETUR" | "UNREADY";
export type StatusUnit = "di_gudang" | "terkirim";

export interface UnitBarcode {
  barcode: string;
  item_id: string;
  kondisi: KondisiUnit;
  status: StatusUnit;
  masuk_transaction_id: string | null;
  keluar_transaction_id: string | null;
  gerai_terakhir: string | null;
  created_at: string;
}

export interface UnitBarcodeDetail extends UnitBarcode {
  item_name: string;
  item_sku: string;
  masuk_doc: string | null;
  masuk_tanggal: string | null;
  keluar_doc: string | null;
  keluar_tanggal: string | null;
  keluar_tiket: string | null;
}

/** Normalisasi barcode: buang spasi ujung + huruf besar semua. */
export function normalizeBarcode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * Pecah teks tempelan (satu barcode per baris) jadi daftar barcode unik
 * dengan urutan pertama kali muncul dipertahankan.
 */
export function parsePastedBarcodes(text: string): string[] {
  return dedupeBarcodes(text.split(/\r?\n/));
}

/** Normalisasi + dedupe, pertahankan urutan pertama kali muncul. */
export function dedupeBarcodes(codes: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const code of codes) {
    const normalized = normalizeBarcode(code);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export const TEMPLATE_HEADERS = [
  "Tanggal",
  "Nama Barang/SKU",
  "Barcode/SN",
  "Qty",
  "Jenis Stok",
  "Gerai/Asal",
  "Keterangan",
] as const;

export function buildTemplateRows(): Record<string, string | number>[] {
  const today = todayLocalDate();
  const gerai = "SiCepat Ekspres Bekasi Sortation";
  return [
    {
      Tanggal: today,
      "Nama Barang/SKU": "PRN-001",
      "Barcode/SN": "CONTOH-0001",
      Qty: 1,
      "Jenis Stok": "RETUR",
      "Gerai/Asal": gerai,
      Keterangan: "",
    },
    {
      Tanggal: today,
      "Nama Barang/SKU": "Speaker PC",
      "Barcode/SN": "CONTOH-0002",
      Qty: 1,
      "Jenis Stok": "BARU",
      "Gerai/Asal": gerai,
      Keterangan: "",
    },
    {
      Tanggal: today,
      "Nama Barang/SKU": 'Kipas Angin Wall 18" Regency',
      "Barcode/SN": "",
      Qty: 5,
      "Jenis Stok": "BARU",
      "Gerai/Asal": "",
      Keterangan: "tanpa barcode",
    },
  ];
}

/** Unduh template Excel Barang Masuk (3 baris contoh). */
export async function downloadBarcodeTemplate(): Promise<void> {
  await exportToExcel("Template_Barang_Masuk_Barcode.xlsx", buildTemplateRows(), "Barang Masuk");
}

export interface TemplateRow {
  line: number;
  tanggal: string;
  namaSku: string;
  barcode: string;
  qty: number | null;
  jenisStok: string;
  gerai: string;
  keterangan: string;
  /** Nomor referensi (mis. nomor PO dari file barcode head office); kosong untuk format template. */
  referensi?: string;
  /**
   * True bila tanggal di baris ini kosong/tidak terbaca sehingga dipakai
   * tanggal upload (hari ini) — hanya disetel oleh parser format HO.
   */
  tanggalDefault?: boolean;
}

function cellToString(value: unknown, xlsx: XlsxModule): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    // Serial tanggal Excel (mis. 46000) di kolom Tanggal: ubah ke YYYY-MM-DD.
    if (value > 20000 && value < 80000) {
      const parsed = xlsx.SSF.parse_date_code(value);
      if (parsed) {
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${parsed.y}-${pad(parsed.m)}-${pad(parsed.d)}`;
      }
    }
    return String(value);
  }
  return String(value).trim();
}

function parseQty(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * Nama sheet file barcode head office, urutan prioritas: "BARCODE 2026"
 * dulu (data terbaru Jan–Okt 2026), lalu "BARCODE BARU" sebagai fallback.
 */
const HO_SHEET_NAMES = ["barcode 2026", "barcode baru"];

/**
 * Baca workbook jadi baris template. Sheet yang dipakai: sheet bernama
 * "BARCODE 2026" bila ada, lalu "BARCODE BARU", kalau tidak ada keduanya
 * sheet pertama seperti sebelumnya. Format dikenali dari header template
 * dulu; bila tidak cocok, dicoba format HO dari header/posisi + isi kolom
 * (kolom D berisi kode, F berisi tanggal, E berisi PO/keterangan). Baris
 * yang semua selnya kosong dilewati; `line` = nomor baris Excel (header
 * baris 1, data mulai baris 2).
 */
export async function parseTemplateBuffer(data: ArrayBuffer): Promise<TemplateRow[]> {
  const XLSX = await loadXlsx();
  const workbook = XLSX.read(data, { type: "array" });
  const sheetName =
    HO_SHEET_NAMES.map((name) =>
      workbook.SheetNames.find((n) => n.trim().toLowerCase() === name)
    ).find(Boolean) ?? workbook.SheetNames[0];
  if (!sheetName) return [];
  const sheet = workbook.Sheets[sheetName];
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: "" });
  if (grid.length === 0) return [];

  // PENTING: sheet_to_json mengindeks baris relatif terhadap awal range
  // sheet (!ref), BUKAN kolom absolut Excel. Di file HO kolom A kosong
  // semua sehingga !ref mulai di B1 (mis. B1:J50134) dan isi bergeser
  // satu kolom ke kiri (B jadi indeks 0). Tanpa koreksi, pemetaan HO
  // membaca kolom yang salah (nama barang jadi barcode, dst.). Karena
  // itu tiap baris diganjal ke kanan sebanyak kolom awal range supaya
  // indeks grid == indeks kolom absolut (A=0, B=1, C=2, ...).
  const colOffset = XLSX.utils.decode_range(sheet["!ref"] ?? "A1").s.c;
  const absGrid =
    colOffset > 0
      ? grid.map((row) => [...Array<string>(colOffset).fill(""), ...row])
      : grid;
  const gridAbs = absGrid as unknown[][];

  const headerRow = gridAbs[0].map((cell) => String(cell ?? "").trim().toLowerCase());
  const colIndex = new Map<string, number>();
  for (const header of TEMPLATE_HEADERS) {
    const idx = headerRow.indexOf(header.toLowerCase());
    if (idx >= 0) colIndex.set(header, idx);
  }
  // Format template dikenali bila dua kolom kuncinya ketemu di header.
  if (colIndex.has("Nama Barang/SKU") && colIndex.has("Barcode/SN")) {
    return parseAsTemplate(gridAbs, colIndex, XLSX);
  }
  // Bukan format template → coba format HO (file barcode head office).
  if (isHoFormat(gridAbs, XLSX)) return parseHoRows(gridAbs, XLSX);
  // Bukan keduanya: tetap dipetakan sebagai template (perilaku lama) supaya
  // file aneh tetap menghasilkan preview berisi error, bukan diam-diam kosong.
  return parseAsTemplate(gridAbs, colIndex, XLSX);
}

/** Petakan grid sebagai format template (header TEMPLATE_HEADERS). */
function parseAsTemplate(
  grid: unknown[][],
  colIndex: Map<string, number>,
  xlsx: XlsxModule
): TemplateRow[] {
  const cell = (row: unknown[], header: (typeof TEMPLATE_HEADERS)[number]): unknown => {
    const idx = colIndex.get(header);
    return idx === undefined ? "" : (row[idx] ?? "");
  };
  const rows: TemplateRow[] = [];
  for (let i = 1; i < grid.length; i++) {
    const row = grid[i];
    if (row.every((v) => v === null || v === undefined || String(v).trim() === "")) continue;
    rows.push({
      line: i + 1,
      tanggal: cellToString(cell(row, "Tanggal"), xlsx),
      namaSku: cellToString(cell(row, "Nama Barang/SKU"), xlsx),
      barcode: normalizeBarcode(cellToString(cell(row, "Barcode/SN"), xlsx)),
      qty: parseQty(cell(row, "Qty")),
      jenisStok: cellToString(cell(row, "Jenis Stok"), xlsx).toUpperCase(),
      gerai: cellToString(cell(row, "Gerai/Asal"), xlsx),
      keterangan: cellToString(cell(row, "Keterangan"), xlsx),
      referensi: "",
    });
  }
  return rows;
}

/**
 * Cek apakah grid ini format HO (file barcode head office). Dua jalan:
 * (1) pintasan header — sheet HO punya header D 'NO BARCODE' + E 'NO PO'
 * / F 'TGL MASUK'; (2) dari posisi + isi, tanpa mengandalkan header
 * (kolom E dan F sheet "BARCODE BARU" tidak punya header). Sampel: 10
 * baris tak-kosong pertama setelah header. Format HO bila kolom C dan D
 * terisi di sebagian besar sampel dan kolom F yang terisi berupa tanggal
 * atau teks 'BELUM MASUK'. Kolom E tidak dipakai sebagai sinyal karena
 * isinya sangat bervariasi di sheet "BARCODE 2026" (PO, angka polos,
 * teks bebas, atau kosong).
 */
function isHoFormat(grid: unknown[][], xlsx: XlsxModule): boolean {
  const headerRow = grid[0].map((cell) => String(cell ?? "").trim().toLowerCase());
  // Header D 'NO BARCODE' saja sudah cukup khas untuk sheet HO (file
  // template memakai header 'Barcode/SN', dokumen pengiriman memakai
  // 'BARCODE' di kolom lain) — ini juga menangkap sheet HO yang hanya
  // punya 2 baris data (di bawah batas sampel konten).
  if (headerRow[3] === "no barcode") {
    return true;
  }
  const nonEmpty = (v: unknown): boolean =>
    v !== null && v !== undefined && String(v).trim() !== "";
  const sample: unknown[][] = [];
  for (let i = 1; i < grid.length && sample.length < 10; i++) {
    const row = grid[i];
    if (row.slice(1, 6).some(nonEmpty)) sample.push(row);
  }
  if (sample.length < 3) return false;
  const hasC = sample.filter((r) => nonEmpty(r[2])).length;
  const hasD = sample.filter((r) => nonEmpty(r[3])).length;
  const fRows = sample.filter((r) => nonEmpty(r[5]));
  const fOk = fRows.filter(
    (r) =>
      parseSheetDateOrNull(r[5], xlsx) !== null ||
      String(r[5] ?? "").trim().toUpperCase() === "BELUM MASUK"
  ).length;
  return (
    hasC / sample.length >= 0.6 &&
    hasD / sample.length >= 0.6 &&
    (fRows.length === 0 || fOk / fRows.length >= 0.6)
  );
}

/**
 * Petakan baris format HO (file barcode head office, sheet "BARCODE 2026"
 * atau "BARCODE BARU"): A kosong; B kategori; C nama barang; D barcode;
 * E PO/keterangan; F tanggal masuk. 1 baris = 1 unit (Qty = 1).
 *
 * - Barcode angka Excel diubah jadi string utuh lewat toCode (tanpa ".0",
 *   tanpa notasi ilmiah); barcode teks (mis. "0107974") dipertahankan apa
 *   adanya, termasuk nol di depan.
 * - Jenis Stok RETUR bila kolom E mengandung kata 'RETUR' (mis.
 *   'STOCK RETUR PER 08 JUN') ATAU kategori B mengandung 'REPAIR' (mis.
 *   'PRINTER TSC REPAIR'); selain itu BARU.
 * - Referensi = isi kolom E apa adanya; angka PO dinormalisasi jadi
 *   'PO <nomor>' (mis. 3100011965.0 → 'PO 3100011965').
 * - Tanggal kosong / 'BELUM MASUK' / tidak terbaca → dipakai tanggal
 *   upload (hari ini), ditandai `tanggalDefault` supaya preview memberi
 *   catatan; bukan error (tanggal kosong umum di sheet ini).
 */
function parseHoRows(grid: unknown[][], xlsx: XlsxModule): TemplateRow[] {
  const rows: TemplateRow[] = [];
  for (let i = 1; i < grid.length; i++) {
    const row = grid[i];
    const kategori = cellToString(row[1] ?? "", xlsx);
    const namaSku = cellToString(row[2] ?? "", xlsx);
    const barcode = normalizeBarcode(toCode(row[3] ?? ""));
    // Baris tanpa nama barang DAN tanpa barcode bukan unit — lewati
    // (mis. baris kosong / baris kategori saja di file yang jarang).
    if (!namaSku && !barcode) continue;
    const eRaw = row[4] ?? "";
    const eText = typeof eRaw === "number" ? "" : cellToString(eRaw, xlsx).trim();
    // 'RETUR' persis hanya penanda status, bukan referensi (referensi
    // dikosongkan); keterangan lain ('STOCK RETUR PER 08 JUN', dsb.)
    // disimpan apa adanya sebagai referensi.
    const isReturExact = /^RETUR$/i.test(eText);
    const referensi = isReturExact
      ? ""
      : typeof eRaw === "number"
        ? `PO ${toCode(eRaw)}`
        : eText;
    const isRetur = /RETUR/i.test(eText) || /REPAIR/i.test(kategori);
    const parsedTanggal = parseSheetDateOrNull(row[5] ?? "", xlsx);
    const tanggalDefault = parsedTanggal === null;
    rows.push({
      line: i + 1,
      tanggal: parsedTanggal ?? todayLocalDate(),
      namaSku,
      barcode,
      qty: 1,
      jenisStok: isRetur ? "RETUR" : "BARU",
      gerai: "",
      keterangan: "",
      referensi,
      ...(tanggalDefault ? { tanggalDefault: true as const } : {}),
    });
  }
  return rows;
}

export async function parseTemplateFile(file: File): Promise<TemplateRow[]> {
  return parseTemplateBuffer(await file.arrayBuffer());
}

/** Ambil objek join (bisa objek tunggal atau array 1 elemen) jadi objek. */
function firstOf<T>(value: T | T[] | null | undefined): T | null {
  if (!value) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

interface ItemJoin {
  name: string;
  sku: string;
}

/** Satu baris barcode beserta barangnya (hasil lookupBarcodes). */
export interface LookupBarcodeRow extends UnitBarcode {
  item_name: string;
  item_sku: string;
}

/**
 * Cari banyak barcode sekaligus (satu query .in). Satu barcode kini bisa
 * punya >1 baris (pasangan indoor/outdoor, migrasi 20261211000001), jadi
 * hasil adalah map barcode -> SEMUA barisnya. Barcode yang tidak ketemu
 * tidak ada di map hasil.
 */
export async function lookupBarcodes(
  db: SupabaseClient,
  codes: string[]
): Promise<Map<string, LookupBarcodeRow[]>> {
  const normalized = dedupeBarcodes(codes);
  const result = new Map<string, LookupBarcodeRow[]>();
  if (normalized.length === 0) return result;
  const { data, error } = await db
    .from("inventory_unit_barcodes")
    .select("*, inventory_items(name, sku)")
    .in("barcode", normalized);
  if (error) throw new Error(error.message);
  for (const row of (data ?? []) as (UnitBarcode & { inventory_items: ItemJoin | ItemJoin[] | null })[]) {
    const item = firstOf(row.inventory_items);
    const entry: LookupBarcodeRow = {
      ...row,
      item_name: item?.name ?? "",
      item_sku: item?.sku ?? "",
    };
    const list = result.get(row.barcode);
    if (list) list.push(entry);
    else result.set(row.barcode, [entry]);
  }
  return result;
}

/**
 * Cari barang berdasarkan SKU persis (case-insensitive) dulu; kalau tidak
 * ada, cari nama toleran (spasi/underscore, kapital). Nama yang cocok >1
 * (ambigu) mengembalikan null.
 *
 * S-5: pola SKU di-escape (escapeLikePattern) supaya "_" / "%" / "\" di
 * input dibaca harfiah, bukan wildcard LIKE; limit(2) + order supaya
 * ambiguitas terdeteksi — bila cocok >1 (mis. dua SKU beda kapital saja),
 * kembalikan null (ambigu) seperti pencarian nama, jangan diam-diam
 * ambil baris pertama.
 */
export async function lookupItemBySkuOrName(
  db: SupabaseClient,
  key: string
): Promise<{ id: string; sku: string; name: string } | null> {
  const trimmed = key.trim();
  if (!trimmed) return null;
  const { data: bySku, error: skuError } = await db
    .from("inventory_items")
    .select("id, sku, name")
    .ilike("sku", escapeLikePattern(trimmed))
    .order("sku", { ascending: true })
    .order("id", { ascending: true })
    .limit(2);
  if (skuError) throw new Error(skuError.message);
  if (bySku && bySku.length > 1) return null;
  if (bySku && bySku.length === 1) {
    const row = bySku[0] as { id: string; sku: string; name: string };
    return { id: row.id, sku: row.sku, name: row.name };
  }
  const { data: byName, error: nameError } = await db
    .from("inventory_items")
    .select("id, sku, name")
    .ilike("name", buildSearchPattern(trimmed))
    .limit(2);
  if (nameError) throw new Error(nameError.message);
  if (!byName || byName.length !== 1) return null;
  const row = byName[0] as { id: string; sku: string; name: string };
  return { id: row.id, sku: row.sku, name: row.name };
}

export interface SaveUnitBarcodesResult {
  inserted: number;
  updated: number;
  skipped: string[];
}

/**
 * Simpan barcode per unit (upsert onConflict barcode+item_id+kondisi,
 * sesuai constraint baru migrasi 20261211000001). Baris baru masuk sebagai
 * 'di_gudang'; baris yang sudah ada (terkirim maupun sudah di gudang)
 * ditimpa: status kembali 'di_gudang', kondisi + transaksi masuk baru,
 * keluar_transaction_id direset null. Barcode yang sama BOLEH disimpan
 * untuk dua item berpasangan (kondisi sama) — itu baris berbeda, jadi
 * dedupe di sini per (barcode, item_id, kondisi), bukan per barcode.
 * Satu baris gagal tidak menggagalkan baris lain — barcode + alasannya
 * masuk `skipped`.
 */
export async function saveUnitBarcodes(
  db: SupabaseClient,
  rows: {
    barcode: string;
    item_id: string;
    kondisi: KondisiUnit;
    masuk_transaction_id: string | null;
    referensi?: string | null;
  }[]
): Promise<SaveUnitBarcodesResult> {
  const result: SaveUnitBarcodesResult = { inserted: 0, updated: 0, skipped: [] };
  if (rows.length === 0) return result;

  // Dedupe per (barcode, item_id, kondisi), baris terakhir menang.
  const byKey = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const barcode = normalizeBarcode(row.barcode);
    if (!barcode) {
      result.skipped.push("(kosong): barcode kosong");
      continue;
    }
    const normalized = { ...row, barcode };
    byKey.set(`${barcode}|${row.item_id}|${row.kondisi}`, normalized);
  }
  const uniqueRows = [...byKey.values()];
  if (uniqueRows.length === 0) return result;

  const { data: existing, error: lookupError } = await db
    .from("inventory_unit_barcodes")
    .select("barcode, item_id, kondisi, status")
    .in(
      "barcode",
      uniqueRows.map((r) => r.barcode)
    );
  if (lookupError) throw new Error(lookupError.message);
  const existingStatus = new Map(
    ((existing ?? []) as { barcode: string; item_id: string; kondisi: string; status: string }[]).map(
      (r) => [`${r.barcode}|${r.item_id}|${r.kondisi}`, r.status]
    )
  );

  for (const row of uniqueRows) {
    // Barcode yang sudah berstatus di_gudang pada item+kondisi YANG SAMA
    // TIDAK BOLEH ditimpa diam-diam: unit itu sudah tercatat di gudang;
    // penerimaan ulang harus ditolak di lapisan validasi, dan di sini
    // dijaga sebagai skipped bila lolos. Baris pasangan (item lain,
    // kondisi sama) tidak terpengaruh — kuncinya berbeda.
    if (existingStatus.get(`${row.barcode}|${row.item_id}|${row.kondisi}`) === "di_gudang") {
      result.skipped.push(`${row.barcode}: sudah terdaftar di gudang`);
      continue;
    }
    // Referensi hanya dikirim bila berupa string non-kosong (trim): bila
    // tidak diberikan, key tidak disertakan supaya nilai lama tidak
    // tertimpa null di jalur Barang Masuk yang menerima ulang unit
    // terkirim; saat insert, kolom jadi null dengan sendirinya.
    const referensi = typeof row.referensi === "string" ? row.referensi.trim() : "";
    const { error } = await db
      .from("inventory_unit_barcodes")
      .upsert(
        {
          barcode: row.barcode,
          item_id: row.item_id,
          kondisi: row.kondisi,
          status: "di_gudang",
          masuk_transaction_id: row.masuk_transaction_id,
          keluar_transaction_id: null,
          ...(referensi ? { referensi } : {}),
        },
        { onConflict: "barcode,item_id,kondisi" }
      )
      .select("barcode");
    if (error) {
      result.skipped.push(`${row.barcode}: ${error.message}`);
      continue;
    }
    if (existingStatus.has(`${row.barcode}|${row.item_id}|${row.kondisi}`)) result.updated += 1;
    else result.inserted += 1;
  }
  return result;
}

export interface MarkBarcodesShippedResult {
  /** Kode yang berhasil ditandai terkirim. */
  marked: string[];
  /** Kode yang tidak ada di tabel barcode sama sekali (salah ketik / belum terdaftar). */
  unknown: string[];
  /** Kode yang ada tapi sudah tidak berstatus 'di_gudang' (mis. sudah terkirim). */
  alreadyShipped: string[];
  /** Kode yang gagal ditandai karena error query (dilaporkan, tidak ditelan). */
  failed?: string[];
}

/**
 * Tandai barcode terkirim: hanya baris 'di_gudang' yang diubah menjadi
 * 'terkirim' (+ transaksi keluar + gerai terakhir). Mengembalikan rincian
 * per kode supaya pemanggil bisa memperingatkan operator bila ada kode yang
 * tidak ketemu — dulu kode yang tidak ketemu diabaikan diam-diam (R-1),
 * sehingga salah ketik barcode di Kirim Cepat membuat unit tidak pernah
 * berstatus terkirim tanpa ada yang tahu.
 */
export async function markBarcodesShipped(
  db: SupabaseClient,
  codes: string[],
  keluar_transaction_id: string | null,
  gerai: string | null,
  scope?: { itemIds?: string[]; kondisi?: KondisiUnit[] }
): Promise<MarkBarcodesShippedResult> {
  const normalized = dedupeBarcodes(codes);
  const empty: MarkBarcodesShippedResult = { marked: [], unknown: [], alreadyShipped: [], failed: [] };
  if (normalized.length === 0) return empty;
  const marked: string[] = [];
  const unknown: string[] = [];
  const alreadyShipped: string[] = [];
  const failed: string[] = [];
  // Di-chunk per 100 kode: daftar barcode besar dalam satu .in() membuat
  // URL PostgREST kepanjangan dan seluruh penandaan gagal diam-diam
  // (audit upload 15 Des 2026). Scope barang/kondisi opsional dipakai
  // jalur Upload Dokumen supaya kode yang sama di barang lain tidak ikut
  // tertandai; tanpa scope perilaku lama dipertahankan persis.
  const CHUNK = 100;
  for (let i = 0; i < normalized.length; i += CHUNK) {
    const chunk = normalized.slice(i, i + CHUNK);
    try {
      let lookup = db
        .from("inventory_unit_barcodes")
        .select("barcode, status, item_id, kondisi")
        .in("barcode", chunk);
      if (scope?.itemIds && scope.itemIds.length > 0) lookup = lookup.in("item_id", scope.itemIds);
      if (scope?.kondisi && scope.kondisi.length > 0) lookup = lookup.in("kondisi", scope.kondisi);
      const { data: existing, error: lookupError } = await lookup;
      if (lookupError) throw new Error(lookupError.message);
      const statusesByCode = new Map<string, string[]>();
      for (const r of (existing ?? []) as { barcode: string; status: string }[]) {
        const arr = statusesByCode.get(r.barcode);
        if (arr) arr.push(r.status);
        else statusesByCode.set(r.barcode, [r.status]);
      }
      for (const c of chunk) {
        const statuses = statusesByCode.get(c);
        if (!statuses) unknown.push(c);
        // Pasangan AC: sudah terkirim hanya bila SEMUA baris kode itu
        // tidak lagi di_gudang (dulu baris terakhir menang).
        else if (statuses.every((st) => st !== "di_gudang")) alreadyShipped.push(c);
      }
      let update = db
        .from("inventory_unit_barcodes")
        .update({
          status: "terkirim",
          keluar_transaction_id,
          gerai_terakhir: gerai,
        })
        .eq("status", "di_gudang")
        .in("barcode", chunk);
      if (scope?.itemIds && scope.itemIds.length > 0) update = update.in("item_id", scope.itemIds);
      if (scope?.kondisi && scope.kondisi.length > 0) update = update.in("kondisi", scope.kondisi);
      const { data, error } = await update.select("barcode");
      if (error) throw new Error(error.message);
      marked.push(...((data ?? []) as { barcode: string }[]).map((r) => r.barcode));
    } catch (e) {
      // Chunk gagal dilaporkan per kode, chunk lain tetap jalan. Tanpa
      // scope (jalur lama) error diteruskan seperti sebelumnya.
      if (!scope) throw e;
      failed.push(...chunk);
    }
  }
  return { marked, unknown, alreadyShipped, failed };
}

interface TransactionDoc {
  doc_number: string;
  transaction_date: string;
  reference?: string | null;
}

async function fetchTransactionDoc(
  db: SupabaseClient,
  id: string
): Promise<TransactionDoc | null> {
  const { data, error } = await db
    .from("inventory_transactions")
    .select("doc_number, transaction_date, reference")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as TransactionDoc | null) ?? null;
}

/**
 * Detail SEMUA unit yang memakai satu barcode: barang (nama + SKU),
 * dokumen + tanggal transaksi masuk dan keluar. Tiket keluar diambil dari
 * reference transaksi keluar bila cocok pola REQ-KIRIM/REQ-... (→
 * requests.ticket_no); bila tidak bisa dipetakan, keluar_tiket null.
 * Satu barcode bisa punya >1 baris (pasangan indoor/outdoor, migrasi
 * 20261211000001) — urut dari yang paling dulu didaftarkan. Array kosong
 * bila barcode tidak ada.
 */
export async function lookupBarcodeDetails(
  db: SupabaseClient,
  code: string
): Promise<UnitBarcodeDetail[]> {
  const barcode = normalizeBarcode(code);
  if (!barcode) return [];
  const { data, error } = await db
    .from("inventory_unit_barcodes")
    .select("*, inventory_items(name, sku)")
    .eq("barcode", barcode)
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  // Toleransi bentuk: Supabase mengembalikan array; mock lama bisa
  // mengembalikan satu objek.
  const rows = (
    Array.isArray(data) ? data : data ? [data] : []
  ) as (UnitBarcode & { inventory_items: ItemJoin | ItemJoin[] | null })[];
  const out: UnitBarcodeDetail[] = [];
  for (const row of rows) {
    const item = firstOf(row.inventory_items);

    let masukDoc: TransactionDoc | null = null;
    if (row.masuk_transaction_id) {
      masukDoc = await fetchTransactionDoc(db, row.masuk_transaction_id);
    }
    let keluarDoc: TransactionDoc | null = null;
    let keluarTiket: string | null = null;
    if (row.keluar_transaction_id) {
      keluarDoc = await fetchTransactionDoc(db, row.keluar_transaction_id);
      const match = keluarDoc?.reference?.match(/REQ-KIRIM\/(REQ-[\w-]+)/);
      if (match) {
        const { data: reqData, error: reqError } = await db
          .from("requests")
          .select("ticket_no")
          .eq("request_number", match[1])
          .maybeSingle();
        if (reqError) throw new Error(reqError.message);
        keluarTiket = (reqData as { ticket_no: string } | null)?.ticket_no ?? null;
      }
    }

    out.push({
      ...row,
      item_name: item?.name ?? "",
      item_sku: item?.sku ?? "",
      masuk_doc: masukDoc?.doc_number ?? null,
      masuk_tanggal: masukDoc?.transaction_date ?? null,
      keluar_doc: keluarDoc?.doc_number ?? null,
      keluar_tanggal: keluarDoc?.transaction_date ?? null,
      keluar_tiket: keluarTiket,
    });
  }
  return out;
}

/**
 * Detail satu barcode (baris pertama dari lookupBarcodeDetails).
 * Dipertahankan untuk pemanggil lama; halaman Lacak Barcode memakai
 * lookupBarcodeDetails supaya pasangan indoor+outdoor tampil semua.
 */
export async function lookupBarcodeDetail(
  db: SupabaseClient,
  code: string
): Promise<UnitBarcodeDetail | null> {
  const details = await lookupBarcodeDetails(db, code);
  return details[0] ?? null;
}
