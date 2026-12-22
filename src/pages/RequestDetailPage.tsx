import { badgeDarkClass, requestItemStatusVariant, requestStatusVariant } from "../lib/statusColors";
import { useEffect, useMemo, useState } from "react";
import type { HTMLAttributes } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { CheckCircle2, Hourglass, ClipboardPaste, PackageCheck, Pencil, Printer, ScanLine, Scissors, Send, Trash2, XCircle } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { chunkArray } from "../lib/supabasePagination";
import { cn } from "../lib/utils";
import { buildSearchPattern } from "../lib/format";
import { useAuth } from "../context/AuthContext";
import { PageHeader } from "../components/PageHeader";
import { BarcodeScanner } from "../components/BarcodeScanner";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { EmptyState } from "../components/EmptyState";
import {
  formatStockMoveResult,
  needsStockMove,
  type StockMoveResult,
} from "../features/requests/itemCorrection";
import {
  describeItemDelete,
  formatDeleteItemResult,
} from "../features/requests/deleteItem";
import {
  formatUnmarkedBarcodeWarning,
  markAndRegisterShippedBarcodesBestEffort,
  type KondisiUnit,
} from "../features/requests/markShippedBarcodes";
import { RequestPrintSheet } from "../features/requests/RequestPrintSheet";
import { RequestAddItemDialog } from "../features/requests/RequestAddItemDialog";
import { RequestItemEditDialog } from "../features/requests/RequestItemEditDialog";
import { Skeleton } from "../components/ui/skeleton";
import { CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Textarea } from "../components/ui/textarea";
import {
  EXCEL_STATUS_ASET_LOKASI,
  REQUEST_STATUS_LABELS,
  REQUEST_ITEM_STATUS_LABELS,
  type ExcelStatusAset,
  type Request,
  type RequestItem,
  type StatusRequest,
} from "../types/database";
import {
  formatShipError,
  type StockByLocationMap,
} from "../features/requests/shipStock";
import {
  formatRequestStatus,
  parseRequestStatus,
  parseStatusAset,
} from "../lib/requestStatus";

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

const fmt = (n: number) => Number(n).toLocaleString("id-ID", { maximumFractionDigits: 3 });

interface StockMap {
  [itemId: string]: number;
}

interface StockByKind {
  baru: number;
  retur: number;
  unready: number;
}

/** Kode lokasi pemotong sesuai Status Asset baris. */
function cutKodeFor(statusAset: string | null | undefined): string {
  const up = (statusAset ?? "").toUpperCase();
  if (up.includes("UNREADY")) return "STOK-UNREADY";
  if (up.includes("RETUR") || up.includes("RETURN")) return "STOK-RETUR";
  return "STOK-BARU";
}

/** Kondisi unit barcode sesuai Status Asset baris. */
function kondisiUnitFor(statusAset: string | null | undefined): KondisiUnit {
  const kode = cutKodeFor(statusAset);
  return kode === "STOK-RETUR" ? "RETUR" : kode === "STOK-UNREADY" ? "UNREADY" : "BARU";
}

/** Kunci jenis dari AKHIRAN kode lokasi (mendukung gudang berkode awalan). */
function kindKeyFor(kode: string): keyof StockByKind | null {
  const c = (kode ?? "").toUpperCase();
  if (c.endsWith("-RETUR")) return "retur";
  if (c.endsWith("-UNREADY")) return "unready";
  if (c.endsWith("-BARU")) return "baru";
  return null;
}

export function RequestDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { user, hasPermission, isSuperAdmin } = useAuth();
  const [req, setReq] = useState<Request | null>(null);
  const [items, setItems] = useState<RequestItem[]>([]);
  const [stock, setStock] = useState<StockMap>({});
  // Stok per jenis (lokasi pemotong) — review & kirim harus melihat saldo
  // lokasi yang benar, bukan total semua lokasi.
  const [stockByKind, setStockByKind] = useState<Record<string, StockByKind>>({});
  const [locations, setLocations] = useState<{ id: string; code: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  // Edit item (superadmin) — revisi data per baris.
  const [editItem, setEditItem] = useState<RequestItem | null>(null);
  // K-4 (audit S-16): dropdown ganti barang TIDAK lagi memuat seluruh
  // master saat halaman dibuka — pencarian server-side (limit 15) saat
  // dialog edit dibuka, pola yang sama dengan searchGantiItems.
  const [eItemQuery, setEItemQuery] = useState("");
  const [eItemResults, setEItemResults] = useState<{ id: string; sku: string; name: string }[]>([]);
  const [eItemSearching, setEItemSearching] = useState(false);
  const [eItemId, setEItemId] = useState("");
  const [eBarcode, setEBarcode] = useState("");
  const [eSn, setESn] = useState("");
  const [eResi, setEResi] = useState("");
  const [eStatusReq, setEStatusReq] = useState<StatusRequest>("PENAMBAHAN");
  const [eDurasiPinjam, setEDurasiPinjam] = useState("");
  const [eStatusAset, setEStatusAset] = useState<ExcelStatusAset>("ASSET BARU");
  const [eKet, setEKet] = useState("");
  const [eReason, setEReason] = useState("");
  const [eSaving, setESaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RequestItem | null>(null);
  const [deletingRow, setDeletingRow] = useState(false);

  // Review state (admin gudang)
  const [approved, setApproved] = useState<Record<string, string>>({});
  const [rejectReason, setRejectReason] = useState("");
  const [showReject, setShowReject] = useState(false);
  const [warehouseNote, setWarehouseNote] = useState("");

  // Process state (helper)
  const [proc, setProc] = useState<Record<string, { barcode: string; sn: string; type: string }>>({});
  const [printMode, setPrintMode] = useState<"picklist" | "surat_jalan">("picklist");

  // Ship state (admin gudang)
  const [shipQty, setShipQty] = useState<Record<string, string>>({});
  const [shipResi, setShipResi] = useState<Record<string, string>>({});
  const [shipLocation, setShipLocation] = useState("");

  // Kirim cepat 1 pintu (super admin) — setujui + kirim sekaligus.
  const [quickQty, setQuickQty] = useState<Record<string, string>>({});
  const [quickResi, setQuickResi] = useState<Record<string, string>>({});
  const [quickBarcode, setQuickBarcode] = useState<Record<string, string>>({});
  const [quickSn, setQuickSn] = useState<Record<string, string>>({});
  // Checkbox pilih barang yang mau dikirim. Default: semua tercentang.
  // Yang tidak dicentang = tidak dikirim (stok kosong) → masuk Sisa Belum Terkirim.
  const [quickSelected, setQuickSelected] = useState<Record<string, boolean>>({});
  // Bulk paste barcode/SN sekaligus (satu per baris).
  const [bulkBarcode, setBulkBarcode] = useState("");
  const [bulkSn, setBulkSn] = useState("");
  // Scan kamera HP: "quick" = panel Kirim Cepat, "proc" = panel Proses Helper.
  const [scanTarget, setScanTarget] = useState<"quick" | "proc" | null>(null);

  // Tambah barang ke tiket yang masih diajukan (sering ada yang kelewat input).
  const [showAddItem, setShowAddItem] = useState(false);
  const [addQuery, setAddQuery] = useState("");
  const [addResults, setAddResults] = useState<{ id: string; sku: string; name: string }[]>([]);
  const [addSearching, setAddSearching] = useState(false);
  const [addItem, setAddItem] = useState<{ id: string; sku: string; name: string } | null>(null);
  const [addQty, setAddQty] = useState("1");
  const [addStatusAset, setAddStatusAset] = useState<ExcelStatusAset>("ASSET BARU");
  const [addSaving, setAddSaving] = useState(false);

  const applyBulk = () => {
    const barcodes = bulkBarcode.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const sns = bulkSn.split(/\r?\n/).map((s) => s.trim());
    if (barcodes.length === 0) {
      toast.error("Tempel dulu daftar barcode (satu per baris).");
      return;
    }
    if (barcodes.length > quickItems.length) {
      toast.error(`Barcode ${barcodes.length} melebihi jumlah baris (${quickItems.length}).`);
      return;
    }
    const nb: Record<string, string> = { ...quickBarcode };
    const ns: Record<string, string> = { ...quickSn };
    quickItems.forEach((x, i) => {
      if (i < barcodes.length) {
        nb[x.id] = barcodes[i];
        if (i < sns.length && sns[i]) ns[x.id] = sns[i];
      }
    });
    setQuickBarcode(nb);
    setQuickSn(ns);
    toast.success(`${barcodes.length} barcode ditempel ke baris 1-${barcodes.length}.`);
  };

  // Hasil scan kamera → isi barcode baris kosong pertama (Kirim Cepat).
  // Kalau semua baris sudah terisi, barcode ditampung ke kotak tempel massal.
  const handleScanQuick = (code: string) => {
    const target = quickItems.find(
      (x) => quickSelected[x.id] !== false && !(quickBarcode[x.id] ?? "").trim()
    );
    if (target) {
      setQuickBarcode((p) => ({ ...p, [target.id]: code }));
      toast.success(`Barcode masuk ke "${target.inventory_items?.name}".`);
    } else {
      setBulkBarcode((prev) => (prev.trim() ? `${prev.trim()}\n${code}` : code));
      toast.success(`Semua baris terisi — barcode ditampung ke kotak tempel.`);
    }
  };

  // Hasil scan kamera → isi barcode baris kosong pertama (Proses Helper).
  const handleScanProc = (code: string) => {
    const processable = items.filter((x) =>
      ["disetujui", "diproses", "siap", "pending_sebagian"].includes(x.item_status)
    );
    const target = processable.find((x) => !(proc[x.id]?.barcode ?? "").trim());
    if (!target) {
      toast.error("Semua baris proses sudah terisi barcode.");
      return;
    }
    setProc((prev) => ({
      ...prev,
      [target.id]: { ...(prev[target.id] ?? { barcode: "", sn: "", type: "" }), barcode: code },
    }));
    toast.success(`Barcode masuk ke "${target.inventory_items?.name}".`);
  };

  const handleScan = (code: string) => {
    if (scanTarget === "quick") handleScanQuick(code);
    else if (scanTarget === "proc") handleScanProc(code);
  };

  // Cari barang untuk ditambahkan ke tiket (toleran kapital/spasi/underscore).
  const searchAddItems = async (q: string) => {
    const pattern = buildSearchPattern(q);
    const { data, error } = await supabase
      .from("inventory_items")
      .select("id, sku, name")
      .eq("is_active", true)
      .or(`sku.ilike.${pattern},name.ilike.${pattern}`)
      .order("name")
      .limit(15);
    if (error) {
      setAddResults([]);
    } else {
      setAddResults((data ?? []) as { id: string; sku: string; name: string }[]);
    }
    setAddSearching(false);
  };

  const handleAddQueryChange = (q: string) => {
    setAddQuery(q);
    setAddItem(null);
    setAddSearching(true);
    if (q.trim().length < 2) {
      setAddResults([]);
      setAddSearching(false);
      return;
    }
    setTimeout(() => searchAddItems(q.trim()), 300);
  };

  // Cari barang pengganti untuk dialog edit item (K-4/S-16): server-side,
  // limit 15, pola sama dengan searchGantiItems/searchAddItems.
  const searchEditItems = async (q: string) => {
    const pattern = buildSearchPattern(q);
    const { data, error } = await supabase
      .from("inventory_items")
      .select("id, sku, name")
      .eq("is_active", true)
      .or(`sku.ilike.${pattern},name.ilike.${pattern}`)
      .order("name")
      .limit(15);
    if (error) {
      setEItemResults([]);
    } else {
      setEItemResults((data ?? []) as { id: string; sku: string; name: string }[]);
    }
    setEItemSearching(false);
  };

  const handleEditItemQueryChange = (q: string) => {
    setEItemQuery(q);
    // Ketikan baru membatalkan pilihan sebelumnya (seperti dialog tambah
    // barang); simpan jatuh kembali ke item asal bila tidak ada yang dipilih.
    setEItemId("");
    setEItemSearching(true);
    if (q.trim().length < 2) {
      setEItemResults([]);
      setEItemSearching(false);
      return;
    }
    setTimeout(() => searchEditItems(q.trim()), 300);
  };

  const submitAddItem = async () => {
    if (!req || !id || !addItem) return;
    const qty = Number(addQty);
    if (!(qty > 0)) {
      toast.error("Qty harus lebih dari 0.");
      return;
    }
    setAddSaving(true);
    try {
      const { error } = await supabase.from("request_items").insert({
        request_id: id,
        item_id: addItem.id,
        qty_requested: qty,
        status_aset: addStatusAset,
      });
      if (error) throw new Error(error.message);
      toast.success(`"${addItem.name}" ditambahkan ke tiket.`);
      setShowAddItem(false);
      setAddQuery("");
      setAddResults([]);
      setAddItem(null);
      setAddQty("1");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menambah barang.");
    } finally {
      setAddSaving(false);
    }
  };

  const canReview = hasPermission("requests.review");
  const canProcess = hasPermission("requests.process");

  /** Sisa stok barang pada lokasi pemotong (sesuai Status Asset baris). */
  const availableFor = (x: RequestItem): number => {
    const kode = cutKodeFor(x.status_aset);
    const key = kindKeyFor(kode);
    return key ? stockByKind[x.item_id]?.[key] ?? 0 : 0;
  };

  const load = async () => {
    if (!id) return;
    setLoading(true);
    try {
      const [{ data: r, error: rErr }, { data: it, error: itErr }] = await Promise.all([
        supabase.from("requests").select("*").eq("id", id).single(),
        supabase
          .from("request_items")
          .select("*, inventory_items(sku, name, brand)")
          .eq("request_id", id)
          .order("created_at"),
      ]);
      if (rErr) throw new Error(rErr.message);
      if (itErr) throw new Error(itErr.message);
      setReq(r as Request);
      const its = (it ?? []) as RequestItem[];
      setItems(its);

      // Stok tersedia per barang + per jenis lokasi (untuk panel review/kirim).
      const itemIds = [...new Set(its.map((x) => x.item_id))];
      if (itemIds.length > 0) {
        const m: StockMap = {};
        const byKind: Record<string, StockByKind> = {};
        for (const batch of chunkArray(itemIds, 100)) {
          const { data: bal } = await supabase
            .from("inventory_balances")
            .select("item_id, qty, locations(code)")
            .in("item_id", batch);
          for (const b of (bal ?? []) as {
            item_id: string;
            qty: number | string;
            locations: { code: string } | { code: string }[] | null;
          }[]) {
            const qty = Number(b.qty) || 0;
            m[b.item_id] = (m[b.item_id] ?? 0) + qty;
            const loc = Array.isArray(b.locations) ? b.locations[0] : b.locations;
            const kode = loc?.code ?? "";
            const k = kindKeyFor(kode);
            // Lokasi non-kondisi (bukan *-BARU/RETUR/UNREADY) tidak dihitung
            // sebagai stok siap pakai; tetap masuk total semua lokasi.
            if (!k) continue;
            const cur = byKind[b.item_id] ?? { baru: 0, retur: 0, unready: 0 };
            cur[k] += qty;
            byKind[b.item_id] = cur;
          }
        }
        setStock(m);
        setStockByKind(byKind);
      }

      const { data: locs } = await supabase
        .from("locations")
        .select("id, code, name")
        .eq("is_active", true)
        .order("code")
        .limit(100);
      const locList = (locs ?? []) as { id: string; code: string; name: string }[];
      setLocations(locList);

      // Pilih lokasi kirim default sesuai status_aset item yang belum terkirim.
      if (!shipLocation && locList.length > 0) {
        const firstPending = its.find(
          (x) => (x.qty_approved ?? 0) - (x.qty_shipped ?? 0) > 0 && x.item_status !== "ditolak"
        );
        const asetUpper = (firstPending?.status_aset ?? its[0]?.status_aset ?? "").toUpperCase();
        const targetCode = asetUpper.includes("RETUR")
          ? "STOK-RETUR"
          : asetUpper.includes("UNREADY")
            ? "STOK-UNREADY"
            : "STOK-BARU";
        const defLoc = locList.find((l) => l.code.toUpperCase() === targetCode);
        // R-6f: tanpa fallback ke lokasi pertama — bila lokasi STOK-* yang
        // cocok tidak ada, shipLocation dibiarkan kosong (RPC mengabaikan
        // parameter lokasi; lokasi potong dihitung dari Status Aset).
        if (defLoc) setShipLocation(defLoc.id);
      }

      // Prefill state.
      const a: Record<string, string> = {};
      const p: Record<string, { barcode: string; sn: string; type: string }> = {};
      const q: Record<string, string> = {};
      const qq: Record<string, string> = {};
      const qb: Record<string, string> = {};
      const qs: Record<string, string> = {};
      for (const x of its) {
        a[x.id] = x.qty_approved != null ? String(x.qty_approved) : String(x.qty_requested);
        p[x.id] = {
          barcode: x.barcode ?? "",
          sn: x.serial_number ?? "",
          type: x.item_type ?? "",
        };
        const sisa = (x.qty_approved ?? 0) - (x.qty_shipped ?? 0);
        q[x.id] = sisa > 0 ? String(sisa) : "";
        // Kirim cepat: default qty = sisa permintaan (belum terkirim).
        const sisaReq = Number(x.qty_requested ?? 0) - Number(x.qty_shipped ?? 0);
        qq[x.id] = sisaReq > 0 ? String(sisaReq) : "";
        qb[x.id] = x.barcode ?? "";
        qs[x.id] = x.serial_number ?? "";
      }
      setApproved(a);
      setProc(p);
      setShipQty(q);
      setQuickQty(qq);
      setQuickBarcode(qb);
      setQuickSn(qs);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal memuat permintaan.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const pendingItems = useMemo(
    () => items.filter((x) => (x.qty_approved ?? 0) - (x.qty_shipped ?? 0) > 0 && x.item_status !== "ditolak"),
    [items]
  );

  // Saldo per barang + lokasi untuk formatShipError (R-2): dipetakan dari
  // stockByKind (baru/retur/unready) lewat akhiran kode lokasi.
  const stockByLoc = useMemo(() => {
    const m: StockByLocationMap = {};
    for (const loc of locations) {
      const k = kindKeyFor(loc.code);
      if (!k) continue;
      for (const [itemId, byKind] of Object.entries(stockByKind)) {
        m[`${itemId}|${loc.id}`] = byKind[k] ?? 0;
      }
    }
    return m;
  }, [locations, stockByKind]);

  // Item yang bisa dikirim cepat: belum terkirim & tidak ditolak.
  const quickItems = useMemo(
    () => items.filter((x) => !["terkirim", "ditolak"].includes(x.item_status ?? "")),
    [items]
  );

  // ---------- KIRIM CEPAT 1 PINTU (super admin) ----------
  // Langsung kirim tanpa step setujui terpisah. Resi & barcode wajib, SN opsional.
  const submitQuickShip = async () => {
    if (!req || !id) return;
    // Hanya item yang dicentang yang dikirim. Yang tidak dicentang = stok kosong → sisa belum terkirim.
    const isSelected = (itemId: string) => quickSelected[itemId] !== false;
    const lines = quickItems
      .filter((x) => isSelected(x.id))
      .map((x) => ({
        request_item_id: x.id,
        qty: Number(quickQty[x.id] || 0),
        resi: (quickResi[x.id] || "").trim(),
        barcode: (quickBarcode[x.id] || "").trim(),
        serial_number: (quickSn[x.id] || "").trim(),
      }))
      .filter((l) => l.qty > 0);
    if (lines.length === 0) {
      toast.error("Isi qty kirim minimal satu item.");
      return;
    }
    for (const l of lines) {
      const x = quickItems.find((p) => p.id === l.request_item_id)!;
      const sisa = Number(x.qty_requested ?? 0) - Number(x.qty_shipped ?? 0);
      if (l.qty > sisa) {
        toast.error(`Qty kirim "${x.inventory_items?.name}" melebihi sisa ${fmt(sisa)}.`);
        return;
      }
      if (!l.resi) {
        toast.error(`No resi wajib diisi untuk "${x.inventory_items?.name}".`);
        return;
      }
      if (!l.barcode) {
        toast.error(`Barcode wajib diisi untuk "${x.inventory_items?.name}".`);
        return;
      }
      const tersedia = availableFor(x);
      if (l.qty > tersedia) {
        toast.error(
          `Stok ${cutKodeFor(x.status_aset)} untuk "${x.inventory_items?.name}" hanya ${fmt(
            tersedia
          )}. Kurangi qty atau lepas centang agar masuk Sisa Belum Terkirim.`
        );
        return;
      }
    }
    setBusy(true);
    try {
      // Kumpulkan ID item yang tidak dicentang (stok kosong) → masuk Sisa Belum Terkirim.
      const skipIds = quickItems
        .filter((x) => quickSelected[x.id] === false)
        .map((x) => x.id);
      const { data, error } = await supabase.rpc("quick_ship_request", {
        p_request_id: id,
        p_lines: lines,
        p_notes: `Kirim cepat ${req.request_number} ke ${req.branch_name}`,
        p_skip_ids: skipIds.length > 0 ? skipIds : null,
      });
      if (error) throw new Error(error.message);
      // Best-effort: tandai barcode unit yang dikirim sebagai terkirim,
      // dan daftarkan barcode yang belum pernah terdaftar sebagai unit
      // terkirim supaya Daftar Barcode tahu keluar ke gerai mana.
      // RPC mengembalikan id transaksi OUT (uuid); tidak memblokir bila gagal.
      // Dibatasi sebanyak qty kirim per baris (kirim sebagian: hanya kode
      // yang benar-benar keluar yang ditandai, sisanya tetap di gudang).
      // R-1: kode yang tidak dikenal / sudah terkirim / gagal didaftarkan
      // diperingatkan dengan menyebut kodenya (pengiriman tetap sukses).
      const markedQuick = await markAndRegisterShippedBarcodesBestEffort(
        supabase,
        lines.map((l) => {
          const x = quickItems.find((p) => p.id === l.request_item_id)!;
          return {
            barcode: l.barcode,
            qty: l.qty,
            itemId: x.item_id,
            kondisi: kondisiUnitFor(x.status_aset),
          };
        }),
        typeof data === "string" ? data : null,
        req.branch_name ?? null,
        { referensi: req.ticket_no || null }
      );
      const warnQuick = markedQuick ? formatUnmarkedBarcodeWarning(markedQuick) : null;
      if (warnQuick) toast.warning(warnQuick);
      toast.success("Barang berhasil dikirim.");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal kirim cepat.");
    } finally {
      setBusy(false);
    }
  };

  // ---------- REVIEW (admin gudang) ----------
  const submitReview = async (decision: "approve" | "reject") => {
    if (!req || !id) return;
    if (decision === "reject" && !rejectReason.trim()) {
      toast.error("Alasan penolakan wajib diisi.");
      return;
    }
    setBusy(true);
    // R-4: laporkan item mana yang berhasil/gagal, bukan toast umum —
    // loop berhenti di item pertama yang gagal, jadi nama item yang sudah
    // tersimpan dicatat di sini untuk disebut di pesan error.
    const reviewedNames: string[] = [];
    try {
      if (decision === "reject") {
        const { error } = await supabase
          .from("requests")
          .update({
            status: "ditolak",
            reviewed_by: user?.id ?? null,
            reviewed_at: new Date().toISOString(),
            rejection_reason: rejectReason.trim(),
          })
          .eq("id", id);
        if (error) throw new Error(error.message);
        const { error: itemErr } = await supabase
          .from("request_items")
          .update({ item_status: "ditolak", qty_approved: 0 })
          .eq("request_id", id);
        if (itemErr) throw new Error(itemErr.message);
      } else {
        // Validasi qty approve per item.
        let needNote = false;
        for (const x of items) {
          const q = Number(approved[x.id]);
          if (!(q >= 0) || q > Number(x.qty_requested)) {
            throw new Error(`Qty setuju "${x.inventory_items?.name}" harus 0–${fmt(Number(x.qty_requested))}.`);
          }
          if (q > 0 && q < Number(x.qty_requested)) needNote = true;
        }
        if (needNote && !warehouseNote.trim()) {
          throw new Error("Keterangan gudang wajib diisi bila ada item yang disetujui sebagian.");
        }
        for (const x of items) {
          const q = Number(approved[x.id]);
          const minta = Number(x.qty_requested);
          const itemName = x.inventory_items?.name ?? "barang";
          if (q > 0 && q < minta) {
            // Approve sebagian: baris asli jadi qty yg disetujui,
            // sisanya jadi baris pending "menunggu_stok" + keterangan gudang.
            const sisaQty = minta - q;
            const { error: updErr } = await supabase
              .from("request_items")
              .update({
                qty_requested: q,
                qty_approved: q,
                item_status: "disetujui",
              })
              .eq("id", x.id);
            if (updErr) throw new Error(`Gagal menyimpan review untuk "${itemName}": ${updErr.message}`);
            const { error: insErr } = await supabase.from("request_items").insert({
              request_id: x.request_id,
              item_id: x.item_id,
              qty_requested: sisaQty,
              qty_approved: null,
              qty_shipped: 0,
              item_type: x.item_type ?? null,
              status_aset: x.status_aset ?? null,
              item_status: "menunggu_stok",
              notes: `Menunggu stok: ${warehouseNote.trim()}`,
            });
            if (insErr) throw new Error(`Gagal menyimpan sisa menunggu stok untuk "${itemName}": ${insErr.message}`);
            reviewedNames.push(itemName);
          } else {
            const { error } = await supabase
              .from("request_items")
              .update({
                qty_approved: q,
                item_status: q > 0 ? "disetujui" : "ditolak",
              })
              .eq("id", x.id);
            if (error) throw new Error(`Gagal menyimpan review untuk "${itemName}": ${error.message}`);
            reviewedNames.push(itemName);
          }
        }
        const allFull = items.every((x) => Number(approved[x.id]) >= Number(x.qty_requested));
        const anyApproved = items.some((x) => Number(approved[x.id]) > 0);
        const status = !anyApproved ? "ditolak" : allFull ? "disetujui" : "disetujui_sebagian";
        const { error } = await supabase
          .from("requests")
          .update({
            status,
            reviewed_by: user?.id ?? null,
            reviewed_at: new Date().toISOString(),
          })
          .eq("id", id);
        if (error) throw new Error(error.message);
        toast.success(
          status === "disetujui"
            ? "Permintaan disetujui penuh."
            : status === "disetujui_sebagian"
              ? "Disetujui sebagian — sisa masuk dashboard Sisa Belum Terkirim."
              : "Permintaan ditolak (semua qty 0)."
        );
      }
      await load();
      setShowReject(false);
    } catch (e) {
      const base = e instanceof Error ? e.message : "Gagal menyimpan review.";
      toast.error(
        reviewedNames.length > 0
          ? `${base} (Berhasil disimpan sebelum gagal: ${reviewedNames.join(", ")}.)`
          : base
      );
    } finally {
      setBusy(false);
    }
  };

  // Setujui item yang menunggu stok (stok sudah datang).
  const approvePendingStock = async (itemId: string, qty: number) => {
    if (!window.confirm(`Setujui ${fmt(qty)} unit yang menunggu stok?`)) return;
    setBusy(true);
    try {
      const { error } = await supabase
        .from("request_items")
        .update({ qty_approved: qty, item_status: "disetujui", updated_at: new Date().toISOString() })
        .eq("id", itemId);
      if (error) throw new Error(error.message);
      if (req && ["selesai", "ditolak", "diajukan"].includes(req.status)) {
        const { error: reqErr } = await supabase
          .from("requests")
          .update({ status: "disetujui_sebagian", updated_at: new Date().toISOString() })
          .eq("id", req.id);
        if (reqErr) throw new Error(reqErr.message);
      }
      toast.success("Item disetujui — siap diproses helper.");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menyetujui.");
    } finally {
      setBusy(false);
    }
  };

  // ---------- PROSES (helper) ----------
  const saveProcessItem = async (itemId: string, markReady: boolean) => {
    const p = proc[itemId];
    if (!p) return;
    if (!p.barcode.trim()) {
      toast.error("Barcode wajib diisi.");
      return;
    }
    setBusy(true);
    try {
      const { error } = await supabase
        .from("request_items")
        .update({
          barcode: p.barcode.trim(),
          serial_number: p.sn.trim() || null,
          item_type: p.type.trim() || null,
          item_status: markReady ? "siap" : "diproses",
          processed_by: user?.id ?? null,
        })
        .eq("id", itemId);
      if (error) throw new Error(error.message);
      if (req && ["disetujui", "disetujui_sebagian"].includes(req.status)) {
        await supabase.from("requests").update({ status: "diproses" }).eq("id", req.id);
      }
      toast.success(markReady ? "Item ditandai siap kirim." : "Proses item disimpan.");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menyimpan.");
    } finally {
      setBusy(false);
    }
  };

  // Simpan semua baris yang sudah terisi barcode sekaligus (mode cepat Helper).
  const saveAllProcessItems = async () => {
    const processable = items.filter((x) =>
      ["disetujui", "diproses", "siap", "pending_sebagian"].includes(x.item_status)
    );
    const filled = processable.filter((x) => (proc[x.id]?.barcode ?? "").trim().length > 0);
    if (filled.length === 0) {
      toast.error("Isi minimal satu barcode terlebih dahulu.");
      return;
    }
    setBusy(true);
    // R-4: laporkan item mana yang berhasil/gagal, bukan toast umum.
    const savedNames: string[] = [];
    try {
      for (const x of filled) {
        const p = proc[x.id];
        const { error } = await supabase
          .from("request_items")
          .update({
            barcode: p.barcode.trim(),
            serial_number: p.sn.trim() || null,
            item_type: p.type.trim() || null,
            item_status: "siap",
            processed_by: user?.id ?? null,
          })
          .eq("id", x.id);
        if (error) {
          throw new Error(
            `Gagal menyimpan "${x.inventory_items?.name ?? "barang"}": ${error.message}`
          );
        }
        savedNames.push(x.inventory_items?.name ?? "barang");
      }
      if (req && ["disetujui", "disetujui_sebagian"].includes(req.status)) {
        await supabase.from("requests").update({ status: "diproses" }).eq("id", req.id);
      }
      toast.success(`${filled.length} item berhasil disimpan & ditandai Siap Kirim.`);
      await load();
    } catch (e) {
      const base = e instanceof Error ? e.message : "Gagal menyimpan semua item.";
      toast.error(
        savedNames.length > 0
          ? `${base} (Berhasil disimpan sebelum gagal: ${savedNames.join(", ")}.)`
          : base
      );
    } finally {
      setBusy(false);
    }
  };

  // ---------- KIRIM (admin gudang) ----------
  const submitShip = async () => {
    if (!req || !id) return;
    const lines = pendingItems
      .map((x) => ({
        request_item_id: x.id,
        qty: Number(shipQty[x.id] || 0),
        resi: (shipResi[x.id] || "").trim(),
      }))
      .filter((l) => l.qty > 0);
    if (lines.length === 0) {
      toast.error("Isi qty kirim minimal satu item.");
      return;
    }
    for (const l of lines) {
      const x = pendingItems.find((p) => p.id === l.request_item_id)!;
      const sisa = (x.qty_approved ?? 0) - (x.qty_shipped ?? 0);
      if (l.qty > sisa) {
        toast.error(`Qty kirim "${x.inventory_items?.name}" melebihi sisa ${fmt(sisa)}.`);
        return;
      }
      const tersedia = availableFor(x);
      if (l.qty > tersedia) {
        toast.error(
          `Stok ${cutKodeFor(x.status_aset)} untuk "${x.inventory_items?.name}" hanya ${fmt(
            tersedia
          )}. Kurangi qty kirim atau pindahkan stok ke lokasi tersebut dulu.`
        );
        return;
      }
    }
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc("ship_request_items", {
        p_request_id: id,
        // RPC menentukan lokasi potong dari Status Asset tiap baris; parameter
        // ini hanya dipertahankan untuk kompatibilitas signature (R-6f: tanpa
        // fallback ke locations[0]).
        p_location_id: shipLocation || null,
        p_lines: lines,
        p_notes: `Pengiriman ${req.request_number} ke ${req.branch_name}`,
      });
      if (error) throw new Error(error.message);
      // Best-effort: tandai barcode unit yang dikirim sebagai terkirim,
      // dan daftarkan barcode yang belum pernah terdaftar sebagai unit
      // terkirim supaya Daftar Barcode tahu keluar ke gerai mana.
      // `data` = id transaksi OUT (uuid). Barcode diambil dari kolom
      // `barcode` baris request_items yang dikirim (bisa banyak, dipisah \n).
      // Dibatasi sebanyak qty kirim per baris (kirim sebagian: hanya kode
      // yang benar-benar keluar yang ditandai, sisanya tetap di gudang).
      // R-1: kode yang tidak dikenal / sudah terkirim / gagal didaftarkan
      // diperingatkan dengan menyebut kodenya (pengiriman tetap sukses).
      const markedShip = await markAndRegisterShippedBarcodesBestEffort(
        supabase,
        lines.map((l) => {
          const x = pendingItems.find((p) => p.id === l.request_item_id)!;
          return {
            barcode: x.barcode,
            qty: l.qty,
            itemId: x.item_id,
            kondisi: kondisiUnitFor(x.status_aset),
          };
        }),
        typeof data === "string" ? data : null,
        req.branch_name ?? null,
        { referensi: req.ticket_no || null }
      );
      const warnShip = markedShip ? formatUnmarkedBarcodeWarning(markedShip) : null;
      if (warnShip) toast.warning(warnShip);
      // R-6b: tampilkan nomor dokumen (OUT-…) bukan potongan UUID transaksi.
      let docLabel = "Berhasil dikirim.";
      if (typeof data === "string") {
        const { data: txn } = await supabase
          .from("inventory_transactions")
          .select("doc_number")
          .eq("id", data)
          .maybeSingle();
        const docNo = (txn as { doc_number?: string | null } | null)?.doc_number;
        if (docNo) docLabel = `Berhasil dikirim. Transaksi ${docNo} tercatat.`;
      }
      toast.success(docLabel);
      await load();
    } catch (e) {
      toast.error(
        formatShipError(e instanceof Error ? e.message : "Gagal mengirim.", {
          items,
          locations,
          stock,
          stockByLoc,
        })
      );
    } finally {
      setBusy(false);
    }
  };

  const handlePrint = (mode: "picklist" | "surat_jalan") => {
    setPrintMode(mode);
    setTimeout(() => window.print(), 50);
  };

  // Buka dialog edit item (superadmin).
  const openItemEdit = (x: RequestItem) => {
    const snList: string[] = [];
    const srList: string[] = [];
    const ketList: string[] = [];
    for (const n of (x.notes ?? "").split("\n")) {
      for (const p of n.split("|").map((s) => s.trim())) {
        const ketM = p.match(/^Ket:\s*(.+)$/i);
        const srM = p.match(/^Status request:\s*(.+)$/i);
        if (ketM) snList.push(ketM[1].trim());
        else if (srM) srList.push(srM[1].trim());
        else if (p) ketList.push(p);
      }
    }
    if (snList.length === 0 && x.serial_number) {
      for (const s of x.serial_number.split("\n").map((v) => v.trim()).filter(Boolean)) {
        snList.push(s);
      }
    }
    setEditItem(x);
    setEItemId(x.item_id);
    // Prefill pencarian: barang saat ini tampil sebagai "terpilih"; ketik
    // untuk mencari pengganti (server-side, limit 15).
    setEItemQuery(x.inventory_items?.name ?? "");
    setEItemResults([]);
    setEItemSearching(false);
    setEBarcode(x.barcode ?? "");
    setESn(snList.join("\n"));
    setEResi(x.resi ?? "");
    const parsedReq = parseRequestStatus([...new Set(srList)].join(", "));
    setEStatusReq(parsedReq.status);
    setEDurasiPinjam(parsedReq.durasi);
    setEStatusAset(parseStatusAset(x.status_aset));
    setEKet(ketList.join("\n"));
    setEReason("");
  };

  const editNeedsStockMove = editItem
    ? needsStockMove({
        oldItemId: editItem.item_id,
        newItemId: eItemId || editItem.item_id,
        oldStatus: parseStatusAset(editItem.status_aset),
        newStatus: eStatusAset,
        qtyShipped: Number(editItem.qty_shipped ?? 0),
      })
    : false;

  const saveItemEdit = async () => {
    if (!editItem) return;
    setESaving(true);
    try {
      const nextItemId = eItemId || editItem.item_id;
      const mustMoveStock = needsStockMove({
        oldItemId: editItem.item_id,
        newItemId: nextItemId,
        oldStatus: parseStatusAset(editItem.status_aset),
        newStatus: eStatusAset,
        qtyShipped: Number(editItem.qty_shipped ?? 0),
      });

      // Jika barang sudah pernah terkirim dan nama barang / status asset berubah,
      // jalankan RPC atomik admin_change_request_item agar stok lama dikembalikan (IN)
      // dan stok baru dipotong (OUT) secara aman.
      let stockMoveToast: string | null = null;
      if (mustMoveStock) {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc("admin_change_request_item", {
          p_request_item_id: editItem.id,
          p_new_item_id: nextItemId,
          p_new_status_aset: eStatusAset,
          p_reason: eReason.trim() || "Koreksi barang / status asset oleh Super Admin",
        });
        if (rpcErr) throw new Error(rpcErr.message);
        stockMoveToast = formatStockMoveResult(
          rpcRes as { stock_move?: StockMoveResult | null } | null,
          editItem.inventory_items?.name ?? "barang"
        );
      }

      // Rekonstruksi notes: "Ket: <SN>" per baris + "Status request: <SR>".
      const notesLines: string[] = [];
      const snValues = eSn.split("\n").map((v) => v.trim()).filter(Boolean);
      for (const s of snValues) {
        notesLines.push(`Ket: ${s}`);
      }
      notesLines.push(
        `Status request: ${formatRequestStatus({ status: eStatusReq, durasi: eDurasiPinjam })}`
      );
      for (const k of eKet.split("\n").map((v) => v.trim()).filter(Boolean)) {
        notesLines.push(k);
      }

      const metaPatch: Record<string, unknown> = {
        barcode: eBarcode.trim() || null,
        serial_number: snValues.join("\n") || null,
        resi: eResi.trim() || null,
        notes: notesLines.join("\n") || null,
        updated_at: new Date().toISOString(),
      };
      if (!mustMoveStock) {
        metaPatch.item_id = nextItemId;
        metaPatch.status_aset = eStatusAset;
      }

      const { error } = await supabase
        .from("request_items")
        .update(metaPatch)
        .eq("id", editItem.id);
      if (error) throw new Error(error.message);
      toast.success(stockMoveToast ?? "Data item diperbarui.");
      setEditItem(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menyimpan.");
    } finally {
      setESaving(false);
    }
  };

  const confirmDeleteItemRow = async () => {
    if (!deleteTarget) return;
    setDeletingRow(true);
    try {
      const { data: rpcRes, error: rpcErr } = await supabase.rpc("admin_delete_request_item", {
        p_request_item_id: deleteTarget.id,
        p_reason: "Hapus baris permintaan oleh Super Admin",
      });
      if (rpcErr) throw new Error(rpcErr.message);
      toast.success(
        formatDeleteItemResult(rpcRes, deleteTarget.inventory_items?.name ?? "Item")
      );
      setDeleteTarget(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menghapus baris item.");
    } finally {
      setDeletingRow(false);
    }
  };

  // Split 1 baris item (qty N) menjadi N baris @1 satuan,
  // supaya tiap satuan punya barcode/SN/resi sendiri.
  const [splitting, setSplitting] = useState(false);
  const splitItemRow = async (x: RequestItem) => {
    const n = Math.round(Number(x.qty_approved ?? x.qty_requested ?? 0));
    if (n <= 1) return;
    if (Number(x.qty_shipped ?? 0) > 0) {
      toast.error("Item sudah ada yang terkirim — tidak bisa di-split.");
      return;
    }
    const itemName = x.inventory_items?.name ?? "barang";
    if (!window.confirm(`Split "${itemName}" menjadi ${n} baris (1 per satuan)?`)) return;
    setSplitting(true);
    try {
      // Gunakan RPC atomik server-side jika sudah tersedia di DB.
      const { error: rpcErr } = await supabase.rpc("split_request_item", {
        p_request_item_id: x.id,
      });
      if (!rpcErr) {
        toast.success(`"${itemName}" di-split menjadi ${n} baris.`);
        await load();
        return;
      }
      // Fallback hanya bila fungsi belum dimigrasi (kode Postgres 42883 / PGRST202).
      const isMissingRpc =
        rpcErr.code === "42883" ||
        rpcErr.code === "PGRST202" ||
        /Could not find the function/i.test(rpcErr.message);
      if (!isMissingRpc) throw new Error(rpcErr.message);

      // Pecah nilai yang sudah terisi (satu per baris) ke tiap satuan.
      const barcodeLines = (x.barcode ?? "").split("\n").map((s) => s.trim());
      const resiLines = (x.resi ?? "").split("\n").map((s) => s.trim());
      const snLines: string[] = [];
      const otherNoteLines: string[] = [];
      for (const ln of (x.notes ?? "").split("\n")) {
        const m = ln.match(/^Ket:\s*(.+)$/i);
        if (m) snLines.push(m[1].trim());
        else if (ln.trim()) otherNoteLines.push(ln.trim());
      }
      if (snLines.length === 0 && x.serial_number) {
        for (const s of x.serial_number.split("\n").map((v) => v.trim()).filter(Boolean)) {
          snLines.push(s);
        }
      }
      const sharedNotes = otherNoteLines.join("\n") || null;
      const notesFor = (i: number) => {
        const parts: string[] = [];
        if (snLines[i]) parts.push(`Ket: ${snLines[i]}`);
        if (sharedNotes) parts.push(sharedNotes);
        return parts.join("\n") || null;
      };
      // Baris pertama: update baris asli jadi qty 1.
      const { error: updErr } = await supabase
        .from("request_items")
        .update({
          qty_requested: 1,
          qty_approved: x.qty_approved != null ? 1 : null,
          barcode: barcodeLines[0] || null,
          serial_number: snLines[0] || null,
          resi: resiLines[0] || null,
          notes: notesFor(0),
          updated_at: new Date().toISOString(),
        })
        .eq("id", x.id);
      if (updErr) throw new Error(updErr.message);
      // Baris 2..N: insert baris baru qty 1.
      const rows = [];
      for (let i = 1; i < n; i++) {
        rows.push({
          request_id: x.request_id,
          item_id: x.item_id,
          qty_requested: 1,
          qty_approved: x.qty_approved != null ? 1 : null,
          qty_shipped: 0,
          barcode: barcodeLines[i] || null,
          serial_number: snLines[i] || null,
          resi: resiLines[i] || null,
          item_type: x.item_type,
          status_aset: x.status_aset,
          item_status: x.item_status,
          notes: notesFor(i),
        });
      }
      if (rows.length > 0) {
        const { error: insErr } = await supabase.from("request_items").insert(rows);
        if (insErr) throw new Error(insErr.message);
      }
      toast.success(`"${itemName}" di-split menjadi ${n} baris.`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal split item.");
    } finally {
      setSplitting(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="space-y-2">
          <Skeleton className="h-8 w-72" />
          <Skeleton className="h-4 w-96" />
        </div>
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-72 w-full" />
      </div>
    );
  }
  if (!req) {
    return (
      <EmptyState
        dark
        title="Permintaan tidak ditemukan"
        description="Permintaan ini mungkin sudah dihapus atau Anda tidak memiliki akses."
      />
    );
  }

  const hasProcessableItems = items.some((x) =>
    ["disetujui", "diproses", "siap", "pending_sebagian"].includes(x.item_status)
  );
  const isReviewable = canReview && req.status === "diajukan";
  const isProcessable =
    canProcess &&
    (["disetujui", "disetujui_sebagian", "diproses"].includes(req.status) || hasProcessableItems);
  const isShippable =
    canReview &&
    (["disetujui", "disetujui_sebagian", "diproses"].includes(req.status) || pendingItems.length > 0);

  return (
    <div>
      <PageHeader
        title={req.ticket_no || req.request_number}
        description={`${req.request_number} • ${req.branch_name}${req.branch_code ? ` (${req.branch_code})` : ""} • ${req.request_date}`}
        actions={
          <div className="flex flex-wrap gap-2 print:hidden">
            <Button variant="outline" className={DARK_OUTLINE_BTN} size="sm" onClick={() => handlePrint("picklist")}>
              <Printer className="mr-1 h-4 w-4" /> Pick List
            </Button>
            <Button variant="outline" className={DARK_OUTLINE_BTN} size="sm" onClick={() => handlePrint("surat_jalan")}>
              <Printer className="mr-1 h-4 w-4" /> Cetak Surat Jalan
            </Button>
            <Button variant="outline" className={DARK_OUTLINE_BTN} size="sm" onClick={() => navigate("/permintaan")}>
              Kembali
            </Button>
          </div>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Badge variant={requestStatusVariant[req.status]} className={badgeDarkClass[requestStatusVariant[req.status]]}>{REQUEST_STATUS_LABELS[req.status]}</Badge>
        {req.status === "ditolak" && req.rejection_reason && (
          <span className="text-sm text-brand-200">Alasan: {req.rejection_reason}</span>
        )}
        {req.status === "diajukan" && (
          <Button size="sm" onClick={() => setShowAddItem(true)}>
            + Tambah Barang
          </Button>
        )}
        {req.notes && <span className="text-sm text-ink-300">Catatan: {req.notes}</span>}
      </div>

      {/* ===== PANEL KIRIM CEPAT 1 PINTU (Super Admin) ===== */}
      {isSuperAdmin && quickItems.length > 0 && (
        <GlassCard className="mb-4 border-brand-500/30">
          <CardHeader>
            <CardTitle className="font-display text-base font-extrabold text-white">
              Kirim Barang
            </CardTitle>
            <p className="mt-0.5 text-xs text-ink-300">
              Langsung kirim tanpa proses setujui. Lokasi stok otomatis mengikuti jenis stok
              tiap barang (Baru / Retur / Unready). Kolom bertanda * wajib diisi.
            </p>
          </CardHeader>
          <CardContent className="space-y-3">
            {/* Tempel banyak barcode/SN sekaligus */}
            <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.05] p-3">
              <div className="mb-2 text-sm font-extrabold text-white">
                Tempel banyak sekaligus (satu barcode per baris)
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label className="text-xs font-extrabold uppercase tracking-wider text-white">SN (opsional, satu per baris)</Label>
                  <Textarea aria-label="Serial number, opsional, satu per baris"
                    rows={4}
                    className="mt-1 border-white/10 bg-white/10 font-mono text-xs text-white placeholder:text-ink-300"
                    placeholder={"21043B16261\n5J2021031387"}
                    value={bulkSn}
                    onChange={(e) => setBulkSn(e.target.value)}
                  />
                </div>
                <div>
                  <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Barcode (satu per baris)</Label>
                  <Textarea aria-label="Barcode, satu per baris"
                    rows={4}
                    className="mt-1 border-white/10 bg-white/10 font-mono text-xs text-white placeholder:text-ink-300"
                    placeholder={"A0700026412\nA1100034380\nA0900011040"}
                    value={bulkBarcode}
                    onChange={(e) => setBulkBarcode(e.target.value)}
                  />
                </div>
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="outline" className={DARK_OUTLINE_BTN}
                  size="sm"
                  onClick={applyBulk}
                >
                  <ClipboardPaste className="mr-1 h-4 w-4" /> Tempel ke baris
                </Button>
                <Button
                  variant="outline" className={DARK_OUTLINE_BTN}
                  size="sm"
                  onClick={() => setScanTarget("quick")}
                >
                  <ScanLine className="mr-1 h-4 w-4" /> Scan Barcode
                </Button>
              </div>
              <p className="mt-1 text-xs text-ink-300">
                Barcode ke-1 → baris 1, ke-2 → baris 2, dst. Qty tiap baris tetap 1.
              </p>
            </div>
            {quickItems.map((x) => {
              const sisa = Number(x.qty_requested ?? 0) - Number(x.qty_shipped ?? 0);
              const selected = quickSelected[x.id] !== false;
              return (
                <div
                  key={x.id}
                  className={`grid gap-3 rounded-xl border p-3 sm:grid-cols-12 sm:items-end ${
                    selected ? "border-white/10 bg-white/5" : "border-warn-500/25 bg-warn-500/10 opacity-75"
                  }`}
                >
                  <div className="sm:col-span-12 flex items-start gap-2">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={(e) =>
                        setQuickSelected((p) => ({ ...p, [x.id]: e.target.checked }))
                      }
                      className="mt-1 h-4 w-4 shrink-0 accent-brand-600"
                      title={selected ? "Kirim barang ini" : "Jangan kirim (stok kosong) → Sisa Belum Terkirim"}
                    />
                    <div className="flex-1">
                      <div className="font-bold text-white">{x.inventory_items?.name}</div>
                      <div className="text-xs text-ink-300">
                        Minta: {fmt(Number(x.qty_requested ?? 0))} • Sisa: {fmt(sisa)} • Terkirim:{" "}
                        {fmt(Number(x.qty_shipped ?? 0))}
                        {x.status_aset && <span className="ml-1 font-medium">• {x.status_aset}</span>}
                      </div>
                      <div className="mt-0.5 text-xs">
                        <span className="text-ink-300">Potong dari </span>
                        <span className="font-mono text-white">{cutKodeFor(x.status_aset)}</span>
                        <span className="text-ink-300"> • tersedia </span>
                        <span
                          className={
                            availableFor(x) >= Number(quickQty[x.id] || 0)
                              ? "text-ok-100"
                              : "text-brand-200"
                          }
                        >
                          {fmt(availableFor(x))}
                        </span>
                      </div>
                      {!selected && (
                        <div className="mt-1 flex items-center gap-1.5 text-xs font-medium text-warn-100">
                          <Hourglass className="h-3.5 w-3.5 shrink-0" aria-hidden />
                          Tidak dikirim — masuk Sisa Belum Terkirim
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="sm:col-span-2">
                    <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Qty kirim</Label>
                    <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                      type="number"
                      min="0"
                      disabled={!selected}
                      value={quickQty[x.id] ?? ""}
                      onChange={(e) => setQuickQty((p) => ({ ...p, [x.id]: e.target.value }))}
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <Label className="text-xs font-extrabold uppercase tracking-wider text-white">SN (opsional)</Label>
                    <Input
                      value={quickSn[x.id] ?? ""}
                      disabled={!selected}
                      onChange={(e) => setQuickSn((p) => ({ ...p, [x.id]: e.target.value }))}
                      placeholder="Opsional"
                      className="rounded-xl border-white/10 bg-white/10 font-mono text-white placeholder:text-ink-300 font-semibold"
                    />
                  </div>
                  <div className="sm:col-span-3">
                    <Label className="text-xs font-extrabold uppercase tracking-wider text-white">No resi *</Label>
                    <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                      value={quickResi[x.id] ?? ""}
                      disabled={!selected}
                      onChange={(e) => setQuickResi((p) => ({ ...p, [x.id]: e.target.value }))}
                      placeholder="Wajib diisi"
                    />
                  </div>
                  <div className="sm:col-span-4">
                    <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Barcode *</Label>
                    <Input
                      value={quickBarcode[x.id] ?? ""}
                      disabled={!selected}
                      onChange={(e) => setQuickBarcode((p) => ({ ...p, [x.id]: e.target.value }))}
                      placeholder="Wajib diisi"
                      className="rounded-xl border-white/10 bg-white/10 font-mono text-white placeholder:text-ink-300 font-semibold"
                    />
                  </div>
                </div>
              );
            })}
            <Button onClick={submitQuickShip} disabled={busy}>
              <Send className="mr-1 h-4 w-4" /> Kirim
            </Button>
            <p className="text-xs text-ink-300">
              Centang barang yang mau dikirim. Yang tidak dicentang (stok kosong) tidak wajib diisi
              dan otomatis masuk Sisa Belum Terkirim. Sekali klik: transaksi barang keluar dicatat
              dan stok berkurang dari lokasi yang tepat.
            </p>
          </CardContent>
        </GlassCard>
      )}

      {/* ===== PANEL REVIEW (Admin Gudang) ===== */}
      {!isSuperAdmin && isReviewable && (
        <GlassCard className="mb-4 border-brand-500/40">
          <CardHeader>
            <CardTitle className="font-display text-base font-extrabold text-white">
              Review Admin Gudang — cek stok & tentukan qty yang disetujui
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {items.map((x) => {
              const kode = cutKodeFor(x.status_aset);
              const tersedia = availableFor(x);
              const minta = Number(x.qty_requested);
              return (
                <div
                  key={x.id}
                  className="grid gap-3 rounded-xl border border-white/10 bg-white/[0.05] p-3 sm:grid-cols-12 sm:items-end"
                >
                  <div className="sm:col-span-5">
                    <div className="font-bold text-white">{x.inventory_items?.name}</div>
                    <div className="font-mono text-xs text-ink-300">{x.inventory_items?.sku}</div>
                    <div className="mt-1 text-xs">
                      <span className="text-ink-300">Minta: {fmt(minta)}</span>
                      {" • "}
                      <span className={tersedia >= minta ? "text-brand-200" : "text-warn-100"}>
                        Stok tersedia: {fmt(tersedia)} ({kode})
                      </span>
                      {stock[x.item_id] !== undefined && stock[x.item_id] !== tersedia && (
                        <span className="text-ink-300">
                          {" "}• total semua lokasi: {fmt(stock[x.item_id])}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="sm:col-span-3">
                    <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Qty disetujui</Label>
                    <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                      type="number"
                      min="0"
                      value={approved[x.id] ?? ""}
                      onChange={(e) => setApproved((p) => ({ ...p, [x.id]: e.target.value }))}
                    />
                  </div>
                  <div className="sm:col-span-4 text-xs text-ink-300">
                    {tersedia < minta
                      ? `Stok kurang ${fmt(minta - tersedia)} — setujui sebagian, sisa otomatis masuk Sisa Belum Terkirim.`
                      : "Stok cukup untuk permintaan penuh."}
                  </div>
                </div>
              );
            })}
            <div className="space-y-1.5 pt-2">
              <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Keterangan Gudang <span className="text-ink-300">(wajib bila ada yang disetujui sebagian)</span></Label>
              <Textarea aria-label="Keterangan gudang"
                rows={2}
                value={warehouseNote}
                onChange={(e) => setWarehouseNote(e.target.value)}
                placeholder="cth: stok gudang hanya 3, sisanya menunggu kiriman"
                className="rounded-xl border-white/10 bg-white/10 text-sm text-white placeholder:text-ink-300 font-semibold"
              />
            </div>
            <div className="flex flex-wrap gap-2 pt-2">
              <Button onClick={() => submitReview("approve")} disabled={busy}>
                <CheckCircle2 className="mr-1 h-4 w-4" /> Setujui
              </Button>
              <Button variant="destructive" onClick={() => setShowReject((v) => !v)} disabled={busy}>
                <XCircle className="mr-1 h-4 w-4" /> Tolak Semua
              </Button>
            </div>
            {showReject && (
              <div className="space-y-2 rounded-xl border border-brand-500/25 bg-brand-500/5 p-3">
                <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Alasan penolakan</Label>
                <Textarea aria-label="Alasan penolakan" className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="cth: stok kosong untuk semua item…"
                  rows={2}
                />
                <Button variant="destructive" size="sm" onClick={() => submitReview("reject")} disabled={busy}>
                  Konfirmasi Tolak
                </Button>
              </div>
            )}
          </CardContent>
        </GlassCard>
      )}

      {/* ===== PANEL SETUJUI MENUNGGU STOK ===== */}
      {!isSuperAdmin && canReview && items.some((x) => x.item_status === "menunggu_stok") && (
        <GlassCard className="mb-4 border-warn-500/30">
          <CardHeader>
            <CardTitle className="font-display text-base font-extrabold text-white">
              Menunggu Stok — setujui saat stok sudah datang
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {items
              .filter((x) => x.item_status === "menunggu_stok")
              .map((x) => (
                <div
                  key={x.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.05] p-3"
                >
                  <div>
                    <div className="font-bold text-white">{x.inventory_items?.name}</div>
                    <div className="text-xs text-ink-300">
                      Qty: {fmt(Number(x.qty_requested))}
                      {x.notes && <span className="ml-2 font-semibold text-ink-300">• {x.notes}</span>}
                    </div>
                  </div>
                  <Button
                    size="sm"
                    onClick={() => approvePendingStock(x.id, Number(x.qty_requested))}
                    disabled={busy}
                  >
                    <CheckCircle2 className="mr-1 h-4 w-4" /> Setujui {fmt(Number(x.qty_requested))}
                  </Button>
                </div>
              ))}
          </CardContent>
        </GlassCard>
      )}

      {/* ===== PANEL PROSES (Helper) ===== */}
      {!isSuperAdmin && isProcessable && (
        <GlassCard className="mb-4 border-warn-500/30 print:hidden">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="font-display text-base font-extrabold text-white">
                Proses Helper — isi barcode/SN lalu tandai siap
              </CardTitle>
              <p className="mt-0.5 text-xs text-ink-300">
                Tips scanner USB: tekan Enter setelah scan Barcode untuk otomatis pindah ke kolom SN / baris berikutnya.
              </p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" className={DARK_OUTLINE_BTN} onClick={() => setScanTarget("proc")}>
                <ScanLine className="mr-1 h-4 w-4" /> Scan Barcode
              </Button>
              <Button size="sm" onClick={saveAllProcessItems} disabled={busy}>
                <CheckCircle2 className="mr-1 h-4 w-4" /> Simpan Semua & Siap Kirim
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {items
              .filter((x) => ["disetujui", "diproses", "siap", "pending_sebagian"].includes(x.item_status))
              .map((x, idx, arr) => {
                const p = proc[x.id] ?? { barcode: "", sn: "", type: "" };
                const nextId = arr[idx + 1]?.id;
                return (
                  <div
                    key={x.id}
                    className="grid gap-3 rounded-xl border border-white/10 bg-white/[0.05] p-3 sm:grid-cols-12 sm:items-end"
                  >
                    <div className="sm:col-span-4">
                      <div className="font-bold text-white">{x.inventory_items?.name}</div>
                      <div className="text-xs text-ink-300">
                        Qty disetujui: {fmt(Number(x.qty_approved ?? 0))}
                        {x.status_aset && <span className="ml-2 font-bold text-white">• {x.status_aset}</span>}
                      </div>
                    </div>
                    <div className="sm:col-span-3">
                      <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Barcode (wajib)</Label>
                      <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                        id={`proc-bc-${x.id}`}
                        value={p.barcode}
                        onChange={(e) =>
                          setProc((prev) => ({ ...prev, [x.id]: { ...p, barcode: e.target.value } }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            const snEl = document.getElementById(`proc-sn-${x.id}`);
                            snEl?.focus();
                          }
                        }}
                        placeholder="Scan / ketik barcode"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <Label className="text-xs font-extrabold uppercase tracking-wider text-white">SN (opsional)</Label>
                      <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                        id={`proc-sn-${x.id}`}
                        value={p.sn}
                        onChange={(e) =>
                          setProc((prev) => ({ ...prev, [x.id]: { ...p, sn: e.target.value } }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            if (nextId) {
                              document.getElementById(`proc-bc-${nextId}`)?.focus();
                            }
                          }
                        }}
                        placeholder="Serial number"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Type barang</Label>
                      <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                        value={p.type}
                        onChange={(e) =>
                          setProc((prev) => ({ ...prev, [x.id]: { ...p, type: e.target.value } }))
                        }
                        placeholder="cth: Elektronik"
                      />
                    </div>
                    <div className="flex gap-1 sm:col-span-1">
                      <Button
                        size="sm"
                        variant="outline" className={DARK_OUTLINE_BTN}
                        onClick={() => saveProcessItem(x.id, false)}
                        disabled={busy}
                        title="Simpan"
                      >
                        Simpan
                      </Button>
                    </div>
                    <div className="sm:col-span-12">
                      <Button
                        size="sm"
                        onClick={() => saveProcessItem(x.id, true)}
                        disabled={busy || x.item_status === "siap"}
                      >
                        <PackageCheck className="mr-1 h-4 w-4" />
                        {x.item_status === "siap" ? "Sudah Siap" : "Tandai Siap Kirim"}
                      </Button>
                    </div>
                  </div>
                );
              })}
          </CardContent>
        </GlassCard>
      )}

      {/* ===== PANEL KIRIM (Admin Gudang) ===== */}
      {!isSuperAdmin && isShippable && pendingItems.length > 0 && (
        <GlassCard className="mb-4 border-brand-500/30">
          <CardHeader>
            <CardTitle className="font-display text-base font-extrabold text-white">
              Kirim Barang — catat qty kirim & no resi
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-semibold text-white">
              Stok dipotong otomatis dari lokasi sesuai <b>Status Asset</b> tiap baris
              (ASSET BARU → STOK-BARU, RETUR → STOK-RETUR, UNREADY → STOK-UNREADY).
              Tidak perlu memilih lokasi manual.
            </p>
            {pendingItems.map((x) => {
              const sisa = (x.qty_approved ?? 0) - (x.qty_shipped ?? 0);
              const kode = cutKodeFor(x.status_aset);
              const tersedia = availableFor(x);
              const qtyKirim = Number(shipQty[x.id] || 0);
              return (
                <div
                  key={x.id}
                  className="grid gap-3 rounded-xl border border-white/10 bg-white/[0.05] p-3 sm:grid-cols-12 sm:items-end"
                >
                  <div className="sm:col-span-5">
                    <div className="font-bold text-white">{x.inventory_items?.name}</div>
                    <div className="text-xs text-ink-300">
                      Sisa: {fmt(sisa)} • Terkirim: {fmt(Number(x.qty_shipped ?? 0))}
                      {x.barcode && <span className="font-mono"> • {x.barcode}</span>}
                    </div>
                    <div className="mt-1 text-xs">
                      <span className="text-ink-300">Potong dari </span>
                      <span className="font-mono text-white">{kode}</span>
                      <span className="text-ink-300"> • tersedia </span>
                      <span className={tersedia >= qtyKirim ? "text-ok-100" : "text-brand-200"}>
                        {fmt(tersedia)}
                      </span>
                      {qtyKirim > tersedia && (
                        <span className="ml-2 font-medium text-brand-200">
                          qty melebihi stok lokasi ini
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="sm:col-span-2">
                    <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Qty kirim</Label>
                    <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                      type="number"
                      min="0"
                      value={shipQty[x.id] ?? ""}
                      onChange={(e) => setShipQty((p) => ({ ...p, [x.id]: e.target.value }))}
                    />
                  </div>
                  <div className="sm:col-span-5">
                    <Label className="text-xs font-extrabold uppercase tracking-wider text-white">No resi</Label>
                    <Input className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
                      value={shipResi[x.id] ?? ""}
                      onChange={(e) => setShipResi((p) => ({ ...p, [x.id]: e.target.value }))}
                      placeholder="No resi pengiriman"
                    />
                  </div>
                </div>
              );
            })}
            <Button onClick={submitShip} disabled={busy}>
              <Send className="mr-1 h-4 w-4" /> Kirim & Catat Transaksi
            </Button>
            <p className="text-xs text-ink-300">
              Pengiriman otomatis mencatat transaksi barang keluar — stok berkurang dan tercatat di
              buku besar.
            </p>
          </CardContent>
        </GlassCard>
      )}

      {/* ===== DAFTAR ITEM ===== */}
      <GlassCard>
        <CardHeader>
          <CardTitle className="font-display text-base font-extrabold text-white">Item Permintaan</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-white">
              <thead className="bg-white/5">
                <tr className="border-b border-white/10 text-left text-xs font-semibold uppercase tracking-wide text-ink-300">
                  <th className="pb-2 pr-3">Item</th>
                  <th className="pb-2 pr-3 text-right">Request</th>
                  <th className="pb-2 pr-3 text-right">Disetujui</th>
                  <th className="pb-2 pr-3 text-right">Terkirim</th>
                  <th className="pb-2 pr-3 text-right">Sisa</th>
                  <th className="pb-2 pr-3">Barcode</th>
                  <th className="pb-2 pr-3">SN</th>
                  <th className="pb-2 pr-3">Resi</th>
                  <th className="pb-2 pr-3">Status Request</th>
                  <th className="pb-2 pr-3">Status Asset</th>
                  <th className="pb-2 pr-3">Keterangan</th>
                  {isSuperAdmin && <th className="pb-2"></th>}
                </tr>
              </thead>
              <tbody>
                {(() => {
                  // Pisahkan: sudah terkirim vs sisa belum terkirim.
                  const terkirim = items.filter(
                    (x) => Number(x.qty_shipped ?? 0) > 0
                  );
                  const belum = items.filter(
                    (x) => Number(x.qty_shipped ?? 0) === 0
                  );
                  const colSpan = isSuperAdmin ? 12 : 11;
                  const renderRow = (x: (typeof items)[number]) => {
                  // Parse notes: "Ket: <SN> | Status request: <SR>" per baris.
                  const snList: string[] = [];
                  const srList: string[] = [];
                  const ketList: string[] = [];
                  for (const n of (x.notes ?? "").split("\n")) {
                    const parts = n.split("|").map((s) => s.trim());
                    for (const p of parts) {
                      const ketM = p.match(/^Ket:\s*(.+)$/i);
                      const srM = p.match(/^Status request:\s*(.+)$/i);
                      if (ketM) {
                        snList.push(ketM[1].trim());
                      } else if (srM) {
                        srList.push(srM[1].trim());
                      } else if (p) {
                        ketList.push(p);
                      }
                    }
                  }
                  if (snList.length === 0 && x.serial_number) {
                    for (const s of x.serial_number.split("\n").map((v) => v.trim()).filter(Boolean)) {
                      snList.push(s);
                    }
                  }
                  const sisa = Number(x.qty_requested ?? 0) - Number(x.qty_shipped ?? 0);
                  return (
                  <tr key={x.id} className="border-b border-white/10 transition-colors hover:bg-white/5">
                    <td className="py-2 pr-3">
                      <div className="font-bold text-white">{x.inventory_items?.name}</div>
                      <div className="font-mono text-xs text-ink-300">{x.inventory_items?.sku}</div>
                    </td>
                    <td className="tnum py-2 pr-3 text-right">{fmt(Number(x.qty_requested))}</td>
                    <td className="tnum py-2 pr-3 text-right">
                      {x.qty_approved != null ? fmt(Number(x.qty_approved)) : "—"}
                    </td>
                    <td className="tnum py-2 pr-3 text-right">{fmt(Number(x.qty_shipped))}</td>
                    <td className={`tnum py-2 pr-3 text-right font-semibold ${sisa > 0 ? "text-warn-100" : "text-ink-300"}`}>
                      {fmt(sisa)}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs">
                      {x.barcode ? (
                        <div className="space-y-0.5">
                          {x.barcode.split("\n").map((b, i) => (
                            <div key={i} className="text-white">{b.trim()}</div>
                          ))}
                        </div>
                      ) : "—"}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs">
                      {snList.length > 0 ? (
                        <div className="space-y-0.5">
                          {snList.map((s, i) => <div key={i} className="text-white">{s}</div>)}
                        </div>
                      ) : "—"}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs">
                      {x.resi ? (
                        <div className="space-y-0.5">
                          {x.resi.split("\n").map((r, i) => (
                            <div key={i} className="text-white">{r.trim()}</div>
                          ))}
                        </div>
                      ) : "—"}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs">
                      {srList.length > 0 ? (
                        <div className="space-y-0.5">
                          {[...new Set(srList)].map((s, i) => <div key={i} className="text-warn-100">{s}</div>)}
                        </div>
                      ) : (
                        <Badge variant={requestItemStatusVariant[x.item_status] ?? "default"} className={badgeDarkClass[requestItemStatusVariant[x.item_status] ?? "default"]}>
                          {REQUEST_ITEM_STATUS_LABELS[x.item_status]}
                        </Badge>
                      )}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs">
                      {x.status_aset ? <span className="font-bold text-white">{x.status_aset}</span> : "—"}
                    </td>
                    <td className="py-2 pr-3 font-mono text-xs">
                      {ketList.length > 0 ? (
                        <div className="space-y-0.5">
                          {ketList.map((k, i) => <div key={i} className="text-ink-300">{k}</div>)}
                        </div>
                      ) : "—"}
                    </td>
                    {isSuperAdmin && (
                      <td className="py-2">
                        <div className="flex gap-1">
                          {Math.round(Number(x.qty_approved ?? x.qty_requested ?? 0)) > 1 &&
                            Number(x.qty_shipped ?? 0) === 0 && (
                              <Button
                                variant="outline" className={DARK_OUTLINE_BTN}
                                size="sm"
                                onClick={() => splitItemRow(x)}
                                disabled={splitting}
                                title="Split menjadi 1 baris per satuan"
                              >
                                <Scissors className="mr-1 h-3 w-3" /> Split
                              </Button>
                            )}
                          <Button variant="outline" className={DARK_OUTLINE_BTN} size="sm" onClick={() => openItemEdit(x)}>
                            <Pencil className="mr-1 h-3 w-3" /> Edit
                          </Button>
                          {items.length > 1 && (
                            <Button
                              variant="outline"
                              className="border-brand-500/40 bg-brand-500/10 text-brand-200 hover:border-brand-500/60 hover:bg-brand-500/20 hover:text-white"
                              size="sm"
                              onClick={() => setDeleteTarget(x)}
                              title="Hapus baris item (stok terkirim otomatis dikembalikan)"
                            >
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                  );
                  };
                  return (
                    <>
                      {terkirim.length > 0 && (
                        <tr className="bg-ok-500/15">
                          <td colSpan={colSpan} className="py-2 pr-3">
                            <span className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-ok-100">
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
                              Sudah Terkirim ({terkirim.length} item)
                            </span>
                          </td>
                        </tr>
                      )}
                      {terkirim.map(renderRow)}
                      {belum.length > 0 && (
                        <tr className="bg-warn-500/15">
                          <td colSpan={colSpan} className="py-2 pr-3">
                            <span className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-warn-100">
                              <Hourglass className="h-3.5 w-3.5 shrink-0" aria-hidden />
                              Sisa Belum Terkirim ({belum.length} item)
                            </span>
                          </td>
                        </tr>
                      )}
                      {belum.map(renderRow)}
                    </>
                  );
                })()}
              </tbody>
            </table>
          </div>
        </CardContent>
      </GlassCard>

      {/* Modal scan barcode kamera HP (Kirim Cepat & Proses Helper) */}
      <BarcodeScanner
        open={scanTarget !== null}
        onOpenChange={(o) => {
          if (!o) setScanTarget(null);
        }}
        onScan={handleScan}
      />

      {/* Dialog tambah barang ke tiket yang masih diajukan */}
      <RequestAddItemDialog
        open={showAddItem}
        onOpenChange={setShowAddItem}
        addQuery={addQuery}
        onAddQueryChange={handleAddQueryChange}
        addSearching={addSearching}
        addResults={addResults}
        addItem={addItem}
        onPickItem={(r) => {
          setAddItem(r);
          setAddQuery(r.name);
          setAddResults([]);
        }}
        addQty={addQty}
        onAddQtyChange={setAddQty}
        addStatusAset={addStatusAset}
        onAddStatusAsetChange={setAddStatusAset}
        addSaving={addSaving}
        onSubmit={submitAddItem}
      />

      {/* Dialog edit item (superadmin) */}
      <RequestItemEditDialog
        editItem={editItem}
        onClose={() => setEditItem(null)}
        eItemQuery={eItemQuery}
        onItemQueryChange={handleEditItemQueryChange}
        eItemSearching={eItemSearching}
        eItemResults={eItemResults}
        onPickItem={(r) => {
          setEItemId(r.id);
          setEItemQuery(r.name);
          setEItemResults([]);
        }}
        eItemId={eItemId}
        eBarcode={eBarcode}
        onBarcodeChange={setEBarcode}
        eSn={eSn}
        onSnChange={setESn}
        eResi={eResi}
        onResiChange={setEResi}
        eKet={eKet}
        onKetChange={setEKet}
        eStatusReq={eStatusReq}
        onStatusReqChange={setEStatusReq}
        eDurasiPinjam={eDurasiPinjam}
        onDurasiPinjamChange={setEDurasiPinjam}
        eStatusAset={eStatusAset}
        onStatusAsetChange={setEStatusAset}
        editNeedsStockMove={editNeedsStockMove}
        eReason={eReason}
        onReasonChange={setEReason}
        eSaving={eSaving}
        onSave={saveItemEdit}
      />

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title="Hapus baris item dari permintaan?"
        description={
          deleteTarget
            ? describeItemDelete({
                name: deleteTarget.inventory_items?.name ?? "Item",
                qtyShipped: Number(deleteTarget.qty_shipped ?? 0),
                locationCode: EXCEL_STATUS_ASET_LOKASI[parseStatusAset(deleteTarget.status_aset)],
              })
            : ""
        }
        confirmLabel="Ya, Hapus Baris"
        destructive
        loading={deletingRow}
        onConfirm={() => void confirmDeleteItemRow()}
      />

      {/* ===== CETAK SURAT JALAN / PICK LIST (Hanya muncul saat Print) ===== */}
      <RequestPrintSheet req={req} printMode={printMode} />
    </div>
  );
}
