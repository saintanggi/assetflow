/**
 * Paginasi/agregat server-side via RPC read-only (migrasi
 * 20261210000003_pagination_aggregates.sql) — pengganti pola fetchAllPages
 * (K-4). Setiap fetch melempar bila RPC gagal (mis. migrasi belum diterapkan
 * di Supabase live); halaman pemanggil menangkap error itu dan memakai
 * loader legacy sebagai fallback, sehingga aplikasi tetap jalan sebelum
 * dan sesudah migrasi diterapkan.
 *
 * Kontrak RPC: semua mengembalikan JSONB { rows, total_count, ... }.
 * Angka dari JSONB bisa datang sebagai string numerik, jadi dikoersi
 * dengan Number() — sama seperti transactionLogRpc.ts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

const asString = (v: unknown): string =>
  typeof v === "string" ? v : v == null ? "" : String(v);

const asNumber = (v: unknown): number => Number(v ?? 0);

const asNullableString = (v: unknown): string | null =>
  v == null ? null : typeof v === "string" ? v : String(v);

const asNullableNumber = (v: unknown): number | null =>
  v == null ? null : Number(v);

interface RpcPayload {
  rows?: unknown;
  total_count?: unknown;
}

async function callRpc(
  client: SupabaseClient,
  fn: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { data, error } = await client.rpc(fn, args);
  if (error) throw new Error(error.message);
  return (data ?? {}) as Record<string, unknown>;
}

function payloadRows(payload: Record<string, unknown>): Record<string, unknown>[] {
  const raw = payload.rows;
  return Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
}

/* ------------------------------------------------------------------ */
/* Dashboard — get_dashboard_stats()                                   */
/* ------------------------------------------------------------------ */

export interface DashboardTx14Point {
  date: string;
  count: number;
}

export interface DashboardStatusSlice {
  status: string;
  count: number;
}

export interface DashboardRecentTx {
  id: string;
  docNumber: string;
  type: string;
  createdAt: string;
}

export interface DashboardLocationStock {
  code: string;
  name: string;
  qty: number;
}

export interface DashboardStats {
  totalStock: number;
  totalSku: number;
  totalValue: number;
  lowStockCount: number;
  reviewCount: number;
  activeCount: number;
  pendingCount: number;
  inboundToday: number;
  outboundToday: number;
  tx14: DashboardTx14Point[];
  byStatus: DashboardStatusSlice[];
  recent: DashboardRecentTx[];
  locStock: DashboardLocationStock[];
}

export async function fetchDashboardStats(
  client: SupabaseClient
): Promise<DashboardStats> {
  const p = await callRpc(client, "get_dashboard_stats", {});
  return {
    totalStock: asNumber(p.total_stock),
    totalSku: asNumber(p.total_sku),
    totalValue: asNumber(p.total_value),
    lowStockCount: asNumber(p.low_stock_count),
    reviewCount: asNumber(p.review_count),
    activeCount: asNumber(p.active_count),
    pendingCount: asNumber(p.pending_count),
    inboundToday: asNumber(p.inbound_today),
    outboundToday: asNumber(p.outbound_today),
    tx14: ((p.tx14 as unknown[]) ?? []).map((x) => {
      const r = x as Record<string, unknown>;
      return { date: asString(r.date), count: asNumber(r.count) };
    }),
    byStatus: ((p.by_status as unknown[]) ?? []).map((x) => {
      const r = x as Record<string, unknown>;
      return { status: asString(r.status), count: asNumber(r.count) };
    }),
    recent: ((p.recent as unknown[]) ?? []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        id: asString(r.id),
        docNumber: asString(r.doc_number),
        type: asString(r.type),
        createdAt: asString(r.created_at),
      };
    }),
    locStock: ((p.loc_stock as unknown[]) ?? []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        code: asString(r.code),
        name: asString(r.name),
        qty: asNumber(r.qty),
      };
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Gudang Digital — get_gudang_digital_stats()                         */
/* ------------------------------------------------------------------ */

export interface GudangCriticalItem {
  id: string;
  name: string;
  stock: number;
  buffer: number;
}

export interface GudangDigitalStats {
  totalBaru: number;
  totalRetur: number;
  totalUnready: number;
  totalStock: number;
  activeItems: number;
  criticalCount: number;
  criticalTop: GudangCriticalItem[];
  pendingItems: number;
  pendingTickets: number;
  inboundMonth: number;
  outboundMonth: number;
  ticketsDoneMonth: number;
}

export async function fetchGudangDigitalStats(
  client: SupabaseClient
): Promise<GudangDigitalStats> {
  const p = await callRpc(client, "get_gudang_digital_stats", {});
  return {
    totalBaru: asNumber(p.total_baru),
    totalRetur: asNumber(p.total_retur),
    totalUnready: asNumber(p.total_unready),
    totalStock: asNumber(p.total_stock),
    activeItems: asNumber(p.active_items),
    criticalCount: asNumber(p.critical_count),
    criticalTop: ((p.critical_top as unknown[]) ?? []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        id: asString(r.id),
        name: asString(r.name),
        stock: asNumber(r.stock),
        buffer: asNumber(r.buffer),
      };
    }),
    pendingItems: asNumber(p.pending_items),
    pendingTickets: asNumber(p.pending_tickets),
    inboundMonth: asNumber(p.inbound_month),
    outboundMonth: asNumber(p.outbound_month),
    ticketsDoneMonth: asNumber(p.tickets_done_month),
  };
}

/* ------------------------------------------------------------------ */
/* Master — get_inventory_items_page()                                 */
/* ------------------------------------------------------------------ */

export interface InventoryPageRow {
  id: string;
  sku: string;
  name: string;
  categoryId: string | null;
  brand: string | null;
  model: string | null;
  unitId: string | null;
  barcode: string | null;
  minStock: number | null;
  safetyStock: number;
  locationId: string | null;
  supplierId: string | null;
  purchasePrice: number | null;
  isActive: boolean;
  photoUrl: string | null;
  createdAt: string;
  updatedAt: string;
  categoryCode: string | null;
  categoryName: string | null;
  unitCode: string | null;
  unitName: string | null;
  totalStock: number;
  stockBaru: number;
  stockRetur: number;
  openingBaru: number;
  openingRetur: number;
  stockStatus: string;
}

export interface InventoryPageResult {
  rows: InventoryPageRow[];
  totalCount: number;
}

export function mapInventoryPageRow(
  row: Record<string, unknown>
): InventoryPageRow {
  return {
    id: asString(row.id),
    sku: asString(row.sku),
    name: asString(row.name),
    categoryId: asNullableString(row.category_id),
    brand: asNullableString(row.brand),
    model: asNullableString(row.model),
    unitId: asNullableString(row.unit_id),
    barcode: asNullableString(row.barcode),
    minStock: asNullableNumber(row.min_stock),
    safetyStock: asNumber(row.safety_stock),
    locationId: asNullableString(row.location_id),
    supplierId: asNullableString(row.supplier_id),
    purchasePrice: asNullableNumber(row.purchase_price),
    isActive: row.is_active === true,
    photoUrl: asNullableString(row.photo_url),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    categoryCode: asNullableString(row.category_code),
    categoryName: asNullableString(row.category_name),
    unitCode: asNullableString(row.unit_code),
    unitName: asNullableString(row.unit_name),
    totalStock: asNumber(row.total_stock),
    stockBaru: asNumber(row.stock_baru),
    stockRetur: asNumber(row.stock_retur),
    openingBaru: asNumber(row.opening_baru),
    openingRetur: asNumber(row.opening_retur),
    stockStatus: asString(row.stock_status),
  };
}

export async function fetchInventoryItemsPage(
  client: SupabaseClient,
  search: string,
  onlyNoPhoto: boolean,
  page: number,
  pageSize: number
): Promise<InventoryPageResult> {
  const p = await callRpc(client, "get_inventory_items_page", {
    p_search: search,
    p_only_no_photo: onlyNoPhoto,
    p_page: page,
    p_page_size: pageSize,
  });
  return {
    rows: payloadRows(p).map(mapInventoryPageRow),
    totalCount: asNumber((p as RpcPayload).total_count),
  };
}

/* ------------------------------------------------------------------ */
/* Permintaan — get_requests_page()                                    */
/* ------------------------------------------------------------------ */

export interface RequestPageRow {
  id: string;
  requestNumber: string;
  ticketNo: string | null;
  requestDate: string;
  branchName: string;
  branchCode: string | null;
  status: string;
  requestedBy: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RequestTabCounts {
  semua: number;
  diajukan: number;
  aktif: number;
  selesai: number;
  ditolak: number;
}

export interface RequestsPageResult {
  rows: RequestPageRow[];
  totalCount: number;
  tabCounts: RequestTabCounts;
}

export function mapRequestPageRow(row: Record<string, unknown>): RequestPageRow {
  return {
    id: asString(row.id),
    requestNumber: asString(row.request_number),
    ticketNo: asNullableString(row.ticket_no),
    requestDate: asString(row.request_date),
    branchName: asString(row.branch_name),
    branchCode: asNullableString(row.branch_code),
    status: asString(row.status),
    requestedBy: asNullableString(row.requested_by),
    reviewedBy: asNullableString(row.reviewed_by),
    reviewedAt: asNullableString(row.reviewed_at),
    rejectionReason: asNullableString(row.rejection_reason),
    notes: asNullableString(row.notes),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  };
}

export interface RequestsPageArgs {
  search: string;
  tableSearch: string;
  dateFrom: string | null;
  dateTo: string | null;
  tab: string;
  page: number;
  pageSize: number;
  exportMode?: boolean;
}

export async function fetchRequestsPage(
  client: SupabaseClient,
  args: RequestsPageArgs
): Promise<RequestsPageResult> {
  const p = await callRpc(client, "get_requests_page", {
    p_search: args.search,
    p_table_search: args.tableSearch,
    p_date_from: args.dateFrom,
    p_date_to: args.dateTo,
    p_tab: args.tab,
    p_page: args.page,
    p_page_size: args.pageSize,
    p_export: args.exportMode ?? false,
  });
  const tabs = (p.tab_counts ?? {}) as Record<string, unknown>;
  return {
    rows: payloadRows(p).map(mapRequestPageRow),
    totalCount: asNumber((p as RpcPayload).total_count),
    tabCounts: {
      semua: asNumber(tabs.semua),
      diajukan: asNumber(tabs.diajukan),
      aktif: asNumber(tabs.aktif),
      selesai: asNumber(tabs.selesai),
      ditolak: asNumber(tabs.ditolak),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Sisa Belum Terkirim — get_pending_items_page()                      */
/* ------------------------------------------------------------------ */

export interface PendingPageRow {
  id: string;
  requestId: string;
  requestNumber: string;
  ticketNo: string | null;
  branchName: string;
  sku: string;
  name: string;
  qtyRequested: number;
  qtyApproved: number | null;
  qtyShipped: number;
  sisa: number;
  resi: string | null;
  jenis: string;
  keterangan: string | null;
}

export interface PendingPageResult {
  rows: PendingPageRow[];
  totalCount: number;
}

export function mapPendingPageRow(row: Record<string, unknown>): PendingPageRow {
  return {
    id: asString(row.id),
    requestId: asString(row.request_id),
    requestNumber: asString(row.request_number),
    ticketNo: asNullableString(row.ticket_no),
    branchName: asString(row.branch_name),
    sku: asString(row.sku),
    name: asString(row.name),
    qtyRequested: asNumber(row.qty_requested),
    qtyApproved: asNullableNumber(row.qty_approved),
    qtyShipped: asNumber(row.qty_shipped),
    sisa: asNumber(row.sisa),
    resi: asNullableString(row.resi),
    jenis: asString(row.jenis),
    keterangan: asNullableString(row.keterangan),
  };
}

export async function fetchPendingItemsPage(
  client: SupabaseClient,
  search: string,
  page: number,
  pageSize: number,
  exportMode = false
): Promise<PendingPageResult> {
  const p = await callRpc(client, "get_pending_items_page", {
    p_search: search,
    p_page: page,
    p_page_size: pageSize,
    p_export: exportMode,
  });
  return {
    rows: payloadRows(p).map(mapPendingPageRow),
    totalCount: asNumber((p as RpcPayload).total_count),
  };
}

/* ------------------------------------------------------------------ */
/* Daftar Barcode — get_daftar_barcode_rows()                          */
/* ------------------------------------------------------------------ */

export interface DaftarBarcodePageRow {
  itemId: string;
  itemName: string;
  itemSku: string;
  kondisi: string;
  stokLive: number;
  diGudang: number;
  terkirim: number;
  perluBarcode: boolean;
}

export interface DaftarBarcodeSummary {
  totalTerdaftar: number;
  totalDiGudang: number;
  totalTerkirim: number;
  perluBarcode: number;
}

export interface DaftarBarcodePageResult {
  rows: DaftarBarcodePageRow[];
  totalCount: number;
  summary: DaftarBarcodeSummary;
}

export function mapDaftarBarcodeRow(
  row: Record<string, unknown>
): DaftarBarcodePageRow {
  return {
    itemId: asString(row.item_id),
    itemName: asString(row.item_name),
    itemSku: asString(row.item_sku),
    kondisi: asString(row.kondisi),
    stokLive: asNumber(row.stok_live),
    diGudang: asNumber(row.di_gudang),
    terkirim: asNumber(row.terkirim),
    perluBarcode: row.perlu_barcode === true,
  };
}

export async function fetchDaftarBarcodeRows(
  client: SupabaseClient,
  search: string,
  kondisi: string,
  status: string,
  page: number,
  pageSize: number
): Promise<DaftarBarcodePageResult> {
  const p = await callRpc(client, "get_daftar_barcode_rows", {
    p_search: search,
    p_kondisi: kondisi,
    p_status: status,
    p_page: page,
    p_page_size: pageSize,
  });
  const s = (p.summary ?? {}) as Record<string, unknown>;
  return {
    rows: payloadRows(p).map(mapDaftarBarcodeRow),
    totalCount: asNumber((p as RpcPayload).total_count),
    summary: {
      totalTerdaftar: asNumber(s.total_terdaftar),
      totalDiGudang: asNumber(s.total_di_gudang),
      totalTerkirim: asNumber(s.total_terkirim),
      perluBarcode: asNumber(s.perlu_barcode),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Peringatan Stok — get_stock_alerts()                                 */
/* ------------------------------------------------------------------ */

export interface StockAlertRow {
  id: string;
  sku: string;
  name: string;
  brand: string | null;
  readyStock: number;
  totalStock: number;
  safetyStock: number;
  reorderPoint: number;
  level: string;
  locations: string;
}

export async function fetchStockAlerts(
  client: SupabaseClient
): Promise<StockAlertRow[]> {
  const p = await callRpc(client, "get_stock_alerts", {});
  return payloadRows(p).map((row) => ({
    id: asString(row.id),
    sku: asString(row.sku),
    name: asString(row.name),
    brand: asNullableString(row.brand),
    readyStock: asNumber(row.ready_stock),
    totalStock: asNumber(row.total_stock),
    safetyStock: asNumber(row.safety_stock),
    reorderPoint: asNumber(row.reorder_point),
    level: asString(row.level),
    locations: asString(row.locations),
  }));
}

/* ------------------------------------------------------------------ */
/* Super Admin — get_super_admin_stats()                               */
/* ------------------------------------------------------------------ */

export interface SuperAdminLowStockRow {
  id: string;
  sku: string;
  name: string;
  balance: number;
  minStock: number;
}

export interface SuperAdminStats {
  totalValue: number;
  lowStock: SuperAdminLowStockRow[];
}

export async function fetchSuperAdminStats(
  client: SupabaseClient
): Promise<SuperAdminStats> {
  const p = await callRpc(client, "get_super_admin_stats", {});
  return {
    totalValue: asNumber(p.total_value),
    lowStock: ((p.low_stock as unknown[]) ?? []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        id: asString(r.id),
        sku: asString(r.sku),
        name: asString(r.name),
        balance: asNumber(r.balance),
        minStock: asNumber(r.min_stock),
      };
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Riwayat Transaksi — get_transaction_history_page()                   */
/* ------------------------------------------------------------------ */

export interface TransactionHistoryDocRow {
  id: string;
  docNumber: string;
  type: string;
  status: string;
  transactionDate: string;
  sourceLocationId: string | null;
  destLocationId: string | null;
  reference: string | null;
  notes: string | null;
  idempotencyKey: string | null;
  createdBy: string | null;
  postedAt: string | null;
  reversedAt: string | null;
  reversalOf: string | null;
  reversalReason: string | null;
  createdAt: string;
  updatedAt: string;
  suratJalanUrl: string | null;
  itemNames: string;
  locationText: string;
}

export interface TransactionHistoryLineRow {
  id: string;
  qty: number;
  resi: string | null;
  gerai: string | null;
  statusAset: string | null;
  notes: string | null;
  createdAt: string;
  docNumber: string;
  transactionDate: string;
  txType: string;
  txStatus: string;
  sku: string;
  itemName: string;
  itemNameFull: string;
  typeLabel: string;
}

export interface TransactionHistoryPageResult {
  rows: (TransactionHistoryDocRow | TransactionHistoryLineRow)[];
  totalCount: number;
}

export function mapTransactionHistoryDocRow(
  row: Record<string, unknown>
): TransactionHistoryDocRow {
  return {
    id: asString(row.id),
    docNumber: asString(row.doc_number),
    type: asString(row.type),
    status: asString(row.status),
    transactionDate: asString(row.transaction_date),
    sourceLocationId: asNullableString(row.source_location_id),
    destLocationId: asNullableString(row.dest_location_id),
    reference: asNullableString(row.reference),
    notes: asNullableString(row.notes),
    idempotencyKey: asNullableString(row.idempotency_key),
    createdBy: asNullableString(row.created_by),
    postedAt: asNullableString(row.posted_at),
    reversedAt: asNullableString(row.reversed_at),
    reversalOf: asNullableString(row.reversal_of),
    reversalReason: asNullableString(row.reversal_reason),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    suratJalanUrl: asNullableString(row.surat_jalan_url),
    itemNames: asString(row.item_names),
    locationText: asString(row.location_text),
  };
}

export function mapTransactionHistoryLineRow(
  row: Record<string, unknown>
): TransactionHistoryLineRow {
  return {
    id: asString(row.id),
    qty: asNumber(row.qty),
    resi: asNullableString(row.resi),
    gerai: asNullableString(row.gerai),
    statusAset: asNullableString(row.status_aset),
    notes: asNullableString(row.notes),
    createdAt: asString(row.created_at),
    docNumber: asString(row.doc_number),
    transactionDate: asString(row.transaction_date),
    txType: asString(row.tx_type),
    txStatus: asString(row.tx_status),
    sku: asString(row.sku),
    itemName: asString(row.item_name),
    itemNameFull: asString(row.item_name_full),
    typeLabel: asString(row.type_label),
  };
}

export interface TransactionHistoryPageArgs {
  view: "dokumen" | "baris";
  type: string;
  status: string;
  search: string;
  page: number;
  pageSize: number;
  exportMode?: boolean;
}

export async function fetchTransactionHistoryPage(
  client: SupabaseClient,
  args: TransactionHistoryPageArgs
): Promise<TransactionHistoryPageResult> {
  const p = await callRpc(client, "get_transaction_history_page", {
    p_view: args.view,
    p_type: args.type,
    p_status: args.status,
    p_search: args.search,
    p_page: args.page,
    p_page_size: args.pageSize,
    p_export: args.exportMode ?? false,
  });
  const rows = payloadRows(p);
  return {
    rows:
      args.view === "baris"
        ? rows.map(mapTransactionHistoryLineRow)
        : rows.map(mapTransactionHistoryDocRow),
    totalCount: asNumber((p as RpcPayload).total_count),
  };
}
