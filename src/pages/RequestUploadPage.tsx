import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HTMLAttributes } from "react";
import { loadXlsx } from "../lib/xlsxLazy";
import { Download, Upload, FileSpreadsheet, AlertTriangle, CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { chunkArray, fetchAllPages } from "../lib/supabasePagination";
import {
  formatUnmarkedBarcodeWarning,
  markAndRegisterShippedBarcodesBestEffort,
} from "../features/requests/markShippedBarcodes";
import { formatShipError } from "../features/requests/shipStock";
import { generateSkus } from "../lib/sku";
import { cn } from "../lib/utils";
import { formatDate } from "../lib/format";
import { classifyUnmatchedItems, formatImportSheetNote, formatSkippedSheetsNote, formatUploadPreviewSummary, groupSkippedRows } from "../lib/uploadPreview";
import { useAuth } from "../context/AuthContext";
import { PageHeader } from "../components/PageHeader";
import { CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Label } from "../components/ui/label";
import {
  aggregateOutQty,
  projectMinusWarnings,
  type MinusWarning,
} from "../lib/minusProjection";
import {
  SHIPPING_HEADERS,
  aggregateByGroup,
  aggregateGroup,
  escapeIlikePattern,
  appendAutoApproveNote,
  asetLabelOf,
  buildDupIndex,
  decideUploadRollback,
  filterDuplicateRows,
  findDuplicateRowsInFile,
  collectStatusWarnings,
  groupKeyOf,
  joinResiText,
  shouldCallShipRpc,
  summarizeImportGroups,
  type ImportGroupOutcome,
  parseSheetLabel,
  parseWorkbook,
  pickNewestSheet,
  applySheetDate,
  matchPendingForLine,
  normalizeItemName,
  pickMergeTarget,
  type ExistingRequestRef,
  type AggLine,
  type DupIndex,
  type FulfillmentPlan,
  type KodeKondisi,
  type LineFulfillmentPlan,
  type ParsedShippingRow,
  type PendingItem,
  type DroppedShippingRow,
  type SheetCandidate,
  type StoredItemRow,
} from "../lib/shippingUpload";

// Ubah pesan error teknis (berisi UUID) menjadi bahasa yang mudah dipahami.
/** Permukaan kaca gelap — sama seperti dashboard & Stok Kondisi. */
function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_10px_36px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-colors duration-300 hover:border-brand-500/30 hover:bg-white/[0.07]",
        className
      )}
      {...props}
    />
  );
}

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white";

interface Preview {
  /** Semua baris valid di file (belum difilter duplikat) — dipakai ulang saat import. */
  rows: ParsedShippingRow[];
  /** Baris yang akan diimpor (setelah baris duplikat dibuang). */
  kept: ParsedShippingRow[];
  /** Baris yang dilewati karena sudah ada di sistem. */
  skipped: ParsedShippingRow[];
  /** Baris dengan tiket+barang+barcode/resi sama di dalam file itu sendiri. */
  dupsInFile: ParsedShippingRow[];
  /** Total per barang + kondisi + status terkirim (yang akan masuk ke sistem). */
  lines: AggLine[];
  /** Barang pending (Sisa Belum Terkirim) yang akan otomatis terkirim oleh file ini. */
  fulfillments: FulfillmentPlan[];
  idByName: Map<string, string>;
  nameById: Map<string, string>;
  /** Sheet yang sedang dipratinjau (nama sheet di file Excel). */
  sheetName: string;
  /** Semua sheet yang bisa dipilih dari file yang di-upload. */
  sheetOptions: { name: string; count: number }[];
  groups: number;
  /** Grup yang akan digabung ke tiket yang sudah ada (bukan permintaan baru). */
  mergeGroups: number;
  /** Rentang tanggal pengiriman di file (tanggal yang akan dipakai upload). */
  dateRange: { min: string; max: string } | null;
  unmatched: string[];
  existingTickets: string[];
  /** Nilai status file yang tidak dikenal / kosong — ditampilkan apa adanya. */
  statusWarnings: ReturnType<typeof collectStatusWarnings>;
  /** Baris berisi data yang tidak bisa diproses + alasannya. */
  droppedRows: DroppedShippingRow[];
  /** Sheet file yang tidak diproses + alasannya. */
  skippedSheets: { name: string; reason: string }[];
  /** Kolom penting yang tidak ditemukan di header sheet. */
  missingColumns: string[];
  /** Nama barang yang ada di master tapi nonaktif (bukan tidak ada). */
  inactiveUnmatched: string[];
}

/** Barang yang stoknya akan minus kalau file ini diimpor — lihat src/lib/minusProjection.ts. */

const uuid = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === "x" ? r : (r & 0x3) | 0x8;
        return v.toString(16);
      });

/** Pecah array jadi beberapa batch (batas panjang URL PostgREST). */
function batches<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Pecah sel barcode/resi yang menyimpan beberapa nilai (dipisah baris baru). */
const splitStoredCodes = (v: string | null | undefined): string[] =>
  (v ?? "").split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);

/**
 * Filter tiket case-insensitive: tiket tersimpan huruf kecil tetap ketemu
 * untuk dedup/merge/pending (audit 15 Des 2026). Pola ilike di-escape;
 * tiket mengandung koma/kurung (merusak sintaks or()) jatuh ke .in biasa.
 */
const kondisiUnitOf = (kode: KodeKondisi): "BARU" | "RETUR" | "UNREADY" =>
  kode === "STOK-RETUR" ? "RETUR" : kode === "STOK-UNREADY" ? "UNREADY" : "BARU";

function ticketFilter<T>(query: T, tickets: string[]): T {
  const q = query as unknown as {
    or: (f: string) => T;
    in: (c: string, v: string[]) => T;
  };
  if (tickets.every((t) => !/[,()]/.test(t))) {
    return q.or(tickets.map((t) => `ticket_no.ilike.${escapeIlikePattern(t)}`).join(","));
  }
  return q.in("ticket_no", tickets);
}

/**
 * Ambil baris pending (Sisa Belum Terkirim) untuk tiket-tiket di file —
 * tanpa filter tanggal, karena pending bisa berasal dari file tanggal lama.
 * Dipakai pratinjau (rencana pelunasan) dan import (pelunasan beneran).
 */
async function loadPendingForTickets(tickets: string[]): Promise<PendingItem[]> {
  if (tickets.length === 0) return [];
  const out: PendingItem[] = [];
  for (const tBatch of batches(tickets, 60)) {
    const reqs2 = await fetchAllPages<{
      id: string;
      ticket_no: string;
      branch_name: string;
      request_date: string;
    }>((from, to) =>
      ticketFilter(
        supabase.from("requests").select("id, ticket_no, branch_name, request_date"),
        tBatch,
      )
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (reqs2.length === 0) continue;
    const reqById = new Map(reqs2.map((r) => [r.id, r]));
    for (const idBatch of batches([...reqById.keys()], 80)) {
      const items = await fetchAllPages<{
        id: string;
        request_id: string;
        item_id: string;
        status_aset: string | null;
        qty_requested: number | string;
        qty_approved: number | string | null;
        qty_shipped: number | string;
        item_status: string;
        barcode: string | null;
        resi: string | null;
        notes: string | null;
        created_at: string;
      }>((from, to) =>
        supabase
          .from("request_items")
          .select("id, request_id, item_id, status_aset, qty_requested, qty_approved, qty_shipped, item_status, barcode, resi, notes, created_at")
          .in("request_id", idBatch)
          .in("item_status", ["pending_sebagian", "menunggu_stok"])
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      );
      for (const it of items) {
        const req = reqById.get(it.request_id);
        if (!req) continue;
        out.push({
          id: it.id, request_id: it.request_id, request_date: req.request_date,
          ticket_no: req.ticket_no, branch_name: req.branch_name, item_id: it.item_id,
          status_aset: it.status_aset, qty_requested: it.qty_requested,
          qty_approved: it.qty_approved, qty_shipped: it.qty_shipped,
          item_status: it.item_status, barcode: it.barcode, resi: it.resi,
          notes: it.notes, created_at: it.created_at,
        });
      }
    }
  }
  return out;
}

/**
 * Rencana pelunasan pending untuk satu grup (satu tiket): tiap line TERKIRIM
 * dicocokkan ke baris pending tiket itu. Dipakai pratinjau dan import supaya
 * rencananya sama persis dengan yang dieksekusi.
 */
function planGroupFulfillments(
  groupRows: ParsedShippingRow[],
  keyOf: (r: ParsedShippingRow) => string,
  pendingForTicket: PendingItem[],
): FulfillmentPlan[] {
  if (groupRows.length === 0 || pendingForTicket.length === 0) return [];
  const lines = aggregateGroup(groupRows, keyOf);
  const plans: FulfillmentPlan[] = [];
  for (const line of lines) {
    if (line.isPending || line.itemKey.startsWith("NAME:")) continue;
    const plan = matchPendingForLine(line, pendingForTicket);
    // Konsumsi pending: grup berikutnya hanya melihat sisa setelah grup
    // ini (pratinjau = import; import memuat ulang pending per grup).
    for (const u of plan.used) {
      const pend = pendingForTicket.find((p) => p.id === u.pendingId);
      if (pend) pend.qty_shipped = (Number(pend.qty_shipped ?? 0) || 0) + u.fulfillQty;
    }
    const fulfillQty = plan.used.reduce((s, u) => s + u.fulfillQty, 0);
    if (fulfillQty <= 0) continue;
    plans.push({
      ticket: groupRows[0].ticket,
      branch: groupRows[0].branch,
      itemName: line.itemName,
      kodeKondisi: line.kodeKondisi,
      fulfillQty,
      excessQty: plan.excessQty,
      pendingSisaAfter: plan.pendingRemainingAfter,
      needsApprove: plan.used.some((u) => u.needsApprove),
    });
  }
  return plans;
}

export function RequestUploadPage() {
  const { user, hasPermission } = useAuth();
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [fileName, setFileName] = useState("");
  const [deductStock, setDeductStock] = useState(true);
  const [autoCreate, setAutoCreate] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const [failList, setFailList] = useState<{ ticket: string; detail: string }[]>([]);
  /** Peringatan stok minus untuk pratinjau saat ini (null = belum dicek / tidak berlaku). */
  const [minusWarnings, setMinusWarnings] = useState<MinusWarning[] | null>(null);
  const [minusLoading, setMinusLoading] = useState(false);
  /** S-7: barang yang diproyeksikan minus saat konfirmasi kedua sebelum Gas — dicatat di hasil impor. */
  const minusAtConfirmRef = useRef<MinusWarning[]>([]);
  const [sheetOptions, setSheetOptions] = useState<{ name: string; count: number }[]>([]);
  const sheetCache = useRef<Map<string, SheetCandidate>>(new Map());
  const skippedSheetsRef = useRef<{ name: string; reason: string }[]>([]);

  const canShip = hasPermission("requests.review");

  // Rincian qty pratinjau: berapa yang akan terkirim (stok berkurang) dan
  // berapa yang PENDING (masuk Sisa Belum Terkirim, stok tidak berkurang).
  const qtyBreakdown = useMemo(() => {
    if (!preview) return null;
    let terkirim = 0;
    let pending = 0;
    const perKondisi = new Map<string, number>();
    for (const l of preview.lines) {
      if (l.isPending) {
        pending += l.qty;
      } else {
        terkirim += l.qty;
        perKondisi.set(l.kodeKondisi, (perKondisi.get(l.kodeKondisi) ?? 0) + l.qty);
      }
    }
    return {
      total: terkirim + pending,
      terkirim,
      pending,
      perKondisi: [...perKondisi.entries()].sort((a, b) => b[1] - a[1]),
    };
  }, [preview]);

  // Baris yang dilewati (sudah ada di sistem), dikelompokkan per nama
  // barang + status asset — supaya nama barang tetap terlihat walau tidak
  // ada baris baru sama sekali (kept = 0). Hanya tampilan, tidak diimpor.
  const skippedGroups = useMemo(
    () => (preview ? groupSkippedRows(preview.skipped) : []),
    [preview],
  );

  // S-7: hitung proyeksi minus dari saldo live terbaru. Dipakai pratinjau
  // (useEffect di bawah) DAN dihitung ulang sesaat sebelum Gas di runImport
  // — saldo bisa berubah antara pratinjau dan Gas, dan peringatan pratinjau
  // saja tidak menghalangi impor. Mengembalikan [] bila tidak ada yang minus.
  const computeMinusWarnings = useCallback(async (): Promise<MinusWarning[]> => {
    if (!preview || !deductStock) return [];
    const out = aggregateOutQty(preview.lines);
    if (out.size === 0) return [];
    const { data: locs } = await supabase
      .from("locations")
      .select("id, code")
      .in("code", ["STOK-BARU", "STOK-RETUR", "STOK-UNREADY"]);
    const locByKode = new Map(
      ((locs ?? []) as { id: string; code: string }[]).map((l) => [l.code, l.id])
    );
    const locIds = [...locByKode.values()];
    if (locIds.length === 0) return [];
    const itemIds = [...new Set([...out.keys()].map((k) => k.split("|")[0]))];
    const stockMap = new Map<string, number>();
    for (const idBatch of chunkArray(itemIds, 100)) {
      const bals = await fetchAllPages<{
        item_id: string;
        location_id: string;
        qty: number | string;
      }>((from, to) =>
        supabase
          .from("inventory_balances")
          .select("item_id, location_id, qty")
          .in("item_id", idBatch)
          .in("location_id", locIds)
          .order("item_id", { ascending: true })
          .order("location_id", { ascending: true })
          .range(from, to)
      );
      for (const b of bals) {
        stockMap.set(`${b.item_id}|${b.location_id}`, Number(b.qty) || 0);
      }
    }
    return projectMinusWarnings(out, stockMap, locByKode);
  }, [preview, deductStock]);

  // Cek stok minus: bandingkan qty keluar di pratinjau dengan stok saat ini per
  // barang + lokasi. Hanya jalan saat opsi "Kurangi stok otomatis" aktif — kalau
  // mati, impor tidak mengubah stok jadi tidak ada yang bisa minus.
  useEffect(() => {
    let cancelled = false;
    if (!preview || !deductStock) {
      setMinusWarnings(null);
      setMinusLoading(false);
      return;
    }
    setMinusLoading(true);
    void (async () => {
      try {
        const warnings = await computeMinusWarnings();
        if (!cancelled) {
          setMinusWarnings(warnings);
          setMinusLoading(false);
        }
      } catch {
        if (!cancelled) {
          setMinusWarnings(null);
          setMinusLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [computeMinusWarnings, preview, deductStock]);

  const downloadTemplate = async () => {
    try {
      const items = await fetchAllPages<{ sku: string; name: string }>((from, to) =>
        supabase
          .from("inventory_items")
          .select("sku, name")
          .eq("is_active", true)
          .order("name")
          .order("id")
          .range(from, to)
      );
      // Pustaka Excel dimuat dinamis — chunk xlsx hanya diunduh saat export.
      const XLSX = await loadXlsx();
      const wb = XLSX.utils.book_new();
      const example = ["2026-10-13","A2610130001","Jakarta Sortation","","KOMPUTER RAKITAN",3,
        "V3165SB380260700885","","A130025539","","","ASSET BARU","TERKIRIM"];
      XLSX.utils.book_append_sheet(wb,
        XLSX.utils.aoa_to_sheet([[...SHIPPING_HEADERS], example]), "PENGIRIMAN");
      const tips = [
        ["PETUNJUK PENGISIAN TEMPLATE DOKUMEN PENGIRIMAN"],
        [""],
        ["1. Isi data pada sheet PENGIRIMAN mulai baris 3 (baris 1 header, baris 2 contoh — contoh boleh dihapus)."],
        ["2. In Progress Date: tanggal pengiriman (format YYYY-MM-DD, dd/mm/yyyy, atau 14-Oct-26)."],
        ["3. NAMA BARANG: samakan dengan sheet DAFTAR BARANG (huruf besar/kecil, spasi, dan underscore bebas — sistem mencocokkan nama secara toleran)."],
        ["4. QTY = jumlah barang pada baris itu dan dianggap paling benar (mis. 23 kursi → tulis 23)."],
        ["5. Baris lanjutan (mis. 1 sel QTY di-merge untuk beberapa baris/resi): biarkan QTY kosong — baris tanpa QTY dan tanpa BARCODE tidak menambah qty, hanya mencatat RESI/KETERANGAN."],
        ["6. QTY kosong tetapi BARCODE terisi = dihitung 1 unit."],
        ["7. STATUS ASSET menentukan stok mana yang dipotong: ASSET BARU → stok Baru, ASSET RETUR/RETURN → stok Return, ASSET UNREADY → stok Unready. Kosong = dianggap ASSET BARU."],
        ["8. STATUS TERKIRIM: TERKIRIM atau PENDING. Baris PENDING masuk dashboard Sisa Belum Terkirim."],
        ["9. Upload file terisi di menu ini (Upload Dokumen) — periksa tabel pratinjau, pastikan QTY sudah sesuai file sebelum klik Import."],
      ];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(tips), "PETUNJUK");
      const daftar = [["KODE","NAMA BARANG (pakai nama ini di kolom NAMA BARANG)"],
        ...(items.map((x) => [x.sku, x.name]))];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(daftar), "DAFTAR BARANG");
      XLSX.writeFile(wb, "Template_Upload_Pengiriman.xlsx");
    } catch {
      toast.error("Gagal membuat template.");
    }
  };

  /**
   * Ambil "sidik jari" baris yang sudah pernah diimpor (tiket + barang + barcode/resi)
   * supaya upload ulang file yang sama tidak menggandakan qty.
   *
   * SENGAJA tanpa filter tanggal (T-2, audit 10 Des 2026): request_date
   * permintaan lama berubah ke tanggal file terbaru saat merge, jadi memuat
   * hanya request_date yang sama dengan tanggal file membuat baris lama
   * tidak ketemu — upload ulang file lama lolos sebagai baris baru dan
   * stok terpotong dua kali. Tiket + barang + barcode/resi sudah cukup
   * spesifik sebagai identitas baris (lihat dupKey di shippingUpload.ts).
   */
  const loadExisting = async (
    rows: ParsedShippingRow[],
  ): Promise<{ index: DupIndex; existingTickets: string[] }> => {
    const tickets = [...new Set(rows.map((r) => r.ticket).filter(Boolean))];
    if (tickets.length === 0) return { index: buildDupIndex([]), existingTickets: [] };
    const stored: StoredItemRow[] = [];
    const existingTickets = new Set<string>();
    for (const tBatch of batches(tickets, 60)) {
      const reqs2 = await fetchAllPages<{
        id: string;
        ticket_no: string;
        request_date: string;
        branch_name: string;
      }>((from, to) =>
        ticketFilter(
          supabase.from("requests").select("id, ticket_no, request_date, branch_name"),
          tBatch,
        )
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (reqs2.length === 0) continue;
      for (const r of reqs2) existingTickets.add(r.ticket_no);
      const reqById = new Map(reqs2.map((r) => [r.id, r]));
      for (const idBatch of batches([...reqById.keys()], 80)) {
        const items = await fetchAllPages<{
          request_id: string;
          item_id: string;
          barcode: string | null;
          resi: string | null;
          qty_requested: number | string;
          item_status: string | null;
          status_aset: string | null;
        }>((from, to) =>
          supabase
            .from("request_items")
            .select("request_id, item_id, barcode, resi, qty_requested, item_status, status_aset")
            .in("request_id", idBatch)
            .order("id", { ascending: true })
            .range(from, to)
        );
        for (const it of items) {
          const req = reqById.get(it.request_id);
          if (!req) continue;
          stored.push({
            ticket_no: req.ticket_no,
            request_date: req.request_date,
            item_id: it.item_id,
            barcode: it.barcode,
            resi: it.resi,
            qty_requested: it.qty_requested,
            // Status ikut dibaca supaya filter duplikat tahu baris pending:
            // baris TERKIRIM yang cocok dengan pending BUKAN duplikat,
            // melainkan pelunasan pending itu.
            item_status: it.item_status,
            // Dedup sadar gerai + kondisi (audit 15 Des 2026).
            branch_name: req.branch_name,
            status_aset: it.status_aset,
          });
        }
      }
    }
    return { index: buildDupIndex(stored), existingTickets: [...existingTickets] };
  };

  /**
   * Bangun pratinjau dari baris satu sheet: cocokkan barang, buang baris yang sudah
   * pernah masuk, lalu agregasi qty per barang + kondisi aset.
   */
  const buildPreview = async (candidate: SheetCandidate, sheetName: string) => {
    const rowsIn = candidate.rows;
    // Baris tanpa tanggal memakai tanggal sheet (bukan tanggal hari ini) supaya tidak dobel
    // saat file yang sama diproses ulang di hari lain.
    const rows = applySheetDate(rowsIn, sheetName);
    // Cocokkan nama barang dengan master.
      const items = await fetchAllPages<{ id: string; name: string }>((from, to) =>
        supabase
          .from("inventory_items")
          .select("id, name")
          .eq("is_active", true)
          .order("id", { ascending: true })
          .range(from, to)
      );
      const idByName = new Map<string, string>();
      const nameById = new Map<string, string>();
      for (const it of items) {
        idByName.set(normalizeItemName(it.name), it.id);
        nameById.set(it.id, it.name);
      }
      const keyOf = (r: ParsedShippingRow): string =>
        idByName.get(normalizeItemName(r.itemName)) ?? `NAME:${normalizeItemName(r.itemName)}`;
      const unmatchedAll = [
        ...new Set(rows.filter((r) => !idByName.has(normalizeItemName(r.itemName))).map((r) => r.itemName)),
      ];
      // Bedakan "ada tapi nonaktif" dari "tidak ada di master": yang
      // nonaktif tidak boleh dibuat ulang otomatis (tabrakan nama unik).
      const inactiveItems = await fetchAllPages<{ name: string }>((from, to) =>
        supabase
          .from("inventory_items")
          .select("name")
          .eq("is_active", false)
          .order("id", { ascending: true })
          .range(from, to)
      );
      const { missing: unmatched, inactive: inactiveUnmatched } = classifyUnmatchedItems(
        unmatchedAll,
        new Set(idByName.keys()),
        new Set(inactiveItems.map((it) => normalizeItemName(it.name))),
      );

      // Baris yang sudah pernah masuk (upload ulang file yang sama) dibuang.
      const { index, existingTickets } = await loadExisting(rows);
      const { kept, skipped } = filterDuplicateRows(rows, keyOf, index);
      const dupsInFile = findDuplicateRowsInFile(kept, keyOf);
      // Agregasi per grup persis import, lalu digabung untuk tampilan —
      // tiket sama dua gerai tidak lagi tampil menyatu (audit 15 Des 2026).
      const lines: AggLine[] = [];
      for (const g of aggregateByGroup(kept, keyOf)) {
        for (const line of g.lines) {
          const existing = lines.find(
            (l) => l.itemKey === line.itemKey && l.kodeKondisi === line.kodeKondisi && l.isPending === line.isPending,
          );
          if (!existing) {
            lines.push({ ...line, rows: [...line.rows] });
          } else {
            existing.qty += line.qty;
            existing.qtyFile += line.qtyFile;
            existing.qtyBarcode += line.qtyBarcode;
            existing.rowCount += line.rowCount;
            existing.blankQtyRows += line.blankQtyRows;
            existing.rows.push(...line.rows);
          }
        }
      }
      const groups = new Set(kept.map(groupKeyOf));

      // Barang pending (Sisa Belum Terkirim) yang akan otomatis terkirim karena
      // file ini berisi tiket + barang yang sama dengan status TERKIRIM.
      // Dihitung per grup (satu tiket) supaya cocok dengan yang dieksekusi import.
      let fulfillments: FulfillmentPlan[] = [];
      const pendingAll = (await loadPendingForTickets([...new Set(kept.map((r) => r.ticket).filter(Boolean))]))
        .map((p) => ({ ...p }));
      if (pendingAll.length > 0) {
        const byGroup = new Map<string, ParsedShippingRow[]>();
        for (const r of kept) {
          const k = groupKeyOf(r);
          if (!byGroup.has(k)) byGroup.set(k, []);
          byGroup.get(k)!.push(r);
        }
        for (const rs of byGroup.values()) {
          const first = rs[0];
          const pend = pendingAll.filter(
            (p) =>
              p.ticket_no.trim().toUpperCase() === first.ticket.trim().toUpperCase() &&
              p.branch_name.trim().toUpperCase() === first.branch.trim().toUpperCase(),
          );
          if (pend.length === 0) continue;
          fulfillments.push(...planGroupFulfillments(rs, keyOf, pend));
        }
      }

      // Tiket yang sudah ada: grup-grup ini akan digabung (bukan permintaan baru).
      const mergeTickets = [...new Set(kept.map((r) => r.ticket).filter(Boolean))];
      let mergeGroups = 0;
      if (mergeTickets.length > 0) {
        const candidates: ExistingRequestRef[] = [];
        for (const tBatch of batches(mergeTickets, 60)) {
          const batchReqs = await fetchAllPages<ExistingRequestRef>((from, to) =>
            ticketFilter(
              supabase
                .from("requests")
                .select("id, ticket_no, branch_name, request_date, created_at"),
              tBatch,
            )
              .order("created_at", { ascending: false })
              .order("id", { ascending: false })
              .range(from, to)
          );
          candidates.push(...batchReqs);
        }
        for (const gk of groups) {
          const parts = gk.split("|");
          if (parts.length !== 3 || parts[2].startsWith("ITEM:")) continue;
          if (pickMergeTarget(candidates, parts[2], parts[1])) mergeGroups++;
        }
      }

      // Rentang tanggal pengiriman di file — tanggal inilah yang dipakai upload.
      const dates = kept.map((r) => r.date).sort();
      const dateRange = dates.length > 0 ? { min: dates[0], max: dates[dates.length - 1] } : null;

    setPreview({
      rows,
      kept,
      skipped,
      dupsInFile,
      lines,
      fulfillments,
      idByName,
      nameById,
      sheetName,
      sheetOptions: [...sheetCache.current.entries()].map(([name, c]) => ({ name, count: c.rows.length })),
      groups: groups.size,
      mergeGroups,
      dateRange,
      unmatched,
      existingTickets,
      statusWarnings: collectStatusWarnings(rows),
      droppedRows: candidate.droppedRows,
      skippedSheets: skippedSheetsRef.current,
      missingColumns: candidate.missingColumns,
      inactiveUnmatched,
    });
    if (skipped.length > 0)
      toast.warning(`${skipped.length} baris sudah ada di sistem — akan dilewati.`);
  };

  const MAX_EXCEL_BYTES = 15 * 1024 * 1024; // 15 MB batas aman mencegah browser crash/DoS

  const handleFile = async (f: File) => {
    setPreview(null);
    setResult(null);
    setFailList([]);
    if (f.size > MAX_EXCEL_BYTES) {
      toast.error("Ukuran file terlalu besar (maksimal 15 MB). Pecah file menjadi beberapa bagian.");
      return;
    }
    setFileName(f.name);
    try {
      const buf = await f.arrayBuffer();
      // Pustaka Excel dimuat dinamis — chunk xlsx hanya diunduh saat baca file.
      const XLSX = await loadXlsx();
      const wb = XLSX.read(buf, { cellDates: true });
      const parsed = parseWorkbook(wb, XLSX);
      if (parsed.sheets.length === 0) {
        toast.error(
          "Tidak ada sheet berisi tabel pengiriman (kolom NAMA BARANG). Pastikan memakai template yang disediakan."
        );
        return;
      }
      // File gabungan (mis. satu sheet per tanggal): pilih sheet dengan data terbanyak,
      // sisanya bisa dipilih lewat dropdown.
      // Sistem selalu mulai dari sheet terbaru (nama sheet bertanggal, mis. "14 OKT").
      const terbaru = pickNewestSheet(parsed.sheets) ?? parsed.sheets[0];
      const tanggalSheet = parseSheetLabel(terbaru.name).date;
      sheetCache.current = new Map(parsed.sheets.map((sh) => [sh.name, sh]));
      skippedSheetsRef.current = parsed.skipped;
      setSheetOptions(parsed.sheets.map((sh) => ({ name: sh.name, count: sh.rows.length })));
      if (parsed.sheets.length > 1) {
        toast.info(
          `File punya ${parsed.sheets.length} sheet data — diproses sheet terbaru: "${terbaru.name}"` +
            (tanggalSheet ? ` (${formatDate(tanggalSheet)})` : "") + "."
        );
      }
      await buildPreview(terbaru, terbaru.name);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal membaca file.");
    }
  };

  const changeSheet = async (name: string) => {
    if (!sheetCache.current.has(name)) return;
    setPreview(null);
    setResult(null);
    try {
      await buildPreview(sheetCache.current.get(name)!, name);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal membaca sheet.");
    }
  };

  const runImport = async () => {
    if (!preview) return;
    if (deductStock && !canShip) {
      toast.error("Opsi kurangi stok butuh akses Admin Gudang (requests.review).");
      return;
    }
    setImporting(true);
    setResult(null);
    try {
      // S-7: hitung ulang proyeksi minus dari saldo live TERBARU sesaat
      // sebelum Gas — saldo bisa berubah sejak pratinjau. Upload massal
      // TETAP boleh minus (aturan desain), tapi butuh konfirmasi eksplisit
      // kedua; barang yang minus dicatat di hasil impor.
      minusAtConfirmRef.current = [];
      if (deductStock) {
        setProgress("Menghitung ulang proyeksi stok minus dari saldo terbaru…");
        const freshWarnings = await computeMinusWarnings();
        if (freshWarnings.length > 0) {
          const list = freshWarnings
            .map((w) => `• ${w.itemName} (${asetLabelOf(w.kondisi)}): stok ${w.stockNow}, keluar ${w.qtyOut}, sisa ${w.projected}`)
            .join("\n");
          const ok = window.confirm(
            `Stok akan minus untuk ${freshWarnings.length} barang (dihitung ulang dari saldo terbaru):\n\n${list}\n\nLanjutkan impor? Stok akan tercatat minus.`
          );
          if (!ok) {
            toast.info("Impor dibatalkan — stok tidak berubah.");
            return;
          }
          minusAtConfirmRef.current = freshWarnings;
        }
      }

      // 1) Match / buat barang.
      setProgress("Mencocokkan barang…");
      const items = await fetchAllPages<{ id: string; name: string }>((from, to) =>
        supabase
          .from("inventory_items")
          .select("id, name")
          .eq("is_active", true)
          .order("id", { ascending: true })
          .range(from, to)
      );
      const byName = new Map<string, string>();
      const itemNameById = new Map<string, string>();
      for (const it of items) {
        byName.set(normalizeItemName(it.name), it.id);
        itemNameById.set(it.id, it.name);
      }

      if (preview.inactiveUnmatched.length > 0) {
        throw new Error(
          `${preview.inactiveUnmatched.length} nama barang ADA di master tapi NONAKTIF: ${preview.inactiveUnmatched.slice(0, 10).join(", ")}. Aktifkan dulu barangnya di Master Barang, atau betulkan nama di file — barang nonaktif tidak dibuat ulang otomatis.`
        );
      }
      if (autoCreate) {
        const missing = [...new Set(preview.rows.map((r) => r.itemName).filter((n) => !byName.has(normalizeItemName(n))))];
        const { data: units } = await supabase.from("units").select("id, code").limit(50);
        const pcsUnit = ((units ?? []) as { id: string; code: string }[]).find((u) => u.code.toUpperCase() === "PCS")
          ?? (units?.[0] as { id: string } | undefined);
        if (!pcsUnit) throw new Error("Tabel satuan kosong — hubungi super admin.");
        // SKU otomatis skema keluarga XXX-NNN, dihitung sekali untuk semua
        // barang baru supaya nomornya berurutan dan tidak bentrok di batch.
        const newSkus = await generateSkus(supabase, missing);
        const skuByName = new Map(missing.map((n, idx) => [n, newSkus[idx]]));
        for (let i = 0; i < missing.length; i += 50) {
          const batch = missing.slice(i, i + 50);
          const withSku = batch.map((n) => ({
            sku: skuByName.get(n) ?? `UPL-${Date.now().toString(36).toUpperCase()}`,
            name: n,
            unit_id: pcsUnit.id,
            is_active: true,
          }));
          const { data: created, error } = await supabase.from("inventory_items").insert(withSku).select("id, name");
          if (error) throw new Error(`Gagal membuat barang: ${error.message}`);
          for (const c of (created ?? []) as { id: string; name: string }[])
            byName.set(normalizeItemName(c.name), c.id);
          setProgress(`Membuat barang baru… ${Math.min(i + 50, missing.length)}/${missing.length}`);
        }
      } else if (preview.unmatched.length > 0) {
        const names = preview.unmatched.slice(0, 10).join(", ");
        throw new Error(
          `${preview.unmatched.length} nama barang tidak ada di master dan opsi buat-otomatis mati: ${names}${preview.unmatched.length > 10 ? "…" : ""}. Tambahkan dulu di Master Barang atau aktifkan "Buat barang baru otomatis".`
        );
      }

      // 2) Buang baris duplikat (dihitung ulang dari seluruh baris file, urutannya sama
      //    seperti pratinjau supaya hasilnya konsisten).
      setProgress("Mengecek duplikat…");
      const keyOf = (r: ParsedShippingRow): string => byName.get(normalizeItemName(r.itemName)) ?? "";
      const { index } = await loadExisting(preview.rows);
      const { kept: filteredRows, skipped } = filterDuplicateRows(preview.rows, keyOf, index);
      const skippedDup = skipped.length;

      // 3) Kelompokkan per permintaan (tanggal + gerai + tiket).
      const groups = new Map<string, ParsedShippingRow[]>();
      for (const r of filteredRows) {
        const key = groupKeyOf(r);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(r);
      }

      // Lokasi kanonis per kondisi untuk pengurangan stok.
      const locByKondisi = new Map<KodeKondisi, string>();
      if (deductStock) {
        const { data: locs } = await supabase
          .from("locations")
          .select("id, code")
          .in("code", ["STOK-BARU", "STOK-RETUR", "STOK-UNREADY"]);
        for (const l of ((locs ?? []) as { id: string; code: string }[])) {
          locByKondisi.set(l.code as KodeKondisi, l.id);
        }
        if (!locByKondisi.has("STOK-BARU")) {
          throw new Error("Lokasi STOK-BARU belum ada — jalankan migrasi 0010 dulu.");
        }
      }

      // Angka hasil impor dihitung dari outcome per grup di akhir
      // (summarizeImportGroups): grup gagal tidak dihitung berhasil.
      const groupOutcomes: ImportGroupOutcome[] = [];
      // R-1: kode barcode yang tidak berhasil ditandai terkirim di semua
      // grup dikumpulkan di sini, lalu diperingatkan sekali di akhir impor.
      const unmarkedUnknown: string[] = [];
      const unmarkedAlready: string[] = [];
      const unmarkedFailed: string[] = [];
      const unmarkedRegisterFailed: string[] = [];
      const unmarkedRegisterConflict: string[] = [];
      let registerErrorNote: string | undefined;
      const failures: { ticket: string; detail: string }[] = [];
      let n = 0;
      for (const rs of groups.values()) {
        n++;
        const first = rs[0];
        const ticket = first.ticket || null;
        setProgress(`Mengimpor permintaan ${n}/${groups.size}…`);
        let reqId: string | null = null;
        let merged = false;
        let insertedItemIds: string[] = [];
        // T-1: jejak apa yang sudah terkirim di grup ini. Catch di bawah
        // TIDAK PERNAH menghapus baris yang ada di daftar ini.
        let shippedItemIds: string[] = [];
        let shippedGroups = 0;
        // Pelunasan pending di grup ini (dihitung sebelum eksekusi supaya
        // pesan gagal tetap bisa menyebutnya).
        let groupFulfilledRows = 0;
        let groupFulfilledQty = 0;
        let groupItemCount = 0;
        let groupTotalQty = 0;
        /** S-8: baris menunggu_stok yang disetujui otomatis di grup ini. */
        let groupAutoApprovedRows = 0;
        // Mutasi yang sudah terlanjur jalan sebelum grup gagal (tanggal
        // tiket) dicatat jujur di pesan gagal.
        let dateChangedNote = "";
        // Patch barcode baris pending ditunda sampai kirim berhasil.
        const deferredPendingPatches: { id: string; patch: Record<string, unknown> }[] = [];
        try {
          // Baris per barang + kondisi aset + status terkirim.
          const lines = aggregateGroup(rs, (r) => {
            const id = byName.get(normalizeItemName(r.itemName));
            if (!id) throw new Error(`Barang tidak ditemukan: ${r.itemName}`);
            return id;
          });
          const hasPending = lines.some((l) => l.isPending);

          // Gabung ke permintaan yang sudah ada (tiket + gerai sama) — jangan
          // bikin permintaan baru untuk tiket yang sama.
          if (ticket) {
            const { data: found, error: findErr } = await ticketFilter(
              supabase
                .from("requests")
                .select("id, ticket_no, branch_name, request_date, created_at"),
              [ticket],
            )
              .order("created_at", { ascending: false })
              .limit(50);
            if (findErr) throw new Error(findErr.message);
            const target = pickMergeTarget((found ?? []) as ExistingRequestRef[], ticket, first.branch);
            if (target) {
              reqId = target.id;
              merged = true;
              // Tanggal permintaan ikut tanggal pengiriman batch ini supaya
              // transaksi keluar stok yang baru tercatat di tanggal file
              // (bukan tanggal batch lama). Transaksi lama tidak berubah.
              if (target.request_date !== first.date) {
                const { error: dateErr } = await supabase
                  .from("requests")
                  .update({ request_date: first.date })
                  .eq("id", reqId);
                if (dateErr) throw new Error(dateErr.message);
                dateChangedNote = ` Tanggal tiket ${ticket} sudah terlanjur diubah ke ${first.date} sebelum grup ini gagal.`;
              }
            }
          }

          if (!merged) {
            const { data: req, error: reqErr } = await supabase
              .from("requests")
              .insert({
                ticket_no: ticket ?? `UPL-${first.date}-${n}`,
                request_date: first.date,
                branch_name: first.branch,
                branch_code: first.branchCode || null,
                status: "disetujui",
                notes: "Upload dokumen pengiriman (otomatis disetujui).",
                requested_by: user?.id ?? null,
                reviewed_by: user?.id ?? null,
                reviewed_at: new Date().toISOString(),
              })
              .select("id")
              .single();
            if (reqErr) throw new Error(reqErr.message);
            reqId = req.id;
          }
          if (!reqId) throw new Error("Permintaan tidak terbentuk.");

          // Pelunasan pending: bila tiket ini sudah punya baris pending
          // (Sisa Belum Terkirim) untuk barang + kondisi yang sama, line
          // TERKIRIM di file melunasi baris itu — bukan bikin baris baru.
          // Hanya berlaku bila gabung ke tiket lama (permintaan baru tidak
          // punya pending). Dihitung ulang di sini (bukan dari pratinjau)
          // supaya data yang dipakai adalah kondisi terbaru di database.
          const pendingById = new Map<string, PendingItem>();
          const linePlans = new Map<AggLine, LineFulfillmentPlan>();
          if (merged && ticket) {
            const pendingAll = await loadPendingForTickets([ticket]);
            const pend = pendingAll.filter(
              (p) => p.branch_name.trim().toUpperCase() === first.branch.trim().toUpperCase(),
            );
            for (const p of pend) pendingById.set(p.id, p);
            for (const line of lines) {
              if (line.isPending) continue;
              const plan = matchPendingForLine(line, pend);
              if (plan.used.length > 0) linePlans.set(line, plan);
            }
          }

          // Baris yang benar-benar dimasukkan: line PENDING utuh; line
          // TERKIRIM yang melunasi pending hanya menyisakan kelebihannya
          // (bila qty file lebih besar dari sisa pending) sebagai baris baru.
          type InsertJob = { line: AggLine; id: string; qty: number; isExcess: boolean };
          const insertJobs: InsertJob[] = [];
          for (const line of lines) {
            const plan = linePlans.get(line);
            if (!line.isPending && plan && plan.used.length > 0) {
              if (plan.excessQty > 0)
                insertJobs.push({ line, id: uuid(), qty: plan.excessQty, isExcess: true });
            } else {
              insertJobs.push({ line, id: uuid(), qty: line.qty, isExcess: false });
            }
          }
          // Id baris dibuat di sisi klien supaya pemetaan hasil insert -> baris import
          // tidak bergantung pada urutan balikan PostgREST.
          insertedItemIds = insertJobs.map(({ id }) => id);
          const baseNotes = (line: AggLine): string | null =>
            [...new Set(line.rows.map((x) =>
              [x.ket && `Ket: ${x.ket}`, x.statusRequest && `Status request: ${x.statusRequest}`]
                .filter(Boolean).join(" | ")
            ).filter(Boolean))].join("\n") || null;
          const payload = insertJobs.map(({ line, id, qty, isExcess }) => {
            const notes = baseNotes(line);
            return {
              id,
              request_id: reqId,
              item_id: line.itemKey,
              qty_requested: qty,
              qty_approved: qty,
              qty_shipped: 0,
              // Barcode file ikut ke baris pending yang dilunasi (digabung di
              // bawah), jadi baris kelebihan tidak membawa barcode lagi —
              // kalau ikut dibawa, barcode yang sama tercatat dua kali.
              barcode: isExcess ? null : [...new Set(line.rows.map((x) => x.barcode).filter(Boolean))].join("\n") || null,
              item_type: line.rows[0].typeBarang || null,
              status_aset: line.rows[0].statusAset ? asetLabelOf(line.kodeKondisi) : null,
              // Resi sama seperti barcode: baris kelebihan tidak membawa
              // resi lagi supaya tidak tercatat dua kali.
              resi: isExcess ? null : joinResiText(line.rows.map((x) => x.resi)) || null,
              item_status: line.isPending ? "pending_sebagian" : "disetujui",
              notes: isExcess
                ? [notes, "Kelebihan qty dari pelunasan pending (bagian pending sudah dilunasi)."].filter(Boolean).join("\n")
                : notes,
            };
          });
          if (payload.length > 0) {
            const { error: itemsErr } = await supabase.from("request_items").insert(payload);
            if (itemsErr) throw new Error(itemsErr.message);
          }
          groupItemCount = payload.length;
          groupTotalQty = lines.reduce((s, l) => s + l.qty, 0);

          // Daftar kirim per (permintaan, kondisi) — pelunasan bisa menarget
          // permintaan lama lain dengan tiket yang sama (tiket terpecah).
          type ShipLine = { request_item_id: string; qty: number; resi: string };
          // Jalur tanpa potong stok: baris barcode pelunasan pending
          // dikumpulkan dulu, lalu ditandai+didaftarkan sekali bersama
          // baris baru terkirim (konsumsi kode berurutan, excess kebagian
          // kode berikutnya — bukan mengiris ulang dari awal).
          const noDeductBarcodeLines: {
            barcode: string | null;
            qty: number;
            itemId: string;
            kondisi: "BARU" | "RETUR" | "UNREADY";
          }[] = [];
          const shipGroups = new Map<
            string,
            {
              requestId: string;
              kode: KodeKondisi;
              lines: ShipLine[];
              // Pasangan barcode + qty per baris: penandaan terkirim dibatasi
              // sebanyak qty kirim (kirim sebagian tidak menandai semua kode).
              barcodePairs: { barcode: string; qty: number; itemId: string }[];
            }
          >();
          const addShip = (
            requestId: string,
            kode: KodeKondisi,
            shipLine: ShipLine,
            barcodes: string[] = [],
            itemId = ""
          ) => {
            const key = `${requestId}|${kode}`;
            const g = shipGroups.get(key) ?? { requestId, kode, lines: [], barcodePairs: [] };
            g.lines.push(shipLine);
            g.barcodePairs.push({ barcode: barcodes.join("\n"), qty: shipLine.qty, itemId });
            shipGroups.set(key, g);
          };

          // Lunasi baris pending yang cocok. Baris pending BUKAN dihapus bila
          // grup ini gagal sesudahnya — barangnya memang sudah dikirim, dan
          // RPC di bawah memvalidasi qty terhadap sisa (tidak bisa dobel).
          for (const [line, plan] of linePlans) {
            // SEMUA resi blok ikut (bukan hanya yang pertama): RPC kirim
            // menimpa kolom resi baris dengan resi jalur kirim ini.
            const lineResi = joinResiText(line.rows.map((x) => x.resi));
            const lineBarcodes = [...new Set(line.rows.map((x) => x.barcode).filter(Boolean))];
            for (const u of plan.used) {
              const pend = pendingById.get(u.pendingId);
              if (!pend) continue;
              // Gabung barcode file ke baris pending supaya unit yang dikirim terlacak.
              const mergedBarcode =
                [...new Set([...splitStoredCodes(pend.barcode), ...lineBarcodes])].join("\n") || null;
              const patch: Record<string, unknown> = {};
              if (mergedBarcode !== (pend.barcode ?? null)) {
                // Barcode digabung SETELAH kirim berhasil (jalur potong
                // stok) supaya grup gagal tidak meninggalkan mutasi parsial.
                if (deductStock) deferredPendingPatches.push({ id: pend.id, patch: { barcode: mergedBarcode } });
                else patch.barcode = mergedBarcode;
              }
              // Gabung resi file dengan resi lama baris pending, jangan
              // ditimpa: resi pengiriman sebelumnya tetap tercatat. Nilai
              // gabungan ini juga yang dikirim ke RPC kirim, karena RPC
              // menimpa kolom resi baris dengan resi jalur kirim.
              const mergedResi = joinResiText([pend.resi, lineResi]);
              if (u.needsApprove) {
                patch.item_status = "pending_sebagian";
                if (pend.qty_approved == null) patch.qty_approved = pend.qty_requested;
                // S-8: pelunasan otomatis baris menunggu_stok disengaja
                // (barangnya memang sudah dikirim) — tulis alasannya ke
                // catatan baris supaya jejaknya jelas.
                patch.notes = appendAutoApproveNote(pend.notes);
                groupAutoApprovedRows++;
              }
              if (!deductStock) {
                patch.qty_shipped = (Number(pend.qty_shipped ?? 0) || 0) + u.fulfillQty;
                patch.item_status = u.pendingSisaAfter <= 0 ? "terkirim" : "pending_sebagian";
                if (mergedResi && mergedResi !== (pend.resi ?? "")) patch.resi = mergedResi;
              }
              if (Object.keys(patch).length > 0) {
                const { error: updErr } = await supabase.from("request_items").update(patch).eq("id", pend.id);
                if (updErr) throw new Error(updErr.message);
              }
              if (!deductStock) {
                // Jalur tanpa potong stok (tidak ada transaksi OUT): unit yang
                // dilunasi tetap ditandai terkirim + barcode belum terdaftar
                // didaftarkan sebagai terkirim, tanpa id transaksi. Panggilan
                // ditunda ke cabang tanpa-potong di bawah supaya konsumsi
                // kode berurutan dengan baris excess/baru. Dibatasi sebanyak
                // qty yang dilunasi (u.fulfillQty).
                noDeductBarcodeLines.push({
                  barcode: mergedBarcode,
                  qty: u.fulfillQty,
                  itemId: line.itemKey,
                  kondisi: kondisiUnitOf(line.kodeKondisi),
                });
              }
              // Tanggal permintaan pemilik pending ikut tanggal file (aturan
              // yang sama seperti penggabungan tiket) supaya transaksi keluar
              // tercatat di tanggal pengiriman file, bukan tanggal batch lama.
              if (pend.request_id !== reqId && pend.request_date !== first.date) {
                const { error: dateErr } = await supabase
                  .from("requests")
                  .update({ request_date: first.date })
                  .eq("id", pend.request_id);
                if (dateErr) throw new Error(dateErr.message);
                dateChangedNote += ` Tanggal tiket pemilik pending sudah terlanjur diubah ke ${first.date} sebelum grup ini gagal.`;
              }
              if (deductStock) {
                addShip(
                  pend.request_id,
                  line.kodeKondisi,
                  {
                    request_item_id: pend.id,
                    qty: u.fulfillQty,
                    resi: mergedResi,
                  },
                  // Kode file dulu, baru kode lama baris pending.
                  [...lineBarcodes, ...splitStoredCodes(pend.barcode)],
                  line.itemKey
                );
              }
              groupFulfilledRows++;
              groupFulfilledQty += u.fulfillQty;
            }
          }

          if (deductStock) {
            // Kelompokkan item TERKIRIM (bukan PENDING) per kondisi:
            // RETUR/RETURN → STOK-RETUR, UNREADY → STOK-UNREADY, lainnya → STOK-BARU.
            for (const { line, id, qty, isExcess } of insertJobs) {
              if (line.isPending) continue;
              addShip(
                reqId,
                line.kodeKondisi,
                {
                  request_item_id: id,
                  qty,
                  // Baris kelebihan: resi file sudah tercatat di baris
                  // pending yang dilunasi — jangan dicatat dua kali.
                  resi: isExcess ? "" : joinResiText(line.rows.map((x) => x.resi)),
                },
                line.rows.map((x) => x.barcode).filter(Boolean),
                line.itemKey
              );
            }
            // T-1: kirim SEMUA grup dalam SATU transaksi atomik
            // (RPC ship_upload_groups, migrasi 20261210000004). Sebelumnya
            // tiap grup dipanggil terpisah lewat ship_request_items —
            // bila grup ke-2 gagal, grup ke-1 sudah commit (stok terpotong)
            // lalu catch menghapus baris permintaannya: transaksi OUT jadi
            // yatim tanpa baris yang menjelaskannya. Sekarang bila satu
            // grup gagal, SEMUA grup dibatalkan — tidak ada stok yang
            // terpotong setengah jalan.
            const shipPayload: {
              key: string;
              request_id: string;
              location_id: string;
              lines: { request_item_id: string; qty: number; resi: string }[];
              notes: string;
            }[] = [];
            for (const g of shipGroups.values()) {
              const locId = locByKondisi.get(g.kode);
              if (!locId) throw new Error(`Lokasi ${g.kode} belum ada di database.`);
              shipPayload.push({
                key: `${g.requestId}|${g.kode}`,
                request_id: g.requestId,
                location_id: locId,
                lines: g.lines,
                notes: `Upload dokumen pengiriman ${ticket ?? ""} (${g.kode})`.trim(),
              });
            }
            // Grup semua-PENDING tidak punya grup kirim: RPC menolak
            // daftar kosong dan dulu baris pending ikut ter-rollback
            // (audit 15 Des 2026). Lewati RPC — baris pending tetap masuk.
            let shipData: { key?: string; transaction_id?: string }[] | null = null;
            if (shouldCallShipRpc(deductStock, shipPayload.length)) {
              const { data, error: shipErr } = await supabase.rpc("ship_upload_groups", {
                p_groups: shipPayload,
                p_allow_negative: true,
              });
              if (shipErr) throw new Error(`Gagal kirim ${ticket ?? ""}: ${shipErr.message}`);
              shipData = data as { key?: string; transaction_id?: string }[] | null;
            }
            // Semua grup terkirim — catat supaya catch TIDAK PERNAH
            // menghapus baris-baris ini (lihat decideUploadRollback).
            shippedGroups = shipGroups.size;
            shippedItemIds = [
              ...insertJobs.filter((j) => !j.line.isPending).map((j) => j.id),
              ...[...linePlans.values()].flatMap((plan) => plan.used.map((u) => u.pendingId)),
            ];
            const txnByKey = new Map<string, string>();
            for (const r of (shipData ?? []) as { key?: string; transaction_id?: string }[]) {
              if (r.key && r.transaction_id) txnByKey.set(r.key, r.transaction_id);
            }
            // Best-effort: tandai barcode unit yang dikirim sebagai terkirim,
            // dan daftarkan barcode yang belum pernah terdaftar sebagai unit
            // terkirim supaya Daftar Barcode tahu keluar ke gerai mana.
            // Dibatasi sebanyak qty kirim per baris (kirim sebagian: hanya
            // kode yang benar-benar keluar yang ditandai), konsumsi kode
            // berurutan antar pasangan pending/excess (mode sequential).
            // R-1: kode yang tidak ketemu dikumpulkan untuk peringatan akhir.
            // Kirim berhasil: sekarang patch barcode pending boleh jalan.
            for (const dp of deferredPendingPatches) {
              const { error: patchErr } = await supabase
                .from("request_items")
                .update(dp.patch)
                .eq("id", dp.id);
              if (patchErr) {
                unmarkedFailed.push(`barcode baris pending (${patchErr.message})`);
              }
            }
            for (const g of shipGroups.values()) {
              const markedGroup = await markAndRegisterShippedBarcodesBestEffort(
                supabase,
                g.barcodePairs.map((bp) => ({
                  barcode: bp.barcode,
                  qty: bp.qty,
                  itemId: bp.itemId,
                  kondisi: kondisiUnitOf(g.kode),
                })),
                txnByKey.get(`${g.requestId}|${g.kode}`) ?? null,
                first.branch ?? null,
                {
                  mode: "sequential",
                  referensi: ticket,
                  scope: {
                    itemIds: [...new Set(g.barcodePairs.map((bp) => bp.itemId).filter(Boolean))],
                    kondisi: [kondisiUnitOf(g.kode)],
                  },
                }
              );
              if (markedGroup) {
                unmarkedUnknown.push(...markedGroup.unknown);
                unmarkedAlready.push(...markedGroup.alreadyShipped);
                unmarkedFailed.push(...(markedGroup.failed ?? []));
                unmarkedRegisterFailed.push(...(markedGroup.registerFailed ?? []));
                unmarkedRegisterConflict.push(...(markedGroup.registerConflict ?? []));
                registerErrorNote ??= markedGroup.registerError;
              }
            }
            if (hasPending) {
              const { error: hdrErr } = await supabase
                .from("requests")
                .update({ status: "disetujui_sebagian" })
                .eq("id", reqId);
              if (hdrErr) throw new Error(hdrErr.message);
            }
          } else {
            // Tandai selesai/pending tanpa ubah stok. Status dihitung dari
            // SELURUH barang permintaan (bukan hanya batch ini) supaya
            // permintaan gabungan tidak salah jadi "selesai" padahal masih
            // ada barang pending dari batch lama. Permintaan pemilik pending
            // yang dilunasi ikut dihitung ulang statusnya.
            for (const { line, id, qty } of insertJobs) {
              const { error: updErr } = await supabase
                .from("request_items")
                .update({
                  qty_shipped: line.isPending ? 0 : qty,
                  item_status: line.isPending ? "pending_sebagian" : "terkirim",
                })
                .eq("id", id);
              if (updErr) throw new Error(updErr.message);
            }
            // Baris TERKIRIM sudah ditandai qty_shipped di atas (tanpa
            // transaksi OUT): catch di bawah tidak boleh menghapusnya.
            shippedItemIds = [
              ...insertJobs.filter((j) => !j.line.isPending).map((j) => j.id),
              ...[...linePlans.values()].flatMap((plan) => plan.used.map((u) => u.pendingId)),
            ];
            // Tandai + daftarkan barcode terkirim jalur tanpa potong stok:
            // pelunasan pending (dikumpulkan di atas) lalu baris baru
            // terkirim termasuk excess, konsumsi kode berurutan per
            // barang+kondisi supaya tidak ada kode tertandai dua kali.
            const noDeductLines = [
              ...noDeductBarcodeLines,
              ...insertJobs
                .filter((j) => !j.line.isPending)
                .map((j) => ({
                  barcode:
                    [...new Set(j.line.rows.map((x) => x.barcode).filter(Boolean))].join("\n") ||
                    null,
                  qty: j.qty,
                  itemId: j.line.itemKey,
                  kondisi: kondisiUnitOf(j.line.kodeKondisi),
                })),
            ];
            if (noDeductLines.length > 0) {
              const markedNoDeduct = await markAndRegisterShippedBarcodesBestEffort(
                supabase,
                noDeductLines,
                null,
                first.branch ?? null,
                {
                  mode: "sequential",
                  referensi: ticket,
                  scope: {
                    itemIds: [...new Set(noDeductLines.map((l) => l.itemId).filter(Boolean))],
                    kondisi: [...new Set(noDeductLines.map((l) => l.kondisi))],
                  },
                }
              );
              if (markedNoDeduct) {
                unmarkedUnknown.push(...markedNoDeduct.unknown);
                unmarkedAlready.push(...markedNoDeduct.alreadyShipped);
                unmarkedFailed.push(...(markedNoDeduct.failed ?? []));
                unmarkedRegisterFailed.push(...(markedNoDeduct.registerFailed ?? []));
                unmarkedRegisterConflict.push(...(markedNoDeduct.registerConflict ?? []));
                registerErrorNote ??= markedNoDeduct.registerError;
              }
            }
            const affected = new Set<string>([reqId]);
            for (const plan of linePlans.values())
              for (const u of plan.used) affected.add(u.pendingRequestId);
            for (const rid of affected) {
              const allItems = await fetchAllPages<{ item_status: string }>((from, to) =>
                supabase
                  .from("request_items")
                  .select("item_status")
                  .eq("request_id", rid)
                  .order("id", { ascending: true })
                  .range(from, to)
              );
              const anyPending = allItems.some(
                (it) => it.item_status === "pending_sebagian" || it.item_status === "menunggu_stok",
              );
              const { error: hdrErr } = await supabase
                .from("requests")
                .update({ status: anyPending ? "disetujui_sebagian" : "selesai" })
                .eq("id", rid);
              if (hdrErr) throw new Error(hdrErr.message);
            }
          }
          groupOutcomes.push({
            success: true,
            shippedBeforeFail: false,
            merged,
            itemCount: groupItemCount,
            totalQty: groupTotalQty,
            fulfilledRows: groupFulfilledRows,
            fulfilledQty: groupFulfilledQty,
            autoApprovedRows: groupAutoApprovedRows,
          });
        } catch (e) {
          // T-1: rollback HANYA boleh menghapus baris yang BELUM dikirim.
          // Baris yang sudah terkirim (transaksi OUT tercatat, stok sudah
          // terpotong) TIDAK PERNAH dihapus — kalau dihapus, stok berkurang
          // tanpa baris permintaan yang menjelaskannya. Sejak RPC
          // ship_upload_groups bersifat atomik, gagal kirim berarti TIDAK
          // ADA grup yang terkirim; tapi bila kegagalan terjadi SETELAH
          // kirim berhasil, baris yang sudah terkirim dipertahankan dan
          // kegagalan ditandai jelas di hasil impor (shippedNote).
          const decision = decideUploadRollback({
            merged,
            requestId: reqId,
            insertedItemIds,
            shippedItemIds,
            shippedGroups,
          });
          let rollbackNote = "";
          if (decision.deleteRequest && reqId) {
            const { error: rbErr } = await supabase.from("requests").delete().eq("id", reqId);
            if (rbErr) {
              rollbackNote =
                " (Peringatan: draft tiket belum otomatis terhapus karena hak akses — mohon cek/hapus manual oleh Super Admin.)";
            }
          } else if (decision.deleteItemIds.length > 0) {
            const { error: rbErr } = await supabase
              .from("request_items")
              .delete()
              .in("id", decision.deleteItemIds);
            if (rbErr) {
              rollbackNote =
                " (Peringatan: sebagian baris draft belum otomatis terhapus — mohon cek tiket ini oleh Super Admin.)";
            }
          }
          const rawMsg = e instanceof Error ? e.message : "gagal";
          const fulfilledNote =
            groupFulfilledQty > 0
              ? ` (Catatan: ${groupFulfilledRows} barang pending sudah sempat terkirim ${groupFulfilledQty} unit sebelum gagal — tidak dibatalkan karena barangnya memang sudah dikirim.)`
              : "";
          const shippedNote = decision.shippedNote ? ` (${decision.shippedNote})` : "";
          groupOutcomes.push({
            success: false,
            shippedBeforeFail: shippedGroups > 0,
            merged,
            itemCount: groupItemCount,
            totalQty: groupTotalQty,
            fulfilledRows: groupFulfilledRows,
            fulfilledQty: groupFulfilledQty,
            autoApprovedRows: groupAutoApprovedRows,
          });
          failures.push({
            ticket: ticket ?? `baris grup ${n}`,
            // R-2: satu formatShipError (shipStock.ts) untuk semua halaman;
            // konteks dibangun dari peta id→nama + lokasi kanonis grup ini.
            detail:
              formatShipError(rawMsg.replace(/^Gagal kirim [A-Z0-9-]+:\s*/i, ""), {
                items: [...itemNameById.entries()].map(([item_id, name]) => ({
                  id: "",
                  item_id,
                  inventory_items: { name },
                })),
                locations: [...locByKondisi.entries()].map(([code, id]) => ({
                  id,
                  code,
                  name: code,
                })),
              }) + fulfilledNote + shippedNote + dateChangedNote + rollbackNote,
          });
        }
      }

      setFailList(failures);
      const {
        reqCount, mergedCount, itemCount, totalQty,
        fulfilledRows, fulfilledQty, autoApprovedRows,
      } = summarizeImportGroups(groupOutcomes);
      const failMsg = failures.length > 0 ? ` Gagal: ${failures.length} permintaan (lihat rincian di bawah).` : "";
      const dupMsg = skippedDup > 0 ? ` ${skippedDup} baris duplikat dilewati.` : "";
      const fulfilledMsg = fulfilledRows > 0 ? ` ${fulfilledRows} barang pending otomatis terkirim (${fulfilledQty} unit).` : "";
      const autoMsg = autoApprovedRows > 0 ? ` ${autoApprovedRows} baris menunggu_stok disetujui otomatis oleh upload dokumen (barang sudah terkirim).` : "";
      const minusMsg = minusAtConfirmRef.current.length > 0 ? ` Stok minus (dikonfirmasi saat impor): ${minusAtConfirmRef.current.map((w) => `${w.itemName} (${asetLabelOf(w.kondisi)}) sisa ${w.projected}`).join(", ")}.` : "";
      const emptyMsg = filteredRows.length === 0 ? " Tidak ada baris baru untuk diimpor." : "";
      // R-1: peringatkan sekali bila ada barcode yang tidak berhasil ditandai
      // terkirim (tidak dikenal / sudah terkirim) — impor tetap sukses.
      const barcodeWarn = formatUnmarkedBarcodeWarning({
        marked: [],
        unknown: [...new Set(unmarkedUnknown)],
        alreadyShipped: [...new Set(unmarkedAlready)],
        failed: [...new Set(unmarkedFailed)],
        registerFailed: [...new Set(unmarkedRegisterFailed)],
        registerConflict: [...new Set(unmarkedRegisterConflict)],
        ...(registerErrorNote ? { registerError: registerErrorNote } : {}),
      });
      if (barcodeWarn) toast.warning(barcodeWarn);
      setResult(
        `Berhasil: ${reqCount} permintaan baru${mergedCount > 0 ? `, ${mergedCount} permintaan digabung ke tiket yang sudah ada` : ""}, ${itemCount} baris barang (total qty ${totalQty}).${fulfilledMsg}${autoMsg}${minusMsg}${deductStock ? " Stok otomatis berkurang." : ""}${dupMsg}${emptyMsg}${failMsg}` +
          formatImportSheetNote(
            preview.sheetName,
            preview.sheetOptions.map((sh) => sh.name),
          )
      );
      if (failures.length > 0) toast.warning(`${failures.length} permintaan gagal — lihat rincian.`);
      else toast.success("Import selesai.");
      setPreview(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal mengimpor.");
    } finally {
      setImporting(false);
      setProgress("");
    }
  };

  const nameOf = (line: AggLine): string => line.itemName;

  return (
    <div>
      <PageHeader
        title="Upload Dokumen Pengiriman"
        description="Upload file Excel dokumen pengiriman — otomatis masuk sebagai data permintaan."
        actions={
          <Button variant="outline" className={DARK_OUTLINE_BTN} onClick={downloadTemplate}>
            <Download className="mr-1 h-4 w-4" /> Download Template
          </Button>
        }
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <GlassCard className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="font-display text-base font-extrabold text-white">File Excel</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <button
              type="button"
              aria-label="Pilih file Excel dokumen pengiriman"
              onClick={() => fileRef.current?.click()}
              className="flex w-full cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-white/10 bg-white/[0.05] p-8 text-center transition-colors hover:border-brand-500/50 hover:bg-brand-500/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
            >
              <FileSpreadsheet className="h-10 w-10 text-brand-200" />
              <span className="block text-sm text-white">
                {fileName || "Klik untuk pilih file .xlsx"}
              </span>
              <span className="block text-xs text-ink-300">Format mengikuti template dokumen pengiriman</span>
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xls"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
                e.target.value = "";
              }}
            />

            {preview && (
              <div className="space-y-3 rounded-xl border border-white/10 p-4">
                {(sheetOptions.length > 1 || preview.sheetName) && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-ink-300">Sheet diproses:</span>
                    {sheetOptions.length > 1 ? (
                      <select
                        value={preview.sheetName}
                        onChange={(e) => void changeSheet(e.target.value)}
                        className="rounded-xl border border-white/10 bg-white/10 px-2 py-1 font-semibold text-xs text-white"
                      >
                        {sheetOptions.map((sh) => (
                          <option key={sh.name} value={sh.name}>
                            {sh.name} — {sh.count} baris
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="font-bold text-white">{preview.sheetName}</span>
                    )}
                    {sheetOptions.length > 1 && (
                      <span className="text-warn-100">
                        File punya {sheetOptions.length} sheet berisi data — sistem memakai sheet terbaru; ganti
                        lewat dropdown bila perlu.
                      </span>
                    )}
                  </div>
                )}
                {/* Ringkasan baris yang dibaca — counter & tabel di bawah hanya
                    menghitung baris baru, jadi tanpa kalimat ini file yang
                    semuanya sudah ada di sistem terlihat seperti kosong. */}
                <div className="rounded-xl border border-white/10 bg-white/[0.05] p-3">
                  <p className="text-sm font-extrabold text-white">
                    {formatUploadPreviewSummary(
                      preview.sheetName,
                      preview.kept.length,
                      preview.skipped.length,
                    )}
                  </p>
                  {preview.kept.length === 0 && preview.skipped.length > 0 && (
                    <p className="mt-1 text-xs text-ink-300">
                      Tidak ada baris baru — file ini sudah pernah diimpor. Rincian barangnya ada
                      di bagian &ldquo;Sudah ada di sistem — dilewati&rdquo; di bawah; mengimpor
                      lagi tidak akan mengubah stok.
                    </p>
                  )}
                </div>
                <div className="grid grid-cols-4 gap-3 text-center">
                  <div>
                    <p className="tnum font-display text-[27px] font-extrabold leading-tight text-white">{preview.kept.length}</p>
                    <p className="text-xs font-extrabold uppercase tracking-wider text-ink-300">Baris diimpor</p>
                  </div>
                  <div>
                    <p className="tnum font-display text-[27px] font-extrabold leading-tight text-white">{preview.groups}</p>
                    <p className="text-xs font-extrabold uppercase tracking-wider text-ink-300">Permintaan</p>
                  </div>
                  <div>
                    <p className="tnum font-display text-[27px] font-extrabold leading-tight text-white">
                      {preview.lines.reduce((s, l) => s + l.qty, 0)}
                    </p>
                    <p className="text-xs font-extrabold uppercase tracking-wider text-ink-300">Total qty</p>
                  </div>
                  <div>
                    <p className={`tnum font-display text-[27px] font-extrabold leading-tight ${preview.unmatched.length > 0 ? "text-warn-100" : "text-brand-100"}`}>
                      {preview.unmatched.length}
                    </p>
                    <p className="text-xs font-extrabold uppercase tracking-wider text-ink-300">Barang baru</p>
                  </div>
                </div>

                {qtyBreakdown && (
                  <div className="rounded-xl border border-white/10 bg-white/[0.05] p-3 text-xs leading-relaxed text-ink-300">
                    <p>
                      Dari total{" "}
                      <span className="tnum font-semibold text-white">{qtyBreakdown.total} qty</span>:{" "}
                      <span className="tnum font-semibold text-ok-100">{qtyBreakdown.terkirim} akan terkirim</span>{" "}
                      {deductStock ? (
                        <>
                          (stok berkurang
                          {qtyBreakdown.perKondisi.length > 0 && (
                            <>
                              :{" "}
                              {qtyBreakdown.perKondisi
                                .map(([kode, q]) => `${kode} ${q}`)
                                .join(" · ")}
                            </>
                          )}
                          )
                        </>
                      ) : (
                        <>(dicatat terkirim — stok tidak berubah karena opsi &ldquo;Kurangi stok otomatis&rdquo; mati)</>
                      )}{" "}
                      •{" "}
                      <span className="tnum font-semibold text-warn-100">{qtyBreakdown.pending} PENDING</span>{" "}
                      (masuk Sisa Belum Terkirim, stok tidak berkurang).
                    </p>
                    {qtyBreakdown.pending > 0 && (
                      <p className="mt-1">
                        Barang PENDING tidak mengurangi stok dan tidak hilang — tercatat di menu{" "}
                        <span className="font-bold text-white">Sisa Belum Terkirim</span>, bisa dikirim
                        nanti setelah stok tersedia.
                      </p>
                    )}
                  </div>
                )}

                {preview.fulfillments.length > 0 && (
                  <div className="rounded-xl border border-ok-500/25 bg-ok-500/10 p-3">
                    <p className="flex items-center gap-2 text-sm font-semibold text-ok-100">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      {preview.fulfillments.length} barang pending akan otomatis terkirim
                    </p>
                    <p className="mt-1 text-xs text-ok-100">
                      Tiket + barang di file ini sama dengan yang masih di Sisa Belum Terkirim — baris
                      pending-nya dilunasi otomatis, bukan dibuat baris baru. Baris yang masih
                      menunggu_stok disetujui otomatis karena barangnya memang sudah terkirim
                      (alasannya ditulis di catatan baris).
                    </p>
                    <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs text-ok-100">
                      {preview.fulfillments.map((f, i) => (
                        <li key={`${f.ticket}-${f.itemName}-${f.kodeKondisi}-${i}`} className="flex flex-wrap gap-x-2">
                          <span className="font-mono">{f.ticket}</span>
                          <span className="font-bold text-white">{f.itemName}</span>
                          <span>({asetLabelOf(f.kodeKondisi)})</span>
                          <span className="tnum">
                            lunasi {f.fulfillQty}
                            {f.excessQty > 0 && ` · +${f.excessQty} baru terkirim`}
                            {f.pendingSisaAfter > 0 && ` · sisa pending ${f.pendingSisaAfter}`}
                            {f.needsApprove && ` · disetujui otomatis oleh upload dokumen — barang sudah terkirim`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {preview.dateRange && (
                  <p className="text-xs text-ink-300">
                    Tanggal pengiriman di file:{" "}
                    <span className="font-bold text-white">
                      {preview.dateRange.min === preview.dateRange.max
                        ? formatDate(preview.dateRange.min)
                        : `${formatDate(preview.dateRange.min)} – ${formatDate(preview.dateRange.max)}`}
                    </span>{" "}
                    — tanggal ini yang dipakai sebagai tanggal permintaan &amp; keluar stok.
                  </p>
                )}

                {deductStock && minusLoading && (
                  <div className="flex gap-2 rounded-xl bg-white/5 p-3 text-xs font-semibold text-ink-300">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>Mengecek stok saat ini…</div>
                  </div>
                )}
                {deductStock && minusWarnings && minusWarnings.length > 0 && (
                  <div className="rounded-xl border border-brand-500/25 bg-brand-500/10 p-3">
                    <p className="flex items-center gap-2 text-sm font-semibold text-brand-100">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      Stok akan minus — {minusWarnings.length} barang
                    </p>
                    <p className="mt-1 text-xs text-brand-100">
                      Stok barang ini tidak cukup untuk pengiriman di file. Impor tetap bisa jalan, tapi stok
                      akan tercatat minus — isi stok dulu atau periksa file bila tidak sesuai.
                      Proyeksi ini dihitung ulang dari saldo terbaru saat Import dan diminta
                      konfirmasi bila ada barang yang akan minus.
                    </p>
                    <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-xs text-brand-100">
                      {minusWarnings.map((w, i) => (
                        <li key={`${w.itemName}-${w.kondisi}-${i}`} className="flex flex-wrap gap-x-2">
                          <span className="font-bold text-white">{w.itemName}</span>
                          <span>({asetLabelOf(w.kondisi)})</span>
                          <span className="tnum">
                            Stok {w.stockNow} · keluar {w.qtyOut} · sisa {w.projected}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {deductStock && minusWarnings && minusWarnings.length === 0 && !minusLoading && (
                  <div className="flex gap-2 rounded-xl bg-ok-500/15 p-3 text-xs font-semibold text-ok-100">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <div>Stok cukup — tidak ada barang yang akan minus.</div>
                  </div>
                )}

                {/* Rincian qty per barang — dipakai untuk mengecek qty sudah sama dengan file */}
                <div className="max-h-72 overflow-auto rounded-xl border border-white/10">
                  <table className="w-full text-xs">
                    <thead className="sticky top-0 border-b border-white/10 bg-shell text-left text-xs font-semibold uppercase tracking-wide text-ink-300 backdrop-blur">
                      <tr>
                        <th className="px-2 py-1.5 font-medium">Nama barang</th>
                        <th className="px-2 py-1.5 font-medium">Status asset</th>
                        <th className="px-2 py-1.5 font-medium">Terkirim</th>
                        <th className="px-2 py-1.5 text-right font-medium">Qty</th>
                        <th className="px-2 py-1.5 text-right font-medium">Baris</th>
                        <th className="px-2 py-1.5 font-medium">Catatan</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.lines.map((l, i) => {
                        const qtyNote =
                          l.qtyFile === 0
                            ? `QTY kosong di file → dihitung ${l.qty} dari ${l.rowCount} baris/barcode`
                            : l.qty > l.qtyFile
                              ? `QTY file ${l.qtyFile} untuk ${l.rowCount} baris → dipakai ${l.qty} unit${l.qtySource === "barcode" ? " (mengikuti jumlah barcode)" : ""}`
                              : l.qty < l.rowCount
                                ? `QTY file ${l.qtyFile} dibagi ke ${l.rowCount} baris (blok di-merge)`
                                : "";
                        const tujuanNote = l.isPending
                          ? "Masuk Sisa Belum Terkirim — stok tidak berkurang"
                          : deductStock
                            ? `Keluar dari ${l.kodeKondisi}`
                            : "Dicatat terkirim — stok tidak berubah";
                        return (
                        <tr key={`${l.itemKey}-${l.kodeKondisi}-${l.isPending}-${i}`} className="border-t border-white/10 transition-colors hover:bg-white/5">
                          <td className="px-2 py-1.5 text-white">
                            {nameOf(l)}
                            {!preview.idByName.has(normalizeItemName(l.itemName)) && (
                              <span className="ml-1 text-warn-100">(baru)</span>
                            )}
                          </td>
                          <td className="px-2 py-1.5 text-ink-300">{asetLabelOf(l.kodeKondisi)}</td>
                          <td className="px-2 py-1.5 text-ink-300">{l.isPending ? "PENDING" : "TERKIRIM"}</td>
                          <td className="tnum px-2 py-1.5 text-right font-semibold text-white">{l.qty}</td>
                          <td className="tnum px-2 py-1.5 text-right text-ink-300">{l.rows.length}</td>
                          <td className={`px-2 py-1.5 ${l.isPending ? "text-warn-100" : "text-ink-300"}`}>
                            {tujuanNote}
                            {qtyNote && <span className="text-warn-100"> · {qtyNote}</span>}
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {preview.unmatched.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      {preview.unmatched.length} nama barang tidak ada di master:{" "}
                      {preview.unmatched.slice(0, 5).join(", ")}
                      {preview.unmatched.length > 5 && ` (+${preview.unmatched.length - 5} lainnya)`}.
                      {autoCreate ? " Akan dibuat otomatis." : " Aktifkan opsi buat-otomatis."}
                    </div>
                  </div>
                )}
                {preview.skipped.length > 0 && (
                  <div className="rounded-xl border border-warn-500/25 bg-warn-500/10 p-3">
                    <p className="flex items-center gap-2 text-sm font-semibold text-warn-100">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      Sudah ada di sistem — dilewati (tidak diimpor ulang)
                    </p>
                    <p className="mt-1 text-xs text-warn-100">
                      {preview.skipped.length} baris sudah ada di sistem (tiket + barang +
                      barcode/resi sama) → dilewati: baris{" "}
                      {preview.skipped.slice(0, 8).map((r) => r.rowNo).join(", ")}
                      {preview.skipped.length > 8 && `, +${preview.skipped.length - 8} lainnya`}.
                      Qty di bawah hanya untuk pengecekan — baris ini tidak diimpor ulang dan
                      stok tidak berubah.
                    </p>
                    <div className="mt-2 max-h-72 overflow-auto rounded-xl border border-white/10">
                      <table className="w-full text-xs">
                        <thead className="sticky top-0 border-b border-white/10 bg-shell text-left text-xs font-semibold uppercase tracking-wide text-ink-300 backdrop-blur">
                          <tr>
                            <th className="px-2 py-1.5 font-medium">Nama barang</th>
                            <th className="px-2 py-1.5 font-medium">Status asset</th>
                            <th className="px-2 py-1.5 text-right font-medium">Qty</th>
                            <th className="px-2 py-1.5 text-right font-medium">Baris</th>
                          </tr>
                        </thead>
                        <tbody>
                          {skippedGroups.map((g) => (
                            <tr
                              key={`${g.itemName}-${g.kodeKondisi}`}
                              className="border-t border-white/10 transition-colors hover:bg-white/5"
                            >
                              <td className="px-2 py-1.5 text-white">{g.itemName}</td>
                              <td className="px-2 py-1.5 text-ink-300">{g.statusLabel}</td>
                              <td className="tnum px-2 py-1.5 text-right font-semibold text-white">
                                {g.qty}
                              </td>
                              <td className="tnum px-2 py-1.5 text-right text-ink-300">
                                {g.rowCount}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot>
                          <tr className="border-t border-white/10">
                            <td className="px-2 py-1.5 font-bold text-white" colSpan={2}>
                              Total dilewati
                            </td>
                            <td className="tnum px-2 py-1.5 text-right font-semibold text-white">
                              {skippedGroups.reduce((s, g) => s + g.qty, 0)}
                            </td>
                            <td className="tnum px-2 py-1.5 text-right text-ink-300">
                              {preview.skipped.length}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>
                )}
                {preview.lines.some((l) => l.qtyFile > 0 && l.qty > l.qtyFile) && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      Ada barang yang jumlah baris/barcode-nya lebih banyak dari angka QTY di file, jadi qty
                      dinaikkan (tiap baris/barcode = 1 unit fisik):{" "}
                      {preview.lines
                        .filter((l) => l.qtyFile > 0 && l.qty > l.qtyFile)
                        .slice(0, 4)
                        .map((l) => `${l.itemName} (QTY file ${l.qtyFile} → ${l.qty})`)
                        .join(", ")}
                      . Cek kembali file bila memang tidak sesuai.
                    </div>
                  </div>
                )}
                {preview.rows.some((r) => !r.ticket) && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">
                        {preview.rows.filter((r) => !r.ticket).length} baris tidak punya NO TICKET
                      </span>{" "}
                      (baris {preview.rows.filter((r) => !r.ticket).slice(0, 8).map((r) => r.rowNo).join(", ")}
                      {preview.rows.filter((r) => !r.ticket).length > 8 ? ", …" : ""}) → akan dibuat jadi permintaan
                      terpisah per barang (nomor tiket otomatis). Tanpa nomor tiket, sistem hanya bisa
                      mengenali duplikat dari barcode — upload ulang file yang sama bisa menggandakan
                      qty baris ini. Isi NO TICKET di file supaya aman dan bisa digabung.
                    </div>
                  </div>
                )}
                {preview.rows.some((r) => !r.dateExplicit) && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      {preview.rows.filter((r) => !r.dateExplicit).length} baris tanpa tanggal di file (baris{" "}
                      {preview.rows.filter((r) => !r.dateExplicit).slice(0, 8).map((r) => r.rowNo).join(", ")}
                      {preview.rows.filter((r) => !r.dateExplicit).length > 8 ? ", …" : ""}) — sistem memakai
                      tanggal sheet \"{(preview.sheetName ?? "").trim()}\" untuk baris tersebut. Lengkapi kolom In
                      Progress Date bila tanggalnya beda.
                    </div>
                  </div>
                )}
                {preview.rows.some((r) => r.qtyUnreadable) && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      Kolom QTY tidak terbaca sebagai angka di baris{" "}
                      {preview.rows.filter((r) => r.qtyUnreadable).slice(0, 8).map((r) => r.rowNo).join(", ")}
                      {" "}(dianggap {preview.rows.filter((r) => r.qtyUnreadable).length} baris tanpa qty). Perbaiki
                      isi kolom QTY di file bila perlu.
                    </div>
                  </div>
                )}
                {preview.statusWarnings.unknownTerkirim.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">STATUS TERKIRIM tidak dikenal</span> — diperlakukan
                      sebagai PENDING (stok tidak terpotong) supaya tidak salah potong:{" "}
                      {preview.statusWarnings.unknownTerkirim
                        .map((w) => `"${w.value}" di baris ${w.rowNos.slice(0, 8).join(", ")}${w.rowNos.length > 8 ? ", …" : ""}`)
                        .join("; ")}
                      . Perbaiki isi kolom STATUS TERKIRIM di file bila maksudnya sudah terkirim
                      (tulis TERKIRIM atau PENDING).
                    </div>
                  </div>
                )}
                {preview.statusWarnings.unknownStatusAset.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">STATUS ASSET tidak dikenal</span> — diperlakukan
                      sebagai ASSET BARU (stok Baru yang terpotong):{" "}
                      {preview.statusWarnings.unknownStatusAset
                        .map((w) => `"${w.value}" di baris ${w.rowNos.slice(0, 8).join(", ")}${w.rowNos.length > 8 ? ", …" : ""}`)
                        .join("; ")}
                      . Tulis ASSET BARU / ASSET RETUR / ASSET UNREADY di file bila maksudnya lain.
                    </div>
                  </div>
                )}
                {preview.statusWarnings.emptyTerkirimRowNos.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      {preview.statusWarnings.emptyTerkirimRowNos.length} baris STATUS TERKIRIM-nya
                      kosong (baris{" "}
                      {preview.statusWarnings.emptyTerkirimRowNos.slice(0, 8).join(", ")}
                      {preview.statusWarnings.emptyTerkirimRowNos.length > 8 ? ", …" : ""}) —
                      dianggap TERKIRIM. Isi PENDING di file bila barangnya belum dikirim.
                    </div>
                  </div>
                )}
                {preview.missingColumns.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">
                        Kolom tidak ditemukan di sheet "{preview.sheetName}":{" "}
                        {preview.missingColumns.join(", ")}
                      </span>
                      . Akibatnya: tanpa NO TICKET semua baris jadi permintaan terpisah dan rawan
                      dobel; tanpa STATUS TERKIRIM semua baris dianggap TERKIRIM; tanpa STATUS
                      ASSET semua dianggap ASSET BARU; tanpa QTY qty dihitung dari barcode/jumlah
                      baris; tanpa TANGGAL dipakai tanggal sheet/hari ini. Tambahkan kolomnya di
                      file bila maksudnya lain.
                    </div>
                  </div>
                )}
                {preview.rows.some((r) => r.dateInvalid) && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">Tanggal tidak bisa dibaca / mustahil</span>{" "}
                      di baris{" "}
                      {preview.rows.filter((r) => r.dateInvalid).slice(0, 8)
                        .map((r) => `${r.rowNo} ("${r.dateInvalid}")`).join(", ")}
                      {preview.rows.filter((r) => r.dateInvalid).length > 8 ? ", …" : ""} — baris itu
                      memakai tanggal sheet/hari ini. Betulkan tanggalnya di file (mis. 31/02 tidak
                      ada) bila tanggal kirimnya harus persis.
                    </div>
                  </div>
                )}
                {preview.inactiveUnmatched.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-brand-500/15 p-3 text-xs font-semibold text-brand-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">
                        {preview.inactiveUnmatched.length} nama barang ADA di master tapi NONAKTIF:{" "}
                        {preview.inactiveUnmatched.slice(0, 10).join(", ")}
                      </span>
                      {preview.inactiveUnmatched.length > 10 ? "…" : ""}. Aktifkan dulu barangnya di
                      Master Barang atau betulkan nama di file — impor akan berhenti sampai ini
                      beres, dan barang nonaktif tidak dibuat ulang otomatis.
                    </div>
                  </div>
                )}
                {preview.droppedRows.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-brand-500/15 p-3 text-xs font-semibold text-brand-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">
                        {preview.droppedRows.length} baris file tidak bisa diproses
                      </span>{" "}
                      dan TIDAK akan masuk:{" "}
                      {preview.droppedRows
                        .slice(0, 8)
                        .map((d) => `baris ${d.rowNo} (${d.reason}${d.resi ? `, resi ${d.resi}` : ""}${d.barcode ? `, barcode ${d.barcode}` : ""})`)
                        .join("; ")}
                      {preview.droppedRows.length > 8 ? "; …" : ""}. Isi NAMA BARANG-nya di file lalu
                      upload ulang bila baris itu harus masuk.
                    </div>
                  </div>
                )}
                {preview.skippedSheets.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      <span className="font-semibold">{formatSkippedSheetsNote(preview.skippedSheets)}</span>{" "}
                      Periksa header kolomnya (harus ada NAMA BARANG dan QTY) bila sheet itu sebenarnya
                      berisi data pengiriman.
                    </div>
                  </div>
                )}
                {preview.sheetOptions.length > 1 && (
                  <div className="flex gap-2 rounded-xl border border-warn-500/30 bg-warn-500/10 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      File ini punya {preview.sheetOptions.length} sheet data. Yang diproses hanya{" "}
                      <span className="font-semibold">"{preview.sheetName}"</span>. Sheet lain belum
                      diimpor:{" "}
                      {preview.sheetOptions
                        .filter((sh) => sh.name !== preview.sheetName)
                        .map((sh) => `"${sh.name}" (${sh.count} baris)`)
                        .join(", ")}
                      — pilih sheet itu di pemilih sheet lalu impor lagi bila datanya juga harus masuk.
                    </div>
                  </div>
                )}
                {preview.dupsInFile.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-warn-500/15 p-3 text-xs font-semibold text-warn-100">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      {preview.dupsInFile.length} baris punya tiket + barang + barcode/resi sama di dalam file
                      (baris {preview.dupsInFile.slice(0, 8).map((r) => r.rowNo).join(", ")}). Baris tetap
                      diproses — hapus di Excel bila memang dobel.
                    </div>
                  </div>
                )}
                {preview.existingTickets.length > 0 && (
                  <div className="flex gap-2 rounded-xl bg-white/5 p-3 text-xs font-semibold text-ink-300">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <div>
                      Tiket {preview.existingTickets.slice(0, 5).join(", ")}
                      {preview.existingTickets.length > 5 && ` (+${preview.existingTickets.length - 5})`} sudah ada
                      di sistem. Baris yang identik dilewati; baris baru digabung ke permintaan yang sudah ada
                      (tiket + gerai sama)
                      {preview.mergeGroups > 0 && ` — ${preview.mergeGroups} grup akan digabung`}.
                    </div>
                  </div>
                )}
              </div>
            )}

            {result && (
              <div className="space-y-3">
                <div className="flex gap-2 rounded-xl border border-brand-500/25 bg-brand-500/10 p-3 text-sm font-semibold text-brand-100">
                  <CheckCircle2 className="h-5 w-5 shrink-0" />
                  <p>{result}</p>
                </div>
                {failList.length > 0 && (
                  <div className="rounded-xl border border-brand-500/25 bg-brand-500/10 p-3">
                    <p className="mb-2 text-sm font-semibold text-brand-100">
                      Rincian kegagalan ({failList.length}):
                    </p>
                    <ul className="max-h-64 space-y-1.5 overflow-y-auto text-sm text-brand-100">
                      {failList.map((f, i) => (
                        <li key={i} className="flex gap-2">
                          <span className="shrink-0 font-mono font-semibold text-brand-100">{f.ticket}:</span>
                          <span>{f.detail}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </GlassCard>

        <div className="space-y-4">
        <GlassCard>
          <CardHeader>
            <CardTitle className="font-display text-base font-extrabold text-white">Opsi Import</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={deductStock}
                onChange={(e) => setDeductStock(e.target.checked)}
                className="mt-1 accent-brand-600"
              />
              <span>
                <span className="block text-sm font-extrabold text-white">Kurangi stok otomatis</span>
                <span className="block text-xs text-ink-300">
                  Buat transaksi barang keluar untuk tiap pengiriman. Matikan jika dokumen sudah lama dan stok sudah sesuai.
                </span>
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={autoCreate}
                onChange={(e) => setAutoCreate(e.target.checked)}
                className="mt-1 accent-brand-600"
              />
              <span>
                <span className="block text-sm font-extrabold text-white">Buat barang baru otomatis</span>
                <span className="block text-xs text-ink-300">
                  Nama barang yang tidak cocok dengan master akan dibuatkan data barang baru.
                </span>
              </span>
            </label>
            <Button onClick={runImport} disabled={!preview || importing} className="w-full">
              <Upload className="mr-1 h-4 w-4" />
              {importing ? "Mengimpor…" : "Import ke Sistem"}
            </Button>
            {importing && progress && <p className="text-xs text-ink-300">{progress}</p>}
            <div className="text-xs text-ink-300">
              <Label className="mb-1 block text-xs font-extrabold uppercase tracking-wider text-white">Cara pakai</Label>
              1. Download template, isi datanya.
              <br />
              2. Upload file yang sudah terisi (sheet terbaru otomatis dipakai).
              <br />
              3. Cek tabel pratinjau — pastikan QTY per barang sudah sama dengan file, dan perhatikan
              peringatan stok minus bila ada. Saat Import, proyeksi minus dihitung ulang dari saldo
              terbaru dan diminta konfirmasi bila ada barang yang akan minus.
              <br />
              4. Klik Import.
            </div>
          </CardContent>
        </GlassCard>
        </div>
      </div>
    </div>
  );
}
