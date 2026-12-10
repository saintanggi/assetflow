/**
 * Agregat export server-side via RPC read-only (migrasi
 * 20261210000010_export_aggregates.sql) — pengganti pemuatan seluruh
 * ledger/transaksi di client saat export (S-15). Setiap fetch melempar
 * bila RPC gagal (mis. migrasi belum diterapkan di Supabase live);
 * halaman pemanggil menangkap error itu dan memakai loader legacy sebagai
 * fallback, sehingga aplikasi tetap jalan sebelum dan sesudah migrasi
 * diterapkan — sama seperti pola paginationRpc.ts (K-4).
 *
 * Kontrak RPC: semua mengembalikan JSONB. Angka dari JSONB bisa datang
 * sebagai string numerik, jadi dikoersi dengan Number().
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  PivotBalance,
  PivotItemInfo,
  PivotMove,
} from "./pivotStock";

const asString = (v: unknown): string =>
  typeof v === "string" ? v : v == null ? "" : String(v);

const asNumber = (v: unknown): number => Number(v ?? 0);

const asNullableString = (v: unknown): string | null =>
  v == null ? null : typeof v === "string" ? v : String(v);

const asNullableNumber = (v: unknown): number | null =>
  v == null ? null : Number(v);

async function callRpc(
  client: SupabaseClient,
  fn: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const { data, error } = await client.rpc(fn, args);
  if (error) throw new Error(error.message);
  return (data ?? {}) as Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Pivot per Tanggal — get_pivot_stock_export()                        */
/* ------------------------------------------------------------------ */

export interface PivotExportInputs {
  balances: PivotBalance[];
  moves: PivotMove[];
  /** key: `${item_id}|${location_id}` — sama seperti buildPivotSeries. */
  info: Map<string, PivotItemInfo>;
}

export async function fetchPivotStockExport(
  client: SupabaseClient,
  warehouseId: string,
  startDate: string,
  endDate: string
): Promise<PivotExportInputs> {
  const p = await callRpc(client, "get_pivot_stock_export", {
    p_warehouse_id: warehouseId,
    p_start: startDate,
    p_end: endDate,
  });
  const balances = ((p.balances as unknown[]) ?? []).map((x) => {
    const r = x as Record<string, unknown>;
    return {
      item_id: asString(r.item_id),
      location_id: asString(r.location_id),
      qty: asNumber(r.qty),
      opening: asNumber(r.opening),
    } satisfies PivotBalance;
  });
  const moves = ((p.moves as unknown[]) ?? []).map((x) => {
    const r = x as Record<string, unknown>;
    return {
      item_id: asString(r.item_id),
      location_id: asString(r.location_id),
      qty_change: asNumber(r.qty_change),
      txnDate: asString(r.txn_date),
    } satisfies PivotMove;
  });
  const info = new Map<string, PivotItemInfo>();
  for (const x of (p.info as unknown[]) ?? []) {
    const r = x as Record<string, unknown>;
    info.set(`${asString(r.item_id)}|${asString(r.location_id)}`, {
      sku: asString(r.sku),
      name: asString(r.name),
      unit: asString(r.unit),
      buffer: asNumber(r.buffer),
      locCode: asString(r.loc_code),
      locName: asString(r.loc_name),
    });
  }
  return { balances, moves, info };
}

/* ------------------------------------------------------------------ */
/* Rekap Permintaan — get_request_items_export()                       */
/* ------------------------------------------------------------------ */

/**
 * Satu baris request_items untuk export rekap — bentuknya sama persis
 * dengan yang dulu dirakit client dari fetchAllPages + join
 * `inventory_items(sku, name)`, supaya RequestListPage tidak perlu
 * mengubah pembentukan sheet Excel-nya.
 */
export interface RequestItemExportRow {
  request_id: string;
  qty_requested: number | string;
  qty_approved: number | string | null;
  qty_shipped: number | string;
  barcode: string | null;
  serial_number: string | null;
  item_type: string | null;
  status_aset: string | null;
  resi: string | null;
  item_status: string;
  notes: string | null;
  inventory_items: { sku: string; name: string } | null;
}

export async function fetchRequestItemsExport(
  client: SupabaseClient,
  requestIds: string[]
): Promise<RequestItemExportRow[]> {
  const p = await callRpc(client, "get_request_items_export", {
    p_request_ids: requestIds,
  });
  return ((p.rows as unknown[]) ?? []).map((x) => {
    const r = x as Record<string, unknown>;
    const sku = asNullableString(r.sku);
    const name = asNullableString(r.name);
    return {
      request_id: asString(r.request_id),
      qty_requested: asNumber(r.qty_requested),
      qty_approved: asNullableNumber(r.qty_approved),
      qty_shipped: asNumber(r.qty_shipped),
      barcode: asNullableString(r.barcode),
      serial_number: asNullableString(r.serial_number),
      item_type: asNullableString(r.item_type),
      status_aset: asNullableString(r.status_aset),
      resi: asNullableString(r.resi),
      item_status: asString(r.item_status),
      notes: asNullableString(r.notes),
      inventory_items:
        sku == null && name == null
          ? null
          : { sku: sku ?? "", name: name ?? "" },
    };
  });
}
