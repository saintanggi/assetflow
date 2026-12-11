import { supabase } from "./supabase";
import type { TransactionItemInput } from "../types/database";
import { pairAllowedNote } from "./itemPairs";
import type { ItemPairMap } from "./itemPairs";
import type { KondisiUnit, TemplateRow } from "./unitBarcodes";

/**
 * Validasi + pengelompokan template Barang Masuk, jalur posting Barang Masuk
 * yang dipakai bersama form manual (TransactionForm) dan upload template
 * (ReceivePage), serta penyimpanan barcode unit setelah posting.
 *
 * Kontrak src/lib/unitBarcodes.ts (SUDAH ADA — diverifikasi 10 Des 2026):
 * - KondisiUnit = "BARU" | "RETUR" | "UNREADY" (HURUF BESAR).
 * - TemplateRow = { line, tanggal: string ("YYYY-MM-DD"), namaSku: string,
 *   barcode: string, qty: number | null, jenisStok: string (huruf besar),
 *   gerai: string, keterangan: string, referensi?: string (nomor PO dari
 *   file HO; kosong untuk format template), tanggalDefault?: boolean
 *   (true bila tanggal kosong/tak terbaca sehingga dipakai tanggal hari ini) }.
 * - lookupBarcodes(db, codes) => Promise<Map<barcode, UnitBarcode &
 *   { item_name, item_sku }[]>>; satu barcode bisa punya >1 baris
 *   (pasangan indoor/outdoor, migrasi 20261211000001). Barcode tak
 *   dikenal tidak ada di map. Tiap baris membawa: status ("di_gudang" |
 *   "terkirim"), kondisi (KondisiUnit), item_id, item_name, gerai_terakhir.
 * - lookupItemBySkuOrName(db, key) => { id, sku, name } | null; null =
 *   tidak dikenal ATAU ambigu.
 * - saveUnitBarcodes(db, rows: { barcode, item_id, kondisi,
 *   masuk_transaction_id }[]) => { inserted, updated, skipped: string[] }
 *   dengan skipped berisi "BARCODE: alasan" per baris gagal.
 * - parseTemplateFile(file) => Promise<TemplateRow[]>
 * - downloadBarcodeTemplate() => Promise<void>; normalizeBarcode(); parsePastedBarcodes()
 */

/** Status aset per baris transaksi Barang Masuk (sama seperti JENIS_STATUS_ASET di TransactionForm). */
export const STATUS_ASET_BY_KONDISI: Record<
  KondisiUnit,
  "ASSET BARU" | "ASSET RETUR" | "UNREADY"
> = {
  BARU: "ASSET BARU",
  RETUR: "ASSET RETUR",
  UNREADY: "UNREADY",
};

export type { KondisiUnit, TemplateRow };

export interface TemplateItemRef {
  id: string;
  sku: string;
  name: string;
}

/** Satu hasil lookup barcode dari unitBarcodes.lookupBarcodes. */
export interface BarcodeLookupHit {
  barcode: string;
  status: string;
  itemName?: string | null;
  itemId?: string | null;
  kondisi?: string | null;
  gerai?: string | null;
}

/**
 * Normalisasi hasil lookupBarcodes yang bentuk wadahnya belum tentu array
 * (array / Map / Record semua diterima) dan nama field-nya ditoleransi
 * (camelCase vs snake_case). Satu nilai bisa berupa ARRAY baris
 * (lookupBarcodes kini mengembalikan Map<barcode, Row[]> karena satu
 * barcode bisa punya >1 baris pasangan) — array itu diratakan.
 */
export function asLookupHits(raw: unknown): BarcodeLookupHit[] {
  const values: unknown[] = Array.isArray(raw)
    ? raw
    : raw instanceof Map
      ? [...raw.values()]
      : raw !== null && typeof raw === "object"
        ? Object.values(raw as Record<string, unknown>)
        : [];
  const flat: unknown[] = [];
  for (const v of values) {
    if (Array.isArray(v)) flat.push(...v);
    else flat.push(v);
  }
  const hits: BarcodeLookupHit[] = [];
  for (const v of flat) {
    if (v === null || typeof v !== "object") continue;
    const r = v as Record<string, unknown>;
    const barcode = toText(r.barcode ?? r.code);
    const status = toText(r.status);
    if (!barcode || !status) continue;
    hits.push({
      barcode,
      status,
      itemName: toText(r.itemName ?? r.item_name ?? r.nama_barang ?? null) || null,
      itemId: toText(r.itemId ?? r.item_id ?? null) || null,
      kondisi: toText(r.kondisi ?? r.condition ?? null) || null,
      gerai: toText(r.gerai ?? r.gerai_terakhir ?? r.branch ?? null) || null,
    });
  }
  return hits;
}

/** Fungsi simpan barcode unit — saveUnitBarcodes dari unitBarcodes.ts dengan db sudah terikat. */
export type SaveUnitBarcodesFn = (rows: {
  barcode: string;
  item_id: string;
  kondisi: KondisiUnit;
  masuk_transaction_id: string;
}[]) => Promise<{
  inserted: number;
  updated: number;
  skipped: string[];
}>;

/** Satu baris template setelah dinormalisasi (input validasi). */
export interface TemplateInputRow {
  rowNumber: number;
  sku: string;
  itemName: string;
  jenisStok: string;
  tanggal: string;
  qty: number;
  gerai: string;
  barcode: string;
  /** Nomor referensi (mis. nomor PO dari file HO); kosong bila tidak ada. */
  referensi: string;
  /** True bila tanggal baris ini kosong/tak terbaca di file sehingga dipakai tanggal hari ini. */
  tanggalDefault: boolean;
}

export interface TemplateValidatedRow {
  rowNumber: number;
  itemId: string | null;
  itemSku: string | null;
  itemName: string | null;
  jenisStok: KondisiUnit | null;
  tanggal: string | null;
  gerai: string;
  /** Qty efektif: 1 bila baris ber-barcode, kalau tidak dari kolom Qty. */
  qty: number;
  barcode: string | null;
  referensi: string;
  ok: boolean;
  errors: string[];
  notes: string[];
}

export interface TemplateGroupItem {
  itemId: string;
  itemName: string;
  qty: number;
  barcodes: string[];
}

export interface TemplateGroup {
  key: string;
  tanggal: string;
  jenisStok: KondisiUnit;
  gerai: string;
  /** Nomor referensi kelompok (mis. nomor PO); kosong bila tidak ada. */
  referensi: string;
  items: TemplateGroupItem[];
  rowNumbers: number[];
}

export interface TemplateGroupResult {
  key: string;
  tanggal: string;
  jenisStok: KondisiUnit;
  gerai: string;
  referensi: string;
  docNumber: string | null;
  error: string | null;
  barcodeFailed: { barcode: string; reason: string }[];
}

export interface TemplateLookupDeps {
  lookupItem: (query: string) => Promise<TemplateItemRef | null>;
  lookupBarcodes: (codes: string[]) => Promise<unknown>;
  /** Map pasangan barang (itemPairs.ts); kosong = tanpa pengecualian pasangan. */
  pairs?: ItemPairMap;
}

function toText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function toNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = Number(v.replace(/[.\s]/g, "").replace(",", "."));
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/** Date -> "YYYY-MM-DD" lokal (dengan koreksi +10 mnt ala parseSheetDateOrNull: serial SheetJS bisa jatuh 23:59:56 hari sebelumnya). */
function dateToIso(d: Date): string {
  const fixed = new Date(d.getTime() + 10 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${fixed.getFullYear()}-${pad(fixed.getMonth() + 1)}-${pad(fixed.getDate())}`;
}

function isValidIsoDate(s: string): boolean {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return (
    d.getFullYear() === Number(m[1]) &&
    d.getMonth() === Number(m[2]) - 1 &&
    d.getDate() === Number(m[3])
  );
}

function normalizeJenisStok(raw: string): KondisiUnit | null {
  const s = raw.trim().toUpperCase();
  if (!s) return null;
  if (s.includes("RETUR") || s.includes("RETURN")) return "RETUR";
  if (s.includes("UNREADY")) return "UNREADY";
  if (s.includes("BARU")) return "BARU";
  return null;
}

/** TemplateRow (dari parseTemplateFile) -> bentuk yang dipakai validasi. */
export function normalizeTemplateRow(raw: TemplateRow): TemplateInputRow {
  const r = raw as unknown as Record<string, unknown>;
  const tanggalRaw = r.tanggal ?? r.date;
  const tanggal =
    tanggalRaw instanceof Date
      ? dateToIso(tanggalRaw)
      : typeof tanggalRaw === "number" && tanggalRaw > 20000 && tanggalRaw < 80000
        ? ""
        : toText(tanggalRaw);
  const lineRaw = r.line ?? r.rowNumber ?? r.row_number;
  return {
    rowNumber:
      typeof lineRaw === "number" ? lineRaw : Number.parseInt(toText(lineRaw), 10) || 0,
    sku: toText(r.namaSku ?? r.sku ?? r.itemName ?? r.item_name),
    itemName: toText(r.namaSku ?? r.itemName ?? r.item_name ?? r.name),
    jenisStok: toText(r.jenisStok ?? r.jenis_stok),
    tanggal,
    qty: toNumber(r.qty),
    gerai: toText(r.gerai ?? r.branch),
    barcode: toText(r.barcode),
    referensi: toText(r.referensi ?? ""),
    tanggalDefault: r.tanggalDefault === true,
  };
}

/**
 * Validasi tiap baris template. Dependensi lookup di-inject supaya logika ini
 * bisa diuji tanpa Supabase (ReceivePage mengoper lookupItemBySkuOrName dan
 * lookupBarcodes asli dari unitBarcodes.ts).
 *
 * Aturan per baris:
 * - tanggal harus tanggal kalender valid; jenis stok harus BARU/RETUR/UNREADY
 * - barang harus dikenal (lookupItem null = tidak dikenal/ambigu)
 * - baris ber-barcode: qty = 1; tanpa barcode: qty kolom harus > 0
 * - barcode dobel di dalam file -> error; sudah di_gudang -> error
 *   (menyebut nama barang + kondisi); terkirim -> OK + catatan "kembali"
 */
export async function validateTemplateRows(
  rows: TemplateRow[],
  deps: TemplateLookupDeps
): Promise<TemplateValidatedRow[]> {
  const inputs = rows.map(normalizeTemplateRow);
  // Satu panggilan lookup untuk semua barcode di file.
  const allBarcodes = [...new Set(inputs.map((r) => r.barcode).filter(Boolean))];
  // Satu barcode bisa punya >1 hit (pasangan indoor/outdoor) — kelompokkan.
  let hitsByCode = new Map<string, BarcodeLookupHit[]>();
  if (allBarcodes.length > 0) {
    const hits = asLookupHits(await deps.lookupBarcodes(allBarcodes));
    for (const hit of hits) {
      const list = hitsByCode.get(hit.barcode);
      if (list) list.push(hit);
      else hitsByCode.set(hit.barcode, [hit]);
    }
  }
  const pairs: ItemPairMap = deps.pairs ?? new Map();
  const seenBarcode = new Map<string, number>();
  const out: TemplateValidatedRow[] = [];
  for (const row of inputs) {
    const errors: string[] = [];
    const notes: string[] = [];
    const jenisStok = normalizeJenisStok(row.jenisStok);
    if (!row.tanggal || !isValidIsoDate(row.tanggal)) {
      errors.push("tanggal tidak valid");
    }
    if (row.tanggalDefault) {
      notes.push("tanggal kosong — dipakai tanggal hari ini");
    }
    if (!jenisStok) {
      errors.push("jenis stok harus BARU / RETUR / UNREADY");
    }
    let item: TemplateItemRef | null = null;
    const query = row.sku || row.itemName;
    if (!query) {
      errors.push("SKU / nama barang kosong");
    } else {
      try {
        item = await deps.lookupItem(query);
      } catch (err) {
        errors.push(
          `gagal mencari barang: ${err instanceof Error ? err.message : "kesalahan jaringan"}`
        );
      }
      if (!item && errors.length === 0) {
        errors.push("barang tidak dikenal/ambigu");
      }
    }
    const hasBarcode = row.barcode.length > 0;
    let qty = row.qty;
    if (hasBarcode) {
      if (Number.isFinite(row.qty) && row.qty !== 1) {
        notes.push("Qty kolom diabaikan — baris ber-barcode dihitung 1 unit");
      }
      qty = 1;
    } else if (!Number.isFinite(row.qty) || row.qty <= 0) {
      errors.push("Qty harus lebih dari 0");
      qty = 0;
    }
    let barcode: string | null = null;
    if (hasBarcode) {
      barcode = row.barcode;
      const firstRow = seenBarcode.get(barcode);
      if (firstRow !== undefined) {
        errors.push(`barcode dobel di dalam file (sudah ada di baris ${firstRow})`);
      } else {
        seenBarcode.set(barcode, row.rowNumber);
      }
      // Hit di_gudang dari barang PASANGAN (kondisi sama) diizinkan dengan
      // catatan info — bukan error; hit lain tetap ditolak seperti dulu.
      // Hit terkirim tetap "unit kembali" seperti dulu.
      for (const hit of hitsByCode.get(barcode) ?? []) {
        if (hit.status === "di_gudang") {
          const note = pairAllowedNote(
            pairs,
            hit.itemId,
            hit.itemName,
            hit.kondisi,
            item?.id ?? null,
            jenisStok
          );
          if (note) {
            if (!notes.includes(note)) notes.push(note);
          } else {
            errors.push(
              `barcode sudah di gudang (${hit.itemName ?? "barang tak dikenal"}${hit.kondisi ? `, ${hit.kondisi}` : ""})`
            );
          }
        } else if (hit.status === "terkirim") {
          notes.push(
            hit.gerai
              ? `unit kembali (dulu terkirim ke ${hit.gerai})`
              : "unit kembali (dulu terkirim)"
          );
        } else {
          errors.push(`barcode berstatus ${hit.status} — tidak bisa diterima`);
        }
      }
    }
    out.push({
      rowNumber: row.rowNumber,
      itemId: item?.id ?? null,
      itemSku: item?.sku ?? (row.sku || null),
      itemName: item?.name ?? (row.itemName || null),
      jenisStok,
      tanggal: row.tanggal && isValidIsoDate(row.tanggal) ? row.tanggal : null,
      gerai: row.gerai,
      qty,
      barcode,
      referensi: row.referensi,
      ok: errors.length === 0,
      errors,
      notes,
    });
  }
  return out;
}

/**
 * Kelompokkan baris OK per (tanggal, jenisStok, gerai, referensi) — tiap
 * kelompok = SATU transaksi Barang Masuk. Baris se-item dalam satu kelompok
 * diagregasi qty-nya; barcode dikumpulkan per item. Referensi yang berbeda
 * (mis. nomor PO berbeda di file HO) tidak digabung jadi satu transaksi.
 */
export function groupValidatedRows(rows: TemplateValidatedRow[]): TemplateGroup[] {
  const groups = new Map<string, TemplateGroup>();
  for (const row of rows) {
    if (!row.ok || !row.itemId || !row.jenisStok || !row.tanggal) continue;
    const key = `${row.tanggal}|${row.jenisStok}|${row.gerai}|${row.referensi}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        tanggal: row.tanggal,
        jenisStok: row.jenisStok,
        gerai: row.gerai,
        referensi: row.referensi,
        items: [],
        rowNumbers: [],
      };
      groups.set(key, group);
    }
    group.rowNumbers.push(row.rowNumber);
    const existing = group.items.find((i) => i.itemId === row.itemId);
    if (existing) {
      existing.qty += row.qty;
      if (row.barcode) existing.barcodes.push(row.barcode);
    } else {
      group.items.push({
        itemId: row.itemId,
        itemName: row.itemName ?? row.itemSku ?? row.itemId,
        qty: row.qty,
        barcodes: row.barcode ? [row.barcode] : [],
      });
    }
  }
  return [...groups.values()];
}

// ---------------------------------------------------------------- posting

export interface PostTransactionInput {
  idempotencyKey: string;
  type: "in" | "out" | "transfer" | "adjust";
  date: string;
  sourceLocationId: string | null;
  destLocationId: string | null;
  reference?: string | null;
  notes?: string | null;
  items: TransactionItemInput[];
  suratJalanUrl?: string | null;
  /**
   * S-12 (migrasi 20261210000009): RPC mewajibkan Foto Surat Jalan untuk
   * in/out bila requireProof tidak diisi (default true). Hanya jalur sah
   * tanpa foto yang boleh mengeset false — saat ini HANYA Gas template
   * (ReceivePage, penyimpangan desain S-2). Form manual tidak mengesetnya.
   */
  requireProof?: boolean;
}

/**
 * SATU-SATUNYA jalur posting transaksi di fitur ini — dipakai form manual
 * (TransactionForm) dan Gas template (ReceivePage). Memanggil RPC
 * post_inventory_transaction persis seperti sebelumnya; mengembalikan
 * doc_number (string). RPC TIDAK mengembalikan id transaksi.
 */
export async function postInventoryTransaction(
  input: PostTransactionInput
): Promise<string> {
  const { data, error } = await supabase.rpc("post_inventory_transaction", {
    p_idempotency_key: input.idempotencyKey,
    p_type: input.type,
    p_transaction_date: input.date,
    p_source_location_id: input.sourceLocationId,
    p_dest_location_id: input.destLocationId,
    p_reference: input.reference ?? null,
    p_notes: input.notes ?? null,
    p_items: input.items,
    p_surat_jalan_url: input.suratJalanUrl ?? null,
    p_require_proof: input.requireProof ?? true,
  });
  if (error) throw new Error(error.message);
  return String(data ?? "");
}

/**
 * RPC hanya mengembalikan doc_number — id transaksi dicari lewat doc_number
 * di inventory_transactions. Mengembalikan null bila tidak ketemu.
 */
export async function findTransactionIdByDocNumber(
  docNumber: string
): Promise<string | null> {
  if (!docNumber) return null;
  const { data, error } = await supabase
    .from("inventory_transactions")
    .select("id")
    .eq("doc_number", docNumber)
    .maybeSingle();
  if (error || !data) return null;
  return (data as { id: string }).id;
}

export interface MasukBarcodeGroup {
  itemId: string;
  barcodes: string[];
  kondisi: KondisiUnit;
}

/**
 * Simpan barcode unit untuk satu transaksi masuk. TIDAK PERNAH throw dan
 * TIDAK PERNAH menggagalkan posting stok: kegagalan dikembalikan sebagai
 * daftar failed supaya pemanggil bisa menampilkan peringatan non-blocking.
 * saveUnitBarcodes mengembalikan skipped sebagai string "BARCODE: alasan".
 */
export async function saveMasukBarcodes(
  saveFn: SaveUnitBarcodesFn,
  transactionId: string,
  groups: MasukBarcodeGroup[]
): Promise<{
  saved: number;
  failed: { barcode: string; reason: string }[];
}> {
  let saved = 0;
  const failed: { barcode: string; reason: string }[] = [];
  for (const group of groups) {
    if (group.barcodes.length === 0) continue;
    try {
      const res = await saveFn(
        group.barcodes.map((barcode) => ({
          barcode,
          item_id: group.itemId,
          kondisi: group.kondisi,
          masuk_transaction_id: transactionId,
        }))
      );
      saved += res.inserted + res.updated;
      for (const entry of res.skipped) {
        const sep = entry.indexOf(": ");
        failed.push(
          sep >= 0
            ? { barcode: entry.slice(0, sep), reason: entry.slice(sep + 2) }
            : { barcode: entry, reason: "gagal menyimpan barcode" }
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : "gagal menyimpan barcode";
      failed.push(...group.barcodes.map((barcode) => ({ barcode, reason })));
    }
  }
  return { saved, failed };
}
