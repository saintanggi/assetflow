/** Library fitur "Daftar Barcode Barang" (/persediaan/daftar-barcode). */
import type { SupabaseClient } from "@supabase/supabase-js";
import { asLookupHits, normalizeTemplateRow } from "./barangMasukTemplate";
import type { BarcodeLookupHit } from "./barangMasukTemplate";
import { fetchAllPages } from "./supabasePagination";
import { pairAllowedNote } from "./itemPairs";
import type { ItemPairMap } from "./itemPairs";
import { dedupeBarcodes } from "./unitBarcodes";
import type { TemplateRow } from "./unitBarcodes";

export interface DaftarBarcodeItem {
  id: string;
  sku: string;
  name: string;
}

export interface DaftarBarcodeBarcode {
  item_id: string;
  kondisi: string;
  status: string;
  barcode: string;
  referensi: string | null;
  gerai_terakhir: string | null;
  created_at: string;
  keluar_transaction_id: string | null;
}

export interface DaftarBarcodeBalance {
  item_id: string;
  lokasi_kode: string;
  qty: number;
}

export interface DaftarBarcodeRow {
  item_id: string;
  item_name: string;
  item_sku: string;
  kondisi: "BARU" | "RETUR";
  stok_live: number;
  di_gudang: number;
  terkirim: number;
  perlu_barcode: boolean;
  searchText: string;
}

export interface DaftarBarcodeSummary {
  total_terdaftar: number;
  total_di_gudang: number;
  total_terkirim: number;
  perlu_barcode: number;
}

export interface DaftarBarcodeUnit {
  barcode: string;
  status: string;
  gerai_terakhir: string | null;
  referensi: string | null;
  masuk_tanggal: string | null;
  keluar_tanggal: string | null;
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

type JenisStokRegistrasi = "BARU" | "RETUR" | "UNREADY" | null;

function normalizeJenisStok(raw: string): JenisStokRegistrasi {
  const s = raw.trim().toUpperCase();
  if (!s) return null;
  if (s.includes("RETUR") || s.includes("RETURN")) return "RETUR";
  if (s.includes("UNREADY")) return "UNREADY";
  if (s.includes("BARU")) return "BARU";
  return null;
}

/**
 * Satu baris per item aktif × {BARU, RETUR} (SEMUA pasangan, termasuk stok
 * 0 dan 0 barcode). stok_live dari balances dengan lokasi_kode STOK-BARU →
 * BARU, STOK-RETUR → RETUR (kode lain diabaikan). di_gudang/terkirim =
 * hitung barcodes dengan kondisi yang sama (barcode kondisi UNREADY
 * diabaikan). perlu_barcode = stok_live > 0 && di_gudang === 0. searchText
 * = lowercase gabungan nama + SKU + semua barcode + semua referensi
 * (non-null) pasangan itu. Urut: nama (locale id-ID) lalu BARU sebelum
 * RETUR.
 */
export function buildDaftarBarcodeRows(
  items: DaftarBarcodeItem[],
  barcodes: DaftarBarcodeBarcode[],
  balances: DaftarBarcodeBalance[]
): DaftarBarcodeRow[] {
  const stok = new Map<string, number>();
  for (const b of balances) {
    const code = (b.lokasi_kode ?? "").toUpperCase();
    const kondisi = code === "STOK-BARU" ? "BARU" : code === "STOK-RETUR" ? "RETUR" : null;
    if (!kondisi) continue;
    const key = `${b.item_id}|${kondisi}`;
    stok.set(key, (stok.get(key) ?? 0) + (Number(b.qty) || 0));
  }

  interface PairAgg {
    di_gudang: number;
    terkirim: number;
    codes: string[];
    refs: string[];
  }
  const agg = new Map<string, PairAgg>();
  for (const bc of barcodes) {
    if (bc.kondisi !== "BARU" && bc.kondisi !== "RETUR") continue;
    const key = `${bc.item_id}|${bc.kondisi}`;
    let a = agg.get(key);
    if (!a) {
      a = { di_gudang: 0, terkirim: 0, codes: [], refs: [] };
      agg.set(key, a);
    }
    if (bc.status === "di_gudang") a.di_gudang += 1;
    else if (bc.status === "terkirim") a.terkirim += 1;
    a.codes.push(bc.barcode);
    if (bc.referensi) a.refs.push(bc.referensi);
  }

  const rows: DaftarBarcodeRow[] = [];
  for (const item of items) {
    for (const kondisi of ["BARU", "RETUR"] as const) {
      const key = `${item.id}|${kondisi}`;
      const a = agg.get(key);
      const di_gudang = a?.di_gudang ?? 0;
      const terkirim = a?.terkirim ?? 0;
      const stok_live = stok.get(key) ?? 0;
      const searchText = [item.name, item.sku, ...(a?.codes ?? []), ...(a?.refs ?? [])]
        .join(" ")
        .toLowerCase();
      rows.push({
        item_id: item.id,
        item_name: item.name,
        item_sku: item.sku,
        kondisi,
        stok_live,
        di_gudang,
        terkirim,
        perlu_barcode: stok_live > 0 && di_gudang === 0,
        searchText,
      });
    }
  }
  rows.sort(
    (x, y) =>
      x.item_name.localeCompare(y.item_name, "id-ID") ||
      (x.kondisi === "BARU" ? 0 : 1) - (y.kondisi === "BARU" ? 0 : 1)
  );
  return rows;
}

export function summarizeDaftarBarcode(rows: DaftarBarcodeRow[]): DaftarBarcodeSummary {
  let total_di_gudang = 0;
  let total_terkirim = 0;
  let perlu_barcode = 0;
  for (const r of rows) {
    total_di_gudang += r.di_gudang;
    total_terkirim += r.terkirim;
    if (r.perlu_barcode) perlu_barcode += 1;
  }
  return {
    total_terdaftar: total_di_gudang + total_terkirim,
    total_di_gudang,
    total_terkirim,
    perlu_barcode,
  };
}

export function filterDaftarBarcodeRows(
  rows: DaftarBarcodeRow[],
  opts: {
    query: string;
    kondisi: "SEMUA" | "BARU" | "RETUR";
    status: "SEMUA" | "PERLU_BARCODE" | "DI_GUDANG" | "TERKIRIM";
  }
): DaftarBarcodeRow[] {
  const q = opts.query.trim().toLowerCase();
  return rows.filter((r) => {
    if (q && !r.searchText.includes(q)) return false;
    if (opts.kondisi !== "SEMUA" && r.kondisi !== opts.kondisi) return false;
    if (opts.status === "PERLU_BARCODE" && !r.perlu_barcode) return false;
    if (opts.status === "DI_GUDANG" && r.di_gudang <= 0) return false;
    if (opts.status === "TERKIRIM" && r.terkirim <= 0) return false;
    return true;
  });
}

export function paginateRows<T>(
  rows: T[],
  page: number,
  pageSize: number
): { pageRows: T[]; totalPages: number; total: number } {
  const total = rows.length;
  const size = Math.max(1, Math.floor(pageSize) || 1);
  const totalPages = Math.max(1, Math.ceil(total / size));
  const safePage = Math.min(Math.max(1, Math.floor(page) || 1), totalPages);
  const start = (safePage - 1) * size;
  return { pageRows: rows.slice(start, start + size), totalPages, total };
}

export function slicePairUnits(
  units: DaftarBarcodeUnit[],
  limit = 100
): { shown: DaftarBarcodeUnit[]; remaining: number } {
  const shown = units.slice(0, limit);
  return { shown, remaining: Math.max(0, units.length - shown.length) };
}

/** Satu pemilik barcode yang sudah terdaftar (satu baris lookup). */
export interface TambahBarcodeOwner {
  item_id: string;
  item_name: string;
  kondisi: string;
  status: string;
}

export interface TambahBarcodeValidation {
  valid: string[];
  rejected: { code: string; reason: string }[];
  /** Barcode yang lolos karena pengecualian pasangan — info, bukan error. */
  pairNotes: { code: string; note: string }[];
  overStockWarning: boolean;
}

/**
 * Validasi modal Tambah Barcode untuk satu pasangan (itemId, kondisi).
 * Barcode yang sudah terdaftar di barang PASANGAN dengan kondisi yang sama
 * DIIZINKAN (pairNotes menyebut barang pasangannya); pemilik lain tetap
 * ditolak dengan pesan lama yang menyebut pemiliknya. Bila satu barcode
 * punya >1 pemilik (pasangan + pemilik lain), penolakan menang.
 */
export function validateTambahBarcode(input: {
  codes: string[];
  existingByCode: Map<string, TambahBarcodeOwner[]>;
  itemId: string;
  kondisi: string;
  /** Map pasangan barang (itemPairs.ts); kosong = tanpa pengecualian. */
  pairs?: ItemPairMap;
  stokLive: number;
  diGudangSaatIni: number;
}): TambahBarcodeValidation {
  const codes = dedupeBarcodes(input.codes);
  const pairs: ItemPairMap = input.pairs ?? new Map();
  const valid: string[] = [];
  const rejected: { code: string; reason: string }[] = [];
  const pairNotes: { code: string; note: string }[] = [];
  for (const code of codes) {
    const owners = input.existingByCode.get(code) ?? [];
    // Pemilik yang memblokir = semua pemilik yang BUKAN pengecualian pasangan.
    const blocking = owners.filter(
      (o) =>
        pairAllowedNote(pairs, o.item_id, o.item_name, o.kondisi, input.itemId, input.kondisi) ===
        null
    );
    if (blocking.length > 0) {
      const o = blocking[0];
      rejected.push({
        code,
        reason: `sudah terdaftar di ${o.item_name} (${o.kondisi}, ${
          o.status === "di_gudang" ? "di gudang" : "terkirim"
        })`,
      });
    } else if (owners.length > 0) {
      valid.push(code);
      const note = pairAllowedNote(
        pairs,
        owners[0].item_id,
        owners[0].item_name,
        owners[0].kondisi,
        input.itemId,
        input.kondisi
      );
      if (note) pairNotes.push({ code, note });
    } else {
      valid.push(code);
    }
  }
  return {
    valid,
    rejected,
    pairNotes,
    overStockWarning: input.diGudangSaatIni + valid.length > input.stokLive,
  };
}

export interface RegistrasiTemplateRow {
  rowNumber: number;
  itemId: string | null;
  itemSku: string | null;
  itemName: string | null;
  kondisi: "BARU" | "RETUR" | null;
  barcode: string | null;
  referensi: string | null;
  ok: boolean;
  errors: string[];
  notes: string[];
}

/**
 * Validasi template untuk REGISTRASI saja (tidak ada transaksi/stok).
 * Mencerminkan validateTemplateRows dari barangMasukTemplate.ts KECUALI:
 * jenis stok hanya BARU/RETUR (UNREADY ditolak); barcode wajib ada; hit
 * terkirim DITOLAK (bukan catatan "unit kembali"); referensi diambil dari
 * raw.referensi ATAU raw.keterangan (normalizeTemplateRow membuang
 * keterangan).
 */
export async function validateRegistrasiTemplateRows(
  rows: TemplateRow[],
  deps: {
    lookupItem: (q: string) => Promise<{ id: string; sku: string; name: string } | null>;
    lookupBarcodes: (codes: string[]) => Promise<unknown>;
    /** Map pasangan barang (itemPairs.ts); kosong = tanpa pengecualian. */
    pairs?: ItemPairMap;
  }
): Promise<RegistrasiTemplateRow[]> {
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
  const out: RegistrasiTemplateRow[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const row = inputs[i];
    const raw = rows[i];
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
      errors.push("jenis stok harus BARU / RETUR");
    } else if (jenisStok === "UNREADY") {
      errors.push("jenis stok UNREADY tidak didaftarkan di halaman ini");
    }
    let item: { id: string; sku: string; name: string } | null = null;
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
    const kondisi: "BARU" | "RETUR" | null =
      jenisStok === "BARU" || jenisStok === "RETUR" ? jenisStok : null;
    // normalizeTemplateRow MEMBUANG keterangan — baca langsung dari raw.
    // Baris HO: referensi terisi, keterangan kosong; baris template
    // aplikasi: referensi kosong, keterangan terisi. Nilai "RETUR" murni
    // sudah dikosongkan parser menjadi "" jadi tidak jadi referensi.
    const referensiRaw = ((raw.referensi ?? "") || (raw.keterangan ?? "")).trim();
    const referensi = referensiRaw ? referensiRaw : null;
    let barcode: string | null = null;
    if (!row.barcode) {
      errors.push("tidak ada barcode — tidak ada yang didaftarkan");
    } else {
      barcode = row.barcode;
      const firstRow = seenBarcode.get(barcode);
      if (firstRow !== undefined) {
        errors.push(`barcode dobel di dalam file (sudah ada di baris ${firstRow})`);
      } else {
        seenBarcode.set(barcode, row.rowNumber);
      }
      const hitList = hitsByCode.get(barcode) ?? [];
      // Hit dari barang PASANGAN (kondisi sama) diizinkan dengan catatan
      // info — bukan error; hit lain tetap ditolak seperti dulu (di_gudang
      // maupun terkirim). Bila satu barcode punya hit pasangan DAN hit
      // pemblokir, penolakan menang.
      for (const hit of hitList) {
        const note = pairAllowedNote(
          pairs,
          hit.itemId,
          hit.itemName,
          hit.kondisi,
          item?.id ?? null,
          kondisi
        );
        if (note) {
          if (!notes.includes(note)) notes.push(note);
          continue;
        }
        if (hit.status === "di_gudang") {
          errors.push(
            `barcode sudah di gudang (${hit.itemName ?? "barang tak dikenal"}${
              hit.kondisi ? `, ${hit.kondisi}` : ""
            })`
          );
        } else if (hit.status === "terkirim") {
          errors.push(
            hit.gerai
              ? `barcode sudah terdaftar (terkirim ke ${hit.gerai})`
              : "barcode sudah terdaftar (dulu terkirim)"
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
      kondisi,
      barcode,
      referensi,
      ok: errors.length === 0,
      errors,
      notes,
    });
  }
  return out;
}

export async function loadDaftarBarcodeData(db: SupabaseClient): Promise<{
  items: DaftarBarcodeItem[];
  barcodes: DaftarBarcodeBarcode[];
  balances: DaftarBarcodeBalance[];
}> {
  const [items, barcodes, balancesRaw, locRes] = await Promise.all([
    fetchAllPages<DaftarBarcodeItem>((from, to) =>
      db
        .from("inventory_items")
        .select("id, sku, name")
        .eq("is_active", true)
        .order("name")
        .range(from, to)
    ),
    fetchAllPages<DaftarBarcodeBarcode>((from, to) =>
      db
        .from("inventory_unit_barcodes")
        .select(
          "barcode, item_id, kondisi, status, referensi, gerai_terakhir, created_at, keluar_transaction_id"
        )
        .order("created_at")
        .range(from, to)
    ),
    fetchAllPages<{ item_id: string; location_id: string; qty: number | string }>((from, to) =>
      db.from("inventory_balances").select("item_id, location_id, qty").range(from, to)
    ),
    db.from("locations").select("id, code"),
  ]);
  if (locRes.error) throw new Error(locRes.error.message);
  const locCode = new Map<string, string>();
  for (const l of (locRes.data ?? []) as { id: string; code: string | null }[]) {
    locCode.set(l.id, (l.code ?? "").toUpperCase());
  }
  const balances: DaftarBarcodeBalance[] = balancesRaw.map((b) => ({
    item_id: b.item_id,
    lokasi_kode: locCode.get(b.location_id) ?? "",
    qty: Number(b.qty) || 0,
  }));
  return { items, barcodes, balances };
}

interface PairUnitRow {
  barcode: string;
  item_id: string;
  kondisi: string;
  status: string;
  referensi: string | null;
  gerai_terakhir: string | null;
  created_at: string;
  keluar_transaction_id: string | null;
}

export async function fetchPairUnits(
  db: SupabaseClient,
  itemId: string,
  kondisi: "BARU" | "RETUR"
): Promise<DaftarBarcodeUnit[]> {
  // Tanpa limit: pasangan bisa berisi ratusan barcode (live: maks 387) dan
  // halaman menampilkan "dan N nomor lagi" dari panjang hasil ini — limit
  // 101 dulu membuat N salah untuk pasangan >101 unit (387 → "dan 1 lagi",
  // seharusnya "dan 287 lagi"). Satu pasangan tetap jauh lebih kecil
  // daripada memuat seluruh tabel barcode saat halaman dibuka.
  const { data, error } = await db
    .from("inventory_unit_barcodes")
    .select(
      "barcode, item_id, kondisi, status, referensi, gerai_terakhir, created_at, keluar_transaction_id"
    )
    .eq("item_id", itemId)
    .eq("kondisi", kondisi)
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  const rows = ((data ?? []) as PairUnitRow[]).sort((a, b) =>
    (a.created_at ?? "").localeCompare(b.created_at ?? "")
  );
  const keluarIds = [
    ...new Set(
      rows
        .map((r) => r.keluar_transaction_id)
        .filter((x): x is string => typeof x === "string" && x.length > 0)
    ),
  ];
  const keluarTanggal = new Map<string, string>();
  if (keluarIds.length > 0) {
    const { data: txData, error: txError } = await db
      .from("inventory_transactions")
      .select("id, transaction_date")
      .in("id", keluarIds);
    if (txError) throw new Error(txError.message);
    for (const tx of (txData ?? []) as { id: string; transaction_date: string }[]) {
      keluarTanggal.set(tx.id, tx.transaction_date);
    }
  }
  return rows.map((r) => ({
    barcode: r.barcode,
    status: r.status,
    gerai_terakhir: r.gerai_terakhir ?? null,
    referensi: r.referensi ?? null,
    masuk_tanggal: r.created_at ? r.created_at.slice(0, 10) : null,
    keluar_tanggal: r.keluar_transaction_id
      ? (keluarTanggal.get(r.keluar_transaction_id) ?? null)
      : null,
  }));
}
