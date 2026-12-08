import { isReadyConditionLocation } from "./stockLocations";

/**
 * Hitung angka halaman Gudang Digital dari data mentah Supabase.
 *
 * Definisi angka (disamakan dengan halaman lain supaya tidak beda saat
 * diklik):
 * - Total per kondisi: jumlah qty inventory_balances di lokasi Gudang Utama
 *   berkode STOK-BARU / STOK-RETUR / STOK-UNREADY.
 * - Stok kritis: item aktif dengan min_stock !== null yang stok SIAP PAKAI
 *   (lokasi berakhiran -BARU, sama seperti Dashboard & Peringatan Stok)
 *   di bawah min_stock. Stok Retur/Unready tidak dihitung karena tidak bisa
 *   dikirim untuk permintaan ASSET BARU.
 * - Pending: baris request_items berstatus pending_sebagian/menunggu_stok
 *   (definisi yang sama dengan halaman Sisa Belum Terkirim).
 * - Masuk/Keluar bulan berjalan: jumlah qty_change ledger yang transaksi
 *   induknya bertipe in/out dengan transaction_date dalam bulan ini.
 */

export interface GudangDigitalItem {
  id: string;
  name: string;
  min_stock: number | null;
}

export interface GudangDigitalBalance {
  item_id: string;
  qty: number | string;
  location_id: string;
}

export interface GudangDigitalLocation {
  id: string;
  code: string | null;
}

export interface GudangDigitalPendingRow {
  id: string;
  request_id: string;
}

export interface GudangDigitalMonthTx {
  id: string;
  type: string;
}

export interface GudangDigitalMonthLedger {
  transaction_id: string;
  qty_change: number | string;
}

export interface CriticalItem {
  id: string;
  name: string;
  /** Stok siap pakai (lokasi *-BARU). */
  stock: number;
  /** Stok minimum (min_stock). */
  buffer: number;
}

/**
 * Pekerja yang tampil di denah — BUKAN hiasan tetap: tiap pekerja muncul
 * hanya bila ada pekerjaan yang berjalan di zonanya, supaya peta membaca
 * kondisi gudang sekilas (zona sepi = tidak ada pekerja).
 */
export interface GudangDigitalWorkers {
  /** Pejalan baju merah — ada pergerakan bulan berjalan (masuk + keluar > 0). */
  walker: boolean;
  /** Penerimaan baju hijau — ada barang masuk bulan berjalan (> 0). */
  receiving: boolean;
  /** Rak baju kuning — ada item kritis (> 0). */
  rack: boolean;
  /** Pengiriman baju biru — ada tiket pending (> 0). */
  shipping: boolean;
}

export interface GudangDigitalData {
  totalBaru: number;
  totalRetur: number;
  totalUnready: number;
  totalStock: number;
  activeItems: number;
  criticalCount: number;
  /** Item kritis dengan stok siap pakai terendah dulu, maks. 4. */
  criticalTop: CriticalItem[];
  pendingItems: number;
  pendingTickets: number;
  inboundMonth: number;
  outboundMonth: number;
  ticketsDoneMonth: number;
  workers: GudangDigitalWorkers;
}

export interface GudangDigitalInput {
  items: GudangDigitalItem[];
  balances: GudangDigitalBalance[];
  locations: GudangDigitalLocation[];
  pendingRows: GudangDigitalPendingRow[];
  monthTx: GudangDigitalMonthTx[];
  monthLedger: GudangDigitalMonthLedger[];
  ticketsDoneMonth: number;
}

export function computeGudangDigital(input: GudangDigitalInput): GudangDigitalData {
  const { items, balances, locations, pendingRows, monthTx, monthLedger, ticketsDoneMonth } =
    input;

  const locCode = new Map<string, string>();
  for (const l of locations) locCode.set(l.id, (l.code ?? "").toUpperCase());
  const hasBaruLocation = [...locCode.values()].some((c) => isReadyConditionLocation(c));

  let totalBaru = 0;
  let totalRetur = 0;
  let totalUnready = 0;
  const readyByItem = new Map<string, number>();
  for (const b of balances) {
    const q = Number(b.qty) || 0;
    const code = locCode.get(b.location_id) ?? "";
    if (code === "STOK-BARU") totalBaru += q;
    else if (code === "STOK-RETUR") totalRetur += q;
    else if (code === "STOK-UNREADY") totalUnready += q;
    // Bila tidak ada lokasi *-BARU sama sekali, seluruh stok dianggap siap
    // pakai (sama seperti DashboardPage & StockAlertsPage).
    if (!hasBaruLocation || isReadyConditionLocation(code)) {
      readyByItem.set(b.item_id, (readyByItem.get(b.item_id) ?? 0) + q);
    }
  }

  const critical: CriticalItem[] = [];
  for (const item of items) {
    if (item.min_stock === null) continue;
    const ready = readyByItem.get(item.id) ?? 0;
    if (ready < item.min_stock) {
      critical.push({ id: item.id, name: item.name, stock: ready, buffer: item.min_stock });
    }
  }
  critical.sort((a, b) => a.stock - b.stock || a.name.localeCompare(b.name, "id-ID"));

  const txType = new Map(monthTx.map((t) => [t.id, t.type]));
  let inboundMonth = 0;
  let outboundMonth = 0;
  for (const row of monthLedger) {
    const type = txType.get(row.transaction_id);
    const q = Number(row.qty_change) || 0;
    if (type === "in") inboundMonth += q;
    else if (type === "out") outboundMonth -= q;
  }

  const pendingTickets = new Set(pendingRows.map((r) => r.request_id)).size;

  return {
    totalBaru,
    totalRetur,
    totalUnready,
    totalStock: totalBaru + totalRetur + totalUnready,
    activeItems: items.length,
    criticalCount: critical.length,
    criticalTop: critical.slice(0, 4),
    pendingItems: pendingRows.length,
    pendingTickets,
    inboundMonth,
    outboundMonth,
    ticketsDoneMonth,
    workers: {
      walker: inboundMonth + outboundMonth > 0,
      receiving: inboundMonth > 0,
      rack: critical.length > 0,
      shipping: pendingTickets > 0,
    },
  };
}
