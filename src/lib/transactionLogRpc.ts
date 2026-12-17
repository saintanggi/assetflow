/**
 * Log Transaksi via SATU RPC read-only `public.get_transaction_log`.
 *
 * Halaman Log Transaksi dulunya memuat SELURUH inventory_ledger + fan-out
 * ~20 round-trip sebelum tabel muncul. Sekarang satu panggilan RPC dengan
 * filter + paginasi server-side; dialog detail mengambil baris satu
 * transaksi lewat query kecil terpisah (fetchTransactionDetailRows).
 *
 * Kontrak RPC (FINAL): supabase.rpc("get_transaction_log", {
 *   p_date_from, p_date_to, p_jenis, p_jenis_stok, p_search,
 *   p_page, p_page_size, p_export }) → JSONB { rows, total_count,
 *   total_in, total_out }. Setiap row membawa SEMUA field LogRow dengan
 * nama yang sama persis; qtyChange/qtyAfter bisa datang sebagai string
 * numerik dari JSON sehingga dikoersi dengan Number().
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { chunkArray, fetchAllPages } from "./supabasePagination";

export interface LogRow {
  id: string;
  transactionId: string;
  itemId: string;
  qtyChange: number;
  qtyAfter: number;
  createdAt: string;
  txnDate: string;
  docNumber: string;
  txnType: string;
  reference: string;
  ticket: string;
  notes: string;
  sku: string;
  barcode: string;
  itemName: string;
  resi: string;
  gerai: string;
  suratJalanUrl: string;
  location: string;
  locationCode: string;
  jenisStokLabel: string;
  /** Status Asset efektif: dari transaksi (setelah koreksi) atau request. */
  statusAset: string;
  /** Status Asset yang tercatat di baris permintaan (fallback). */
  requestStatusAset: string;
  /** true bila baris ini bagian dari koreksi jenis stok admin. */
  corrected: boolean;
  userName: string;
}

export type JenisFilter = "" | "in" | "out";
export type JenisStokFilter = "" | "baru" | "retur" | "unready";

export interface TransactionLogFilters {
  dateFrom: string;
  dateTo: string;
  jenis: JenisFilter;
  jenisStok: JenisStokFilter;
  search: string;
}

/** Klasifikasi jenis stok (Baru / Retur / Unready) dari kode lokasi. */
export function classifyJenisStok(code: string): { label: string; variant: "success" | "warning" | "destructive" } | null {
  const c = (code ?? "").toUpperCase();
  if (c.includes("RETUR")) return { label: "Retur", variant: "warning" };
  if (c.includes("UNREADY")) return { label: "Unready", variant: "destructive" };
  if (c.includes("BARU")) return { label: "Baru", variant: "success" };
  return null;
}

/**
 * Nilai tampil kolom "No Resi / No SJ" Log Transaksi.
 *
 * Resi pengiriman tampil apa adanya. Transaksi manual Barang Masuk/Keluar
 * tidak punya resi — No SJ/PO yang diinput di kolom Referensi
 * (inventory_transactions.reference) yang ditampilkan, supaya enak dicari
 * tanpa membuka detail. Reference internal sistem (REQ-KIRIM/… dari upload
 * pengiriman, KOREKSI-ADMIN/… dari koreksi jenis stok) TIDAK boleh bocor
 * ke kolom ini.
 */
export function displayResi(row: {
  resi?: string | null;
  reference?: string | null;
}): string {
  const resi = (row.resi ?? "").trim();
  if (resi) return resi;
  const reference = (row.reference ?? "").trim();
  if (!reference) return "";
  if (/^(REQ-KIRIM|KOREKSI-ADMIN)\//i.test(reference)) return "";
  return reference;
}

/** Bangun argumen RPC dari state filter halaman (halaman 1-based). */
export function buildTransactionLogRpcArgs(
  filters: TransactionLogFilters,
  page: number,
  pageSize: number,
  exportMode = false
) {
  return {
    p_date_from: filters.dateFrom || null,
    p_date_to: filters.dateTo || null,
    p_jenis: filters.jenis,
    p_jenis_stok: filters.jenisStok,
    p_search: filters.search,
    p_page: page,
    p_page_size: pageSize,
    p_export: exportMode,
  };
}

const asString = (v: unknown): string =>
  typeof v === "string" ? v : v == null ? "" : String(v);

/** Petakan satu row JSON RPC → LogRow (nama field sama persis). */
export function mapTransactionLogRpcRow(row: Record<string, unknown>): LogRow {
  return {
    id: asString(row.id),
    transactionId: asString(row.transactionId),
    itemId: asString(row.itemId),
    qtyChange: Number(row.qtyChange ?? 0),
    qtyAfter: Number(row.qtyAfter ?? 0),
    createdAt: asString(row.createdAt),
    txnDate: asString(row.txnDate),
    docNumber: asString(row.docNumber),
    txnType: asString(row.txnType),
    reference: asString(row.reference),
    ticket: asString(row.ticket),
    notes: asString(row.notes),
    sku: asString(row.sku),
    barcode: asString(row.barcode),
    itemName: asString(row.itemName),
    resi: asString(row.resi),
    gerai: asString(row.gerai),
    suratJalanUrl: asString(row.suratJalanUrl),
    location: asString(row.location),
    locationCode: asString(row.locationCode),
    jenisStokLabel: asString(row.jenisStokLabel),
    statusAset: asString(row.statusAset),
    requestStatusAset: asString(row.requestStatusAset),
    corrected: row.corrected === true,
    userName: asString(row.userName),
  };
}

export interface TransactionLogResult {
  rows: LogRow[];
  totalCount: number;
  totalIn: number;
  totalOut: number;
  /**
   * S-20 (migrasi 20261210000009): true bila export terpotong di batas
   * TRANSACTION_LOG_EXPORT_LIMIT — totalCount tetap menghitung SEMUA baris
   * yang cocok, jadi halaman bisa memperingatkan pengguna.
   */
  exportTruncated: boolean;
}

/** Batas baris export Log Transaksi di server (RPC get_transaction_log). */
export const TRANSACTION_LOG_EXPORT_LIMIT = 50_000;

/**
 * SATU panggilan RPC untuk satu halaman (atau seluruh hasil bila
 * exportMode=true — paginasi diabaikan server, maks 50.000 baris).
 * totalCount/totalIn/totalOut dihitung server atas SEMUA baris yang cocok,
 * bukan cuma halaman aktif. Bila exportMode dan total melebihi batas,
 * exportTruncated=true (S-20) — pemanggil WAJIB memperingatkan pengguna.
 */
export async function fetchTransactionLog(
  client: SupabaseClient,
  filters: TransactionLogFilters,
  page: number,
  pageSize: number,
  exportMode = false
): Promise<TransactionLogResult> {
  const { data, error } = await client.rpc(
    "get_transaction_log",
    buildTransactionLogRpcArgs(filters, page, pageSize, exportMode)
  );
  if (error) throw new Error(error.message);
  const payload = (data ?? {}) as {
    rows?: unknown;
    total_count?: unknown;
    total_in?: unknown;
    total_out?: unknown;
    export_truncated?: unknown;
  };
  const rawRows = Array.isArray(payload.rows) ? payload.rows : [];
  return {
    rows: rawRows.map((r) => mapTransactionLogRpcRow(r as Record<string, unknown>)),
    totalCount: Number(payload.total_count ?? 0),
    totalIn: Number(payload.total_in ?? 0),
    totalOut: Number(payload.total_out ?? 0),
    exportTruncated: payload.export_truncated === true,
  };
}

/* ------------------------------------------------------------------ */
/* Detail satu transaksi (dialog klik baris) — query kecil terpisah.   */
/* JANGAN andalkan `rows` halaman aktif: transaksi bisa punya baris di   */
/* luar halaman. Memakai join yang sama seperti load() lama +           */
/* enrichment kecil, lalu pemetaan yang sama seperti di bawah.          */
/* ------------------------------------------------------------------ */

interface LedgerRowRaw {
  id: string;
  item_id: string;
  qty_change: number | string;
  qty_after: number | string;
  created_at: string;
  transaction_id: string;
  inventory_transactions:
    | { doc_number: string; transaction_date: string; type: string; reference: string | null; notes: string | null; created_by: string | null; surat_jalan_url: string | null }
    | { doc_number: string; transaction_date: string; type: string; reference: string | null; notes: string | null; created_by: string | null; surat_jalan_url: string | null }[];
  inventory_items:
    | { sku: string; name: string; barcode: string | null }
    | { sku: string; name: string; barcode: string | null }[];
  locations:
    | { code: string; name: string; warehouses: { name: string }[] | null }
    | { code: string; name: string; warehouses: { name: string }[] | null }[];
}

interface Enrichment {
  itemDetail: Map<string, { resi: string; gerai: string; statusAset: string }>;
  ticketMap: Map<string, string>;
  requestItemStatus: Map<string, string>;
  userMap: Map<string, string>;
}

const first = <T,>(v: T | T[] | null | undefined): T | null =>
  (Array.isArray(v) ? v[0] : v) ?? null;

/** Pemetaan satu baris ledger mentah → LogRow (dipakai dialog detail). */
export function mapLedgerRowToLogRow(r: LedgerRowRaw, ctx: Enrichment): LogRow {
  const tx = first(r.inventory_transactions);
  const it = first(r.inventory_items);
  const loc = first(r.locations);
  const itemId = r.item_id ?? "";
  const det =
    ctx.itemDetail.get(`${r.transaction_id}|${itemId}`) ?? {
      resi: "",
      gerai: "",
      statusAset: "",
    };
  const m = tx?.reference?.match(/REQ-KIRIM\/(REQ-[\w-]+)/);
  const ticket = m ? ctx.ticketMap.get(m[1]) ?? m[1] : "";
  const requestStatus = m ? ctx.requestItemStatus.get(`${m[1]}|${itemId}`) ?? "" : "";
  const statusAset = det.statusAset || requestStatus || "";
  const locationCode = loc?.code ?? "";
  const jenisInfo = classifyJenisStok(locationCode);
  return {
    id: r.id,
    transactionId: r.transaction_id,
    itemId: r.item_id,
    qtyChange: Number(r.qty_change),
    qtyAfter: Number(r.qty_after),
    createdAt: r.created_at,
    txnDate: tx?.transaction_date ?? r.created_at.slice(0, 10),
    docNumber: tx?.doc_number ?? "",
    txnType: tx?.type ?? "",
    reference: tx?.reference ?? "",
    ticket,
    notes: tx?.notes ?? "",
    sku: it?.sku ?? "",
    barcode: it?.barcode ?? "",
    itemName: it?.name ?? "",
    resi: det.resi,
    gerai: det.gerai,
    suratJalanUrl: tx?.surat_jalan_url ?? "",
    location: loc ? `${loc.warehouses?.[0]?.name ?? ""} — ${loc.name}`.replace(/^ — /, "") : "",
    locationCode,
    jenisStokLabel: jenisInfo?.label ?? "",
    statusAset,
    requestStatusAset: requestStatus ?? "",
    corrected:
      (tx?.reference ?? "").startsWith("KOREKSI-ADMIN/") ||
      /koreksi jenis stok/i.test(tx?.notes ?? ""),
    userName: tx?.created_by ? ctx.userMap.get(tx.created_by) ?? tx.created_by.slice(0, 8) : "—",
  };
}

/**
 * Ambil SEMUA baris ledger untuk satu transactionId, lengkap dengan
 * resi/gerai/status asset, tiket, dan nama user — dipakai dialog detail.
 */
export async function fetchTransactionDetailRows(
  client: SupabaseClient,
  transactionId: string
): Promise<LogRow[]> {
  const raw = await fetchAllPages<LedgerRowRaw>((from, to) =>
    client
      .from("inventory_ledger")
      .select(
        "id, item_id, qty_change, qty_after, created_at, transaction_id, " +
          "inventory_transactions!inner(doc_number, transaction_date, type, reference, notes, created_by, surat_jalan_url), " +
          "inventory_items!inner(sku, name, barcode), " +
          "locations!inner(code, name, warehouses(name))"
      )
      .eq("transaction_id", transactionId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to)
  );
  if (raw.length === 0) return [];

  const reqNums = [...new Set(
    raw.map((r) => {
      const tx = first(r.inventory_transactions);
      const m = tx?.reference?.match(/REQ-KIRIM\/(REQ-[\w-]+)/);
      return m ? m[1] : null;
    }).filter(Boolean) as string[]
  )];
  const userIds = [...new Set(
    raw.map((r) => first(r.inventory_transactions)?.created_by).filter(Boolean) as string[]
  )];

  // Resi, gerai, dan status asset per baris transaksi.
  const itemDetail = new Map<string, { resi: string; gerai: string; statusAset: string }>();
  for (const batch of chunkArray([transactionId], 100)) {
    const tis = await fetchAllPages<{
      transaction_id: string;
      item_id: string;
      resi: string | null;
      gerai: string | null;
      status_aset: string | null;
    }>((from, to) =>
      client
        .from("inventory_transaction_items")
        .select("transaction_id, item_id, resi, gerai, status_aset")
        .in("transaction_id", batch)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const t of tis) {
      itemDetail.set(`${t.transaction_id}|${t.item_id}`, {
        resi: t.resi ?? "",
        gerai: t.gerai ?? "",
        statusAset: t.status_aset ?? "",
      });
    }
  }

  // Tiket + status asset permintaan (fallback bila transaksi tidak punya).
  const ticketMap = new Map<string, string>();
  const requestItemStatus = new Map<string, string>();
  for (const batch of chunkArray(reqNums, 100)) {
    const reqs = await fetchAllPages<{
      request_number: string;
      ticket_no: string;
      request_items: { item_id: string; status_aset: string | null }[] | null;
    }>((from, to) =>
      client
        .from("requests")
        .select("request_number, ticket_no, request_items(item_id, status_aset)")
        .in("request_number", batch)
        .order("id", { ascending: true })
        .range(from, to)
    );
    for (const q of reqs) {
      ticketMap.set(q.request_number, q.ticket_no);
      for (const ri of q.request_items ?? []) {
        if (ri.status_aset)
          requestItemStatus.set(`${q.request_number}|${ri.item_id}`, ri.status_aset);
      }
    }
  }

  // Nama user (profiles + fallback user_accounts).
  const userMap = new Map<string, string>();
  for (const batch of chunkArray(userIds, 100)) {
    const { data: profs } = await client
      .from("profiles")
      .select("id, full_name")
      .in("id", batch);
    for (const p of (profs ?? []) as { id: string; full_name: string | null }[])
      if (p.full_name) userMap.set(p.id, p.full_name);
    const { data: uas } = await client
      .from("user_accounts")
      .select("auth_user_id, display_name")
      .in("auth_user_id", batch);
    for (const ua of (uas ?? []) as { auth_user_id: string | null; display_name: string }[])
      if (ua.auth_user_id && ua.display_name) userMap.set(ua.auth_user_id, ua.display_name);
  }

  const ctx: Enrichment = { itemDetail, ticketMap, requestItemStatus, userMap };
  return raw.map((r) => mapLedgerRowToLogRow(r, ctx));
}
