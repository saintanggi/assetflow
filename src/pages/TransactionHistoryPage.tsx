import { useCallback, useEffect, useRef, useState } from "react";
import type { HTMLAttributes } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
import { supabase } from "../lib/supabase";
import { chunkArray, fetchAllPages } from "../lib/supabasePagination";
import { displayResi } from "../lib/transactionLogRpc";
import {
  fetchTransactionHistoryPage,
  type TransactionHistoryDocRow,
  type TransactionHistoryLineRow,
} from "../lib/paginationRpc";
import { cn } from "../lib/utils";
import { badgeDarkClass } from "../lib/statusColors";
import { formatDate, formatDateTime, formatQty } from "../lib/format";
import { useAuth } from "../context/AuthContext";
import { PageHeader } from "../components/PageHeader";
import { ProofImage } from "../components/ProofImage";
import { DataTable } from "../components/DataTable";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import { Textarea } from "../components/ui/textarea";
import { CardContent } from "../components/ui/card";
import { exportToCsv } from "../lib/csv";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../components/ui/table";
import type {
  InventoryTransaction,
  InventoryTransactionItem,
  TransactionStatus,
  TransactionType,
} from "../types/database";
import {
  TRANSACTION_STATUS_LABELS,
  TRANSACTION_TYPE_LABELS,
} from "../types/database";

const TYPE_BADGE: Record<TransactionType, "success" | "destructive" | "info" | "warning" | "secondary" | "outline"> = {
  in: "success",
  out: "destructive",
  transfer: "info",
  adjust: "warning",
  opname: "secondary",
  return: "outline",
};

const STATUS_BADGE: Record<TransactionStatus, "success" | "destructive" | "warning"> = {
  draft: "warning",
  posted: "success",
  reversed: "destructive",
};

/** Permukaan kaca gelap — sama seperti dashboard. */
function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_10px_36px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-all duration-300 hover:border-brand-500/30 hover:bg-white/[0.07]",
        className
      )}
      {...props}
    />
  );
}

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white";

/** Ukuran halaman default Riwayat Transaksi (sama seperti sebelumnya). */
const DEFAULT_PAGE_SIZE = 10;
/** Jeda debounce pencarian sebelum RPC dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

// ===== Tampilan rincian per baris barang =====
type LineRow = {
  id: string;
  qty: number | string;
  resi: string | null;
  gerai: string | null;
  status_aset: string | null;
  notes: string | null;
  created_at: string;
  tx: { doc_number: string; transaction_date: string; type: TransactionType; status: TransactionStatus; reference?: string | null } | null;
  /** Reference transaksi (No SJ/PO manual) untuk kolom No Resi / No SJ. */
  reference: string;
  item: { sku: string; name: string } | null;
  /** Kolom datar agar pencarian DataTable (getValue) bisa menemukan nama barang / nomor dokumen / tipe. */
  itemName: string;
  docNumber: string;
  typeLabel: string;
};
/** Baris dokumen + nama barang & teks lokasi (agar pencarian menemukan nama barang). */
type DocRow = InventoryTransaction & { itemNames: string; locationText: string };

/** Petakan satu baris RPC dokumen → DocRow. */
function toDocRow(r: TransactionHistoryDocRow): DocRow {
  return {
    id: r.id,
    doc_number: r.docNumber,
    type: r.type as TransactionType,
    status: r.status as TransactionStatus,
    transaction_date: r.transactionDate,
    source_location_id: r.sourceLocationId,
    dest_location_id: r.destLocationId,
    reference: r.reference,
    notes: r.notes,
    surat_jalan_url: r.suratJalanUrl,
    idempotency_key: r.idempotencyKey ?? "",
    created_by: r.createdBy,
    posted_at: r.postedAt,
    reversed_at: r.reversedAt,
    reversal_of: r.reversalOf,
    reversal_reason: r.reversalReason,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
    itemNames: r.itemNames,
    locationText: r.locationText,
  };
}

/** Petakan satu baris RPC rincian → LineRow. */
function toLineRow(r: TransactionHistoryLineRow): LineRow {
  return {
    id: r.id,
    qty: r.qty,
    resi: r.resi,
    gerai: r.gerai,
    status_aset: r.statusAset,
    notes: r.notes,
    created_at: r.createdAt,
    tx: {
      doc_number: r.docNumber,
      transaction_date: r.transactionDate,
      type: r.txType as TransactionType,
      status: r.txStatus as TransactionStatus,
    },
    item: { sku: r.sku, name: r.itemName },
    itemName: r.itemNameFull,
    docNumber: r.docNumber,
    typeLabel: r.typeLabel,
    // RPC baris tidak membawa reference; diisi enrichLineReferences().
    reference: "",
  };
}

/**
 * Isi reference (No SJ/PO) baris rincian dari transaksi induknya — query
 * baca tampilan saja, RPC/data tidak diubah. Gagal = reference tetap
 * kosong (kolom tampil seperti sebelumnya), tidak menggagalkan halaman.
 */
async function enrichLineReferences(rows: LineRow[]): Promise<LineRow[]> {
  const need = rows.filter((r) => !(r.resi ?? "").trim() && !r.reference);
  if (need.length === 0) return rows;
  const refById = new Map<string, string>();
  try {
    for (const batch of chunkArray(need.map((r) => r.id), 100)) {
      const { data, error } = await supabase
        .from("inventory_transaction_items")
        .select("id, inventory_transactions(reference)")
        .in("id", batch);
      if (error) throw error;
      for (const row of (data ?? []) as {
        id: string;
        inventory_transactions: { reference: string | null } | { reference: string | null }[] | null;
      }[]) {
        const tx = Array.isArray(row.inventory_transactions)
          ? row.inventory_transactions[0]
          : row.inventory_transactions;
        if (tx?.reference) refById.set(row.id, tx.reference);
      }
    }
  } catch {
    return rows;
  }
  return rows.map((r) => ({ ...r, reference: refById.get(r.id) ?? r.reference }));
}

/** Normalisasi pencarian toleran — sama seperti RPC & DataTable. */
const normSearch = (s: string) => s.toLowerCase().replace(/[\s_]+/g, "");

/**
 * Filter pencarian client-side untuk jalur fallback legacy — memakai
 * himpunan field yang SAMA dengan RPC get_transaction_history_page.
 */
function matchesDocSearch(row: DocRow, query: string): boolean {
  const q = normSearch(query);
  if (!q) return true;
  return [
    row.doc_number,
    row.transaction_date,
    row.itemNames,
    row.type,
    row.status,
    row.locationText,
    row.reference,
    row.created_by,
  ].some((v) => v != null && normSearch(String(v)).includes(q));
}

function matchesLineSearch(row: LineRow, query: string): boolean {
  const q = normSearch(query);
  if (!q) return true;
  return [
    row.created_at,
    row.itemName,
    String(row.qty),
    row.typeLabel,
    row.resi,
    displayResi(row),
    row.gerai,
    row.status_aset,
    row.docNumber,
  ].some((v) => v != null && normSearch(String(v)).includes(q));
}

export function TransactionHistoryPage() {
  const { hasPermission, isSuperAdmin } = useAuth();
  // Baris = HANYA halaman aktif (server-side); total dihitung server.
  // Paginasi dipisah per tampilan (dulu tiap DataTable punya halaman internal sendiri).
  const [docRows, setDocRows] = useState<DocRow[]>([]);
  const [lineRows, setLineRows] = useState<LineRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [docTotal, setDocTotal] = useState(0);
  const [lineTotal, setLineTotal] = useState(0);
  const [docPageIndex, setDocPageIndex] = useState(0);
  const [linePageIndex, setLinePageIndex] = useState(0);
  const [docPageSize, setDocPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [linePageSize, setLinePageSize] = useState(DEFAULT_PAGE_SIZE);
  const [searchDoc, setSearchDoc] = useState("");
  const [searchLine, setSearchLine] = useState("");
  const [debouncedSearchDoc, setDebouncedSearchDoc] = useState("");
  const [debouncedSearchLine, setDebouncedSearchLine] = useState("");
  const [locationMap, setLocationMap] = useState<Record<string, string>>({});
  const [typeFilter, setTypeFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");

  const [selected, setSelected] = useState<InventoryTransaction | null>(null);
  const [detailItems, setDetailItems] = useState<InventoryTransactionItem[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  const [reverseTarget, setReverseTarget] = useState<InventoryTransaction | null>(null);
  const [reverseReason, setReverseReason] = useState("");
  const [reversing, setReversing] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<InventoryTransaction | null>(null);
  const [deleting, setDeleting] = useState(false);

  const canAdjust = hasPermission("inventory.adjust");

  const [view, setView] = useState<"dokumen" | "baris">("dokumen");

  // Pencarian tiap tampilan di-debounce: input tetap responsif, RPC hanya
  // jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearchDoc(searchDoc);
      setDocPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchDoc]);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearchLine(searchLine);
      setLinePageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchLine]);

  // Ganti filter tipe/status → kembali ke halaman 1 di kedua tampilan.
  const changeTypeFilter = (v: string) => {
    setTypeFilter(v);
    setDocPageIndex(0);
    setLinePageIndex(0);
  };
  const changeStatusFilter = (v: string) => {
    setStatusFilter(v);
    setDocPageIndex(0);
    setLinePageIndex(0);
  };

  /**
   * Jalur fallback legacy (K-4): kode load lama dipertahankan apa adanya —
   * memuat SEMUA transaksi / SEMUA baris lalu menghitung di client. Dipakai
   * hanya bila RPC get_transaction_history_page gagal (migrasi
   * 20261210000003 belum diterapkan di Supabase live).
   */
  const fetchLegacyLineRows = async (): Promise<LineRow[]> => {
    const raw = await fetchAllPages<{
      id: string;
      qty: number | string;
      resi: string | null;
      gerai: string | null;
      status_aset: string | null;
      notes: string | null;
      created_at: string;
      inventory_transactions: LineRow["tx"] | LineRow["tx"][];
      inventory_items: LineRow["item"] | LineRow["item"][];
    }>(
      (from, to) =>
        supabase
          .from("inventory_transaction_items")
          .select(
            "id, qty, resi, gerai, status_aset, notes, created_at, " +
              "inventory_transactions!inner(doc_number, transaction_date, type, status, reference), " +
              "inventory_items!inner(sku, name)"
          )
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to)
    );
    return raw.map((r) => {
      const tx = Array.isArray(r.inventory_transactions)
        ? (r.inventory_transactions[0] ?? null)
        : r.inventory_transactions;
      const item = Array.isArray(r.inventory_items)
        ? (r.inventory_items[0] ?? null)
        : r.inventory_items;
      return {
        id: r.id,
        qty: r.qty,
        resi: r.resi,
        gerai: r.gerai,
        status_aset: r.status_aset,
        notes: r.notes,
        created_at: r.created_at,
        tx,
        item,
        itemName: `${item?.name ?? ""} ${item?.sku ?? ""}`.trim(),
        docNumber: tx?.doc_number ?? "",
        typeLabel: tx ? TRANSACTION_TYPE_LABELS[tx.type] : "",
        reference: tx?.reference ?? "",
      };
    });
  };

  const fetchLegacyDocRows = async (): Promise<DocRow[]> => {
    const [txs, locRes] = await Promise.all([
      fetchAllPages<InventoryTransaction>((from, to) =>
        supabase
          .from("inventory_transactions")
          .select("*")
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to)
      ),
      supabase
        .from("locations")
        .select("id, name, warehouses(name)")
        .eq("is_active", true),
    ]);
    // Nama barang per dokumen — gagal dimuat = kosong (sama seperti dulu).
    const grouped: Record<string, string[]> = {};
    try {
      const raw = await fetchAllPages<{
        transaction_id: string;
        inventory_items: { sku: string; name: string } | { sku: string; name: string }[];
      }>((from, to) =>
        supabase
          .from("inventory_transaction_items")
          .select("transaction_id, inventory_items!inner(sku, name)")
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, to)
      );
      for (const r of raw) {
        const it = Array.isArray(r.inventory_items)
          ? r.inventory_items[0]
          : r.inventory_items;
        if (!it) continue;
        (grouped[r.transaction_id] ??= []).push(`${it.name} (${it.sku})`);
      }
    } catch {
      // Biarkan itemNames kosong bila query nama gagal.
    }
    const locMap: Record<string, string> = {};
    for (const r of (locRes.data ?? []) as {
      id: string;
      name: string;
      warehouses: { name: string }[] | null;
    }[]) {
      locMap[r.id] = r.warehouses?.[0] ? `${r.warehouses[0].name} — ${r.name}` : r.name;
    }
    return txs.map((t) => {
      const src = t.source_location_id ? (locMap[t.source_location_id] ?? "—") : "—";
      const dst = t.dest_location_id ? (locMap[t.dest_location_id] ?? "—") : "—";
      return {
        ...t,
        itemNames: (grouped[t.id] ?? []).join(", "),
        locationText: `${src} → ${dst}`,
      };
    });
  };

  /**
   * Jalur utama (K-4): SATU RPC get_transaction_history_page per halaman
   * (10 baris) + count exact server, untuk tampilan aktif saja (rincian
   * per barang tetap dimuat malas saat pertama dibuka, seperti dulu).
   */
  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (view === "dokumen") {
        const res = await fetchTransactionHistoryPage(supabase, {
          view: "dokumen",
          type: typeFilter,
          status: statusFilter,
          search: debouncedSearchDoc,
          page: docPageIndex + 1,
          pageSize: docPageSize,
        });
        setDocRows(res.rows.map((r) => toDocRow(r as TransactionHistoryDocRow)));
        setDocTotal(res.totalCount);
        if (res.rows.length === 0 && docPageIndex > 0 && res.totalCount > 0) {
          setDocPageIndex(docPageIndex - 1);
        }
      } else {
        const res = await fetchTransactionHistoryPage(supabase, {
          view: "baris",
          type: typeFilter,
          status: statusFilter,
          search: debouncedSearchLine,
          page: linePageIndex + 1,
          pageSize: linePageSize,
        });
        setLineRows(await enrichLineReferences(res.rows.map((r) => toLineRow(r as TransactionHistoryLineRow))));
        setLineTotal(res.totalCount);
        if (res.rows.length === 0 && linePageIndex > 0 && res.totalCount > 0) {
          setLinePageIndex(linePageIndex - 1);
        }
      }
    } catch {
      try {
        if (view === "dokumen") {
          const all = await fetchLegacyDocRows();
          const filtered = all
            .filter((t) => (!typeFilter || t.type === typeFilter) && (!statusFilter || t.status === statusFilter))
            .filter((t) => matchesDocSearch(t, debouncedSearchDoc));
          setDocRows(filtered.slice(docPageIndex * docPageSize, (docPageIndex + 1) * docPageSize));
          setDocTotal(filtered.length);
        } else {
          const all = await fetchLegacyLineRows();
          const filtered = all
            .filter((r) => (!typeFilter || r.tx?.type === typeFilter) && (!statusFilter || r.tx?.status === statusFilter))
            .filter((r) => matchesLineSearch(r, debouncedSearchLine));
          setLineRows(filtered.slice(linePageIndex * linePageSize, (linePageIndex + 1) * linePageSize));
          setLineTotal(filtered.length);
        }
      } catch (e) {
        toast.error(
          `Gagal memuat riwayat transaksi: ${e instanceof Error ? e.message : "unknown"}`
        );
      }
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, typeFilter, statusFilter, debouncedSearchDoc, debouncedSearchLine, docPageIndex, docPageSize, linePageIndex, linePageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  // load() terbaru untuk dipakai ulang sesudah koreksi/hapus.
  const loadRef = useRef(load);
  loadRef.current = load;

  // Peta lokasi untuk kolom Lokasi tabel + dialog detail (18 lokasi — kecil,
  // tetap dimuat penuh seperti sebelumnya).
  useEffect(() => {
    (async () => {
      const { data } = await supabase
        .from("locations")
        .select("id, name, warehouses(name)")
        .eq("is_active", true);
      // Hasil query join dinamis (client Supabase tanpa tipe generated).
      const map: Record<string, string> = {};
      for (const r of (data ?? []) as {
        id: string;
        name: string;
        warehouses: { name: string }[] | null;
      }[]) {
        map[r.id] = r.warehouses?.[0]
          ? `${r.warehouses[0].name} — ${r.name}`
          : r.name;
      }
      setLocationMap(map);
    })();
  }, []);

  const switchView = (v: "dokumen" | "baris") => {
    setView(v);
  };

  const lineColumns: ColumnDef<LineRow, unknown>[] = [
    {
      header: "Tanggal",
      accessorKey: "created_at",
      cell: ({ row }) =>
        formatDate(row.original.tx?.transaction_date ?? row.original.created_at),
    },
    {
      header: "Nama Barang",
      id: "nama",
      accessorKey: "itemName",
      cell: ({ row }) => (
        <div>
          <div className="font-bold">{row.original.item?.name ?? "—"}</div>
          <div className="font-mono text-xs text-ink-300">{row.original.item?.sku ?? ""}</div>
        </div>
      ),
    },
    {
      header: "Qty",
      accessorKey: "qty",
      cell: ({ row }) => <span className="tnum">{formatQty(row.original.qty)}</span>,
    },
    {
      header: "Tipe",
      id: "tipe",
      accessorKey: "typeLabel",
      cell: ({ row }) =>
        row.original.tx ? (
          <Badge variant={TYPE_BADGE[row.original.tx.type]} className={badgeDarkClass[TYPE_BADGE[row.original.tx.type]]}>
            {TRANSACTION_TYPE_LABELS[row.original.tx.type]}
          </Badge>
        ) : (
          "—"
        ),
    },
    {
      header: "No Resi / No SJ",
      id: "resi",
      accessorFn: (row) => displayResi(row),
      cell: ({ row }) => displayResi(row.original) || "—",
    },
    { header: "Gerai", accessorKey: "gerai", cell: ({ row }) => row.original.gerai ?? "—" },
    {
      header: "Status Asset",
      accessorKey: "status_aset",
      cell: ({ row }) => row.original.status_aset ?? "—",
    },
    {
      header: "No Dokumen",
      id: "dok",
      accessorKey: "docNumber",
      cell: ({ row }) => (
        <span className="font-mono text-xs text-ink-300">{row.original.tx?.doc_number ?? "—"}</span>
      ),
    },
  ];

  const handleExportLines = async () => {
    // Export memakai SELURUH baris terfilter (bukan cuma halaman aktif):
    // RPC export mode (p_export=true, maks 5.000 baris) atau legacy
    // full-load bila RPC gagal. Pencarian kotak tabel tidak ikut — sama
    // seperti sebelumnya (export memakai filter tipe/status saja).
    let all: LineRow[];
    try {
      const res = await fetchTransactionHistoryPage(supabase, {
        view: "baris",
        type: typeFilter,
        status: statusFilter,
        search: "",
        page: 1,
        pageSize: 10,
        exportMode: true,
      });
      all = await enrichLineReferences(res.rows.map((r) => toLineRow(r as TransactionHistoryLineRow)));
    } catch {
      try {
        const legacy = await fetchLegacyLineRows();
        all = legacy.filter(
          (r) => (!typeFilter || r.tx?.type === typeFilter) && (!statusFilter || r.tx?.status === statusFilter)
        );
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Gagal mengekspor rincian.");
        return;
      }
    }
    if (all.length === 0) {
      toast.error("Tidak ada data untuk diekspor.");
      return;
    }
    exportToCsv(
      "rincian-barang-transaksi",
      all.map((r) => ({
        Tanggal: formatDate(r.tx?.transaction_date ?? r.created_at),
        "Nama Barang": r.item?.name ?? "",
        SKU: r.item?.sku ?? "",
        Qty: r.qty,
        Tipe: r.tx ? TRANSACTION_TYPE_LABELS[r.tx.type] : "",
        "No Resi / No SJ": displayResi(r),
        Gerai: r.gerai ?? "",
        "Status Asset": r.status_aset ?? "",
        "No Dokumen": r.tx?.doc_number ?? "",
        Keterangan: r.notes ?? "",
      }))
    );
  };

  const openDetail = async (tx: InventoryTransaction) => {
    setSelected(tx);
    setDetailItems([]);
    setDetailLoading(true);
    const { data, error } = await supabase
      .from("inventory_transaction_items")
      .select("id, qty, unit_price, notes, resi, gerai, status_aset, inventory_items(sku, name)")
      .eq("transaction_id", tx.id);
    setDetailLoading(false);
    if (error) {
      toast.error(`Gagal memuat detail transaksi: ${error.message}`);
      return;
    }
    // Hasil query join dinamis (client Supabase tanpa tipe generated).
    setDetailItems((data ?? []) as unknown as InventoryTransactionItem[]);
  };

  const submitReverse = async () => {
    if (!reverseTarget) return;
    if (!reverseReason.trim()) {
      toast.error("Alasan koreksi/pembatalan wajib diisi.");
      return;
    }
    setReversing(true);
    try {
      const { error } = await supabase.rpc("reverse_inventory_transaction", {
        p_transaction_id: reverseTarget.id,
        p_reason: reverseReason.trim(),
      });
      if (error) {
        toast.error(error.message);
        return;
      }
      toast.success("Transaksi koreksi dibuat");
      setReverseTarget(null);
      setReverseReason("");
      setSelected(null);
      await loadRef.current();
    } finally {
      setReversing(false);
    }
  };

  const submitDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const { error } = await supabase.rpc("admin_delete_inventory_transaction", {
        p_transaction_id: deleteTarget.id,
      });
      if (error) throw new Error(error.message);
      toast.success(`Transaksi ${deleteTarget.doc_number} dan history stoknya dihapus; saldo dipulihkan tanpa membuat IN/OUT baru.`);
      setDeleteTarget(null);
      setSelected(null);
      // Tampilan lain dimuat ulang saat dibuka (efek load jalan tiap ganti view).
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menghapus transaksi.");
    } finally {
      setDeleting(false);
    }
  };

  const columns: ColumnDef<DocRow, unknown>[] = [
    {
      header: "Nomor Dokumen",
      accessorKey: "doc_number",
      cell: ({ row }) => (
        <span className="font-bold">{row.original.doc_number}</span>
      ),
    },
    {
      header: "Tanggal",
      accessorKey: "transaction_date",
      cell: ({ row }) => formatDate(row.original.transaction_date),
    },
    {
      header: "Barang",
      accessorKey: "itemNames",
      cell: ({ row }) => (
        <span className="block max-w-[320px] truncate text-sm" title={row.original.itemNames}>
          {row.original.itemNames || "—"}
        </span>
      ),
    },
    {
      header: "Tipe",
      accessorKey: "type",
      cell: ({ row }) => (
        <Badge variant={TYPE_BADGE[row.original.type]} className={badgeDarkClass[TYPE_BADGE[row.original.type]]}>
          {TRANSACTION_TYPE_LABELS[row.original.type]}
        </Badge>
      ),
    },
    {
      header: "Status",
      accessorKey: "status",
      cell: ({ row }) => (
        <Badge variant={STATUS_BADGE[row.original.status]} className={badgeDarkClass[STATUS_BADGE[row.original.status]]}>
          {TRANSACTION_STATUS_LABELS[row.original.status]}
        </Badge>
      ),
    },
    {
      header: "Lokasi",
      id: "lokasi",
      accessorKey: "locationText",
      cell: ({ row }) => {
        const src = row.original.source_location_id
          ? (locationMap[row.original.source_location_id] ?? "—")
          : "—";
        const dst = row.original.dest_location_id
          ? (locationMap[row.original.dest_location_id] ?? "—")
          : "—";
        return (
          <span className="text-sm">
            {src} <span className="text-ink-300">→</span> {dst}
          </span>
        );
      },
    },
    {
      header: "Dibuat Oleh",
      accessorKey: "created_by",
      cell: ({ row }) =>
        row.original.created_by ? row.original.created_by.slice(0, 8) : "—",
    },
    {
      header: "Bukti",
      id: "bukti",
      cell: ({ row }) => (
        <ProofImage url={row.original.surat_jalan_url || null} label={row.original.doc_number} />
      ),
    },
    {
      header: "Aksi",
      id: "aksi",
      cell: ({ row }) => (
        <Button variant="outline" size="sm" className={DARK_OUTLINE_BTN} onClick={() => openDetail(row.original)}>
          Detail
        </Button>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Riwayat Transaksi"
        description="Daftar seluruh transaksi persediaan beserta detailnya"
      />

      <GlassCard>
        <CardContent className="space-y-4 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex gap-2">
              <button
                onClick={() => switchView("dokumen")}
                className={`rounded-xl px-3 py-1.5 text-sm font-bold transition ${
                  view === "dokumen"
                    ? "bg-gradient-to-r from-brand-600 to-brand-800 text-[#ffffff] shadow-glow ring-1 ring-brand-500/40"
                    : "bg-white/[0.05] font-bold text-ink-300 ring-1 ring-white/10 hover:bg-white/10 hover:text-white"
                }`}
              >
                Per Dokumen
              </button>
              <button
                onClick={() => switchView("baris")}
                className={`rounded-xl px-3 py-1.5 text-sm font-bold transition ${
                  view === "baris"
                    ? "bg-gradient-to-r from-brand-600 to-brand-800 text-[#ffffff] shadow-glow ring-1 ring-brand-500/40"
                    : "bg-white/[0.05] font-bold text-ink-300 ring-1 ring-white/10 hover:bg-white/10 hover:text-white"
                }`}
              >
                Rincian per Barang
              </button>
            </div>
            {view === "baris" && (
              <Button variant="outline" size="sm" className={DARK_OUTLINE_BTN} onClick={handleExportLines}>
                Export CSV
              </Button>
            )}
          </div>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="w-full space-y-1.5 sm:max-w-xs">
              <Label htmlFor="filter-type" className="text-xs font-extrabold uppercase tracking-wider text-white">Tipe</Label>
              <Select
                id="filter-type"
                placeholder="Semua tipe"
                value={typeFilter}
                className="rounded-xl border-white/10 bg-white/10 font-semibold text-white"
                onValueChange={changeTypeFilter}
                options={Object.entries(TRANSACTION_TYPE_LABELS).map(
                  ([value, label]) => ({ value, label })
                )}
              />
            </div>
            <div className="w-full space-y-1.5 sm:max-w-xs">
              <Label htmlFor="filter-status" className="text-xs font-extrabold uppercase tracking-wider text-white">Status</Label>
              <Select
                id="filter-status"
                placeholder="Semua status"
                value={statusFilter}
                className="rounded-xl border-white/10 bg-white/10 font-semibold text-white"
                onValueChange={changeStatusFilter}
                options={Object.entries(TRANSACTION_STATUS_LABELS).map(
                  ([value, label]) => ({ value, label })
                )}
              />
            </div>
          </div>

          {view === "dokumen" ? (
            <DataTable
              columns={columns}
              data={docRows}
              loading={loading}
              searchPlaceholder="Cari nomor dokumen, barang, lokasi…"
              searchValue={searchDoc}
              onSearchChange={setSearchDoc}
              emptyTitle="Tidak ada transaksi"
              emptyDescription="Belum ada transaksi yang cocok dengan filter saat ini."
              pageSize={docPageSize}
              serverSearch
              manualPagination={{
                pageIndex: docPageIndex,
                pageCount: Math.ceil(docTotal / docPageSize),
                totalRows: docTotal,
                onPageChange: setDocPageIndex,
                pageSize: docPageSize,
                onPageSizeChange: (size) => {
                  setDocPageSize(size);
                  setDocPageIndex(0);
                },
              }}
            />
          ) : (
            <DataTable
              columns={lineColumns}
              data={lineRows}
              loading={loading}
              searchPlaceholder="Cari tanggal, barang, resi/SJ, gerai…"
              searchValue={searchLine}
              onSearchChange={setSearchLine}
              emptyTitle="Tidak ada rincian"
              emptyDescription="Belum ada baris barang yang cocok dengan filter saat ini."
              pageSize={linePageSize}
              serverSearch
              manualPagination={{
                pageIndex: linePageIndex,
                pageCount: Math.ceil(lineTotal / linePageSize),
                totalRows: lineTotal,
                onPageChange: setLinePageIndex,
                pageSize: linePageSize,
                onPageSizeChange: (size) => {
                  setLinePageSize(size);
                  setLinePageIndex(0);
                },
              }}
            />
          )}
        </CardContent>
      </GlassCard>

      <Dialog open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        {selected && (
          <>
            <DialogHeader>
              <DialogTitle>Detail Transaksi {selected.doc_number}</DialogTitle>
              <DialogDescription>
                {TRANSACTION_TYPE_LABELS[selected.type]} —{" "}
                {TRANSACTION_STATUS_LABELS[selected.status]} —{" "}
                {formatDateTime(selected.created_at)}
              </DialogDescription>
            </DialogHeader>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Tanggal Transaksi</dt>
                <dd className="font-bold">{formatDate(selected.transaction_date)}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Referensi</dt>
                <dd className="font-bold">{selected.reference || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Lokasi Asal</dt>
                <dd className="font-bold">
                  {selected.source_location_id
                    ? (locationMap[selected.source_location_id] ?? "—")
                    : "—"}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Lokasi Tujuan</dt>
                <dd className="font-bold">
                  {selected.dest_location_id
                    ? (locationMap[selected.dest_location_id] ?? "—")
                    : "—"}
                </dd>
              </div>
              {selected.notes && (
                <div className="col-span-2">
                  <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Catatan</dt>
                  <dd className="font-bold">{selected.notes}</dd>
                </div>
              )}
            </dl>
            <div className="mt-4">
              <h3 className="mb-2 text-sm font-semibold">Foto Surat Jalan</h3>
              <ProofImage url={selected.surat_jalan_url || null} label={selected.doc_number} variant="large" />
            </div>
            <div className="mt-4">
              <h3 className="mb-2 text-sm font-semibold">Rincian Barang</h3>
              {detailLoading ? (
                <p className="text-sm text-ink-500">Memuat rincian…</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>SKU</TableHead>
                      <TableHead>Nama</TableHead>
                      <TableHead className="text-right">Qty</TableHead>
                      <TableHead>Status Asset</TableHead>
                      <TableHead>Resi / SJ</TableHead>
                      <TableHead>Gerai</TableHead>
                      <TableHead className="text-right">Harga Satuan</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {detailItems.map((it) => (
                      <TableRow key={it.id}>
                        <TableCell className="font-bold">
                          {it.inventory_items?.sku ?? "—"}
                        </TableCell>
                        <TableCell>{it.inventory_items?.name ?? "—"}</TableCell>
                        <TableCell className="text-right">{formatQty(it.qty)}</TableCell>
                        <TableCell>{it.status_aset ?? "—"}</TableCell>
                        <TableCell className="max-w-[160px] truncate" title={displayResi({ resi: it.resi ?? "", reference: selected.reference ?? "" })}>{displayResi({ resi: it.resi ?? "", reference: selected.reference ?? "" }) || "—"}</TableCell>
                        <TableCell>{it.gerai ?? "—"}</TableCell>
                        <TableCell className="text-right">
                          {formatQty(it.unit_price)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </div>
            <DialogFooter>
              {isSuperAdmin && (
                <Button
                  variant="destructive"
                  onClick={() => {
                    setDeleteTarget(selected);
                    setSelected(null);
                  }}
                >
                  <Trash2 className="mr-1 h-4 w-4" /> Hapus permanen
                </Button>
              )}
              {selected.status === "posted" && canAdjust && (
                <Button
                  variant="destructive"
                  onClick={() => setReverseTarget(selected)}
                >
                  Buat Koreksi / Batalkan
                </Button>
              )}
              <Button variant="outline" onClick={() => setSelected(null)}>
                Tutup
              </Button>
            </DialogFooter>
          </>
        )}
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && !deleting && setDeleteTarget(null)}
      >
        {deleteTarget && (
          <>
            <DialogHeader>
              <DialogTitle>Hapus Transaksi dan History Stok?</DialogTitle>
              <DialogDescription>
                Transaksi {deleteTarget.doc_number} akan dihapus permanen bersama history ledger,
                reversal, dan koreksi terkait. Saldo disesuaikan kembali tanpa membuat baris IN/OUT
                baru. Jika stok sudah dipakai transaksi setelahnya, saldo lokasi dapat menjadi negatif
                dan perlu direkonsiliasi. Tindakan ini hanya untuk Super Admin. Pengiriman yang
                terhubung ke permintaan harus dihapus dari halaman Permintaan.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={deleting}>
                Batal
              </Button>
              <Button variant="destructive" onClick={submitDelete} disabled={deleting}>
                {deleting ? "Menghapus…" : "Hapus Permanen"}
              </Button>
            </DialogFooter>
          </>
        )}
      </Dialog>

      <Dialog
        open={reverseTarget !== null}
        onOpenChange={(open) => !open && setReverseTarget(null)}
      >
        {reverseTarget && (
          <>
            <DialogHeader>
              <DialogTitle>Koreksi / Batalkan Transaksi</DialogTitle>
              <DialogDescription>
                Transaksi {reverseTarget.doc_number} akan dibalik. Tuliskan alasan
                koreksi — alasan wajib diisi.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-1.5">
              <Label htmlFor="reverse-reason">Alasan</Label>
              <Textarea
                id="reverse-reason"
                value={reverseReason}
                onChange={(e) => setReverseReason(e.target.value)}
                placeholder="Alasan koreksi / pembatalan…"
                maxLength={500}
                rows={4}
              />
            </div>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => setReverseTarget(null)}
                disabled={reversing}
              >
                Batal
              </Button>
              <Button
                variant="destructive"
                onClick={submitReverse}
                disabled={reversing || !reverseReason.trim()}
              >
                {reversing ? "Memproses…" : "Buat Transaksi Koreksi"}
              </Button>
            </DialogFooter>
          </>
        )}
      </Dialog>
    </div>
  );
}
