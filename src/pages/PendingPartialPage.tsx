import { useCallback, useEffect, useRef, useState } from "react";
import type { HTMLAttributes } from "react";
import { Link } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import { loadXlsx } from "../lib/xlsxLazy";
import { Download, Hourglass, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { fetchAllPages } from "../lib/supabasePagination";
import {
  fetchPendingItemsPage,
  type PendingPageRow,
} from "../lib/paginationRpc";
import { useAuth } from "../context/AuthContext";
import { pendingJenisVariant, badgeDarkClass } from "../lib/statusColors";
import { buildSearchPattern, todayLocalDate } from "../lib/format";
import { cn } from "../lib/utils";
import { formatStockMoveResult } from "../features/requests/itemCorrection";
import { PageHeader } from "../components/PageHeader";
import { Badge } from "../components/ui/badge";
import { CardContent } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { DataTable } from "../components/DataTable";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";

interface PendingRow {
  id: string;
  request_id: string;
  request_number: string;
  ticket_no: string;
  branch_name: string;
  sku: string;
  name: string;
  qty_requested: number;
  qty_approved: number;
  qty_shipped: number;
  sisa: number;
  resi: string | null;
  jenis: "Belum Terkirim" | "Menunggu Stok";
  keterangan: string | null;
}

const fmt = (n: number) => Number(n).toLocaleString("id-ID", { maximumFractionDigits: 3 });

/** Permukaan kaca gelap — sama seperti dashboard. */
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

/** Ukuran halaman default Sisa Belum Terkirim (sama seperti sebelumnya). */
const DEFAULT_PAGE_SIZE = 15;
/** Jeda debounce pencarian sebelum RPC dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

/** Petakan satu baris RPC → PendingRow (bentuk lama dipertahankan,
 *  termasuk fallback "—" untuk data relasi yang hilang). */
function toPendingRow(r: PendingPageRow): PendingRow {
  return {
    id: r.id,
    request_id: r.requestId,
    request_number: r.requestNumber ?? "—",
    ticket_no: r.ticketNo ?? "—",
    branch_name: r.branchName ?? "—",
    sku: r.sku ?? "—",
    name: r.name ?? "—",
    qty_requested: r.qtyRequested,
    qty_approved: r.qtyApproved ?? 0,
    qty_shipped: r.qtyShipped,
    sisa: r.sisa,
    resi: r.resi,
    jenis: r.jenis as PendingRow["jenis"],
    keterangan: r.keterangan,
  };
}

/** Normalisasi pencarian toleran — sama seperti RPC & DataTable. */
const normSearch = (s: string) => s.toLowerCase().replace(/[\s_]+/g, "");

/**
 * Filter pencarian client-side untuk jalur fallback legacy — memakai
 * himpunan field yang SAMA dengan RPC get_pending_items_page (no.
 * permintaan / no tiket / gerai / SKU / nama barang / resi / keterangan /
 * jenis / sisa).
 */
function matchesPendingSearch(row: PendingRow, query: string): boolean {
  const q = normSearch(query);
  if (!q) return true;
  return [
    row.request_number,
    row.ticket_no,
    row.branch_name,
    row.sku,
    row.name,
    row.resi,
    row.keterangan,
    row.jenis,
    String(row.sisa),
  ].some((v) => v != null && normSearch(String(v)).includes(q));
}

export function PendingPartialPage() {
  const { isSuperAdmin } = useAuth();
  // rows = HANYA halaman aktif (server-side); total dihitung server.
  const [rows, setRows] = useState<PendingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalCount, setTotalCount] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  // Ganti barang (stok kosong → ganti jenis barang).
  const [gantiRow, setGantiRow] = useState<PendingRow | null>(null);
  const [gantiQuery, setGantiQuery] = useState("");
  const [gantiResults, setGantiResults] = useState<{ id: string; sku: string; name: string }[]>([]);
  const [gantiSearching, setGantiSearching] = useState(false);
  const [gantiItem, setGantiItem] = useState<{ id: string; sku: string; name: string } | null>(null);
  const [gantiSaving, setGantiSaving] = useState(false);
  const gantiTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (gantiTimerRef.current) clearTimeout(gantiTimerRef.current);
    };
  }, []);

  // Hapus sisa belum terkirim (barang di-cancel kirimnya, khusus super admin).
  const [hapusRow, setHapusRow] = useState<PendingRow | null>(null);
  const [hapusSaving, setHapusSaving] = useState(false);

  const columns: ColumnDef<PendingRow, unknown>[] = [
  {
    header: "No. Permintaan",
    accessorKey: "request_number",
    cell: ({ row }) => (
      <Link
        to={`/permintaan/${row.original.request_id}`}
        className="font-mono text-sm text-brand-200 hover:underline"
      >
        {row.original.request_number}
      </Link>
    ),
  },
  {
    header: "No. Tiket",
    accessorKey: "ticket_no",
    cell: ({ row }) => (
      <span className="font-mono text-sm">{row.original.ticket_no}</span>
    ),
  },
  { header: "Cabang / Gerai", accessorKey: "branch_name" },
  {
    header: "Barang",
    accessorKey: "name",
    cell: ({ row }) => (
      <div>
        <div className="font-bold">{row.original.name}</div>
        <div className="font-mono text-xs text-ink-300">{row.original.sku}</div>
      </div>
    ),
  },
  {
    header: "Jenis",
    accessorKey: "jenis",
    cell: ({ row }) => (
      <Badge
        variant={pendingJenisVariant[row.original.jenis]}
        className={badgeDarkClass[pendingJenisVariant[row.original.jenis]]}
      >
        {row.original.jenis}
      </Badge>
    ),
  },
  {
    header: "Sisa Belum Terkirim",
    accessorKey: "sisa",
    cell: ({ row }) => (
      <span className="tnum font-semibold text-warn-100">{fmt(row.original.sisa)}</span>
    ),
  },
  {
    header: "Keterangan Gudang",
    accessorKey: "keterangan",
    cell: ({ row }) => (
      <span className="text-xs text-ink-300">{row.original.keterangan ?? "—"}</span>
    ),
  },
  {
    header: "Minta / Setuju / Kirim",
    accessorKey: "qty_requested",
    cell: ({ row }) => (
      <span className="tnum text-xs text-ink-300">
        {fmt(row.original.qty_requested)} / {fmt(row.original.qty_approved)} /{" "}
        {fmt(row.original.qty_shipped)}
      </span>
    ),
  },
  {
    header: "Aksi",
    accessorKey: "id",
    cell: ({ row }) => (
      <div className="flex gap-1">
        <Link to={`/permintaan/${row.original.request_id}`}>
          <Button size="sm" variant="outline" className={DARK_OUTLINE_BTN}>
            {row.original.jenis === "Menunggu Stok" ? "Setujui" : "Kirim Susulan"}
          </Button>
        </Link>
        <Button
          size="sm"
          variant="outline"
          className={DARK_OUTLINE_BTN}
          onClick={() => {
            setGantiRow(row.original);
            setGantiQuery("");
            setGantiResults([]);
            setGantiItem(null);
          }}
        >
          Ganti Barang
        </Button>
        {isSuperAdmin && (
          <Button
            size="sm"
            variant="outline"
            title="Hapus sisa belum terkirim (barang di-cancel)"
            className={cn(DARK_OUTLINE_BTN, "text-brand-200 hover:text-brand-100")}
            onClick={() => setHapusRow(row.original)}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
    ),
  },
];

  const searchGantiItems = async (q: string) => {
    const pattern = buildSearchPattern(q);
    const { data, error } = await supabase
      .from("inventory_items")
      .select("id, sku, name")
      .eq("is_active", true)
      .or(`sku.ilike.${pattern},name.ilike.${pattern}`)
      .order("name")
      .limit(15);
    if (error) {
      setGantiResults([]);
    } else {
      setGantiResults((data ?? []) as { id: string; sku: string; name: string }[]);
    }
    setGantiSearching(false);
  };

  const handleGantiQueryChange = (q: string) => {
    setGantiQuery(q);
    setGantiItem(null);
    if (gantiTimerRef.current) {
      clearTimeout(gantiTimerRef.current);
      gantiTimerRef.current = null;
    }
    if (q.trim().length < 2) {
      setGantiResults([]);
      setGantiSearching(false);
      return;
    }
    setGantiSearching(true);
    gantiTimerRef.current = setTimeout(() => void searchGantiItems(q.trim()), 300);
  };

  const submitGantiBarang = async () => {
    if (!gantiRow || !gantiItem) return;
    setGantiSaving(true);
    try {
      // Jika item sudah pernah terkirim sebagian (qty_shipped > 0), wajib lewat
      // RPC admin_change_request_item agar stok barang lama dikembalikan (IN)
      // dan stok barang pengganti dipotong (OUT) secara atomik.
      if (gantiRow.qty_shipped > 0) {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc("admin_change_request_item", {
          p_request_item_id: gantiRow.id,
          p_new_item_id: gantiItem.id,
          p_new_status_aset: null,
          p_reason: "Ganti barang dari halaman Sisa Belum Terkirim",
        });
        if (rpcErr) throw new Error(rpcErr.message);
        toast.success(
          formatStockMoveResult(
            rpcRes as { stock_move?: Record<string, unknown> } | null,
            gantiItem.name
          )
        );
      } else {
        const { error } = await supabase
          .from("request_items")
          .update({ item_id: gantiItem.id, updated_at: new Date().toISOString() })
          .eq("id", gantiRow.id);
        if (error) {
          if (error.code === "23505") {
            throw new Error("Barang pengganti sudah ada di tiket permintaan yang sama.");
          }
          throw new Error(error.message);
        }
        toast.success(`"${gantiRow.name}" diganti jadi "${gantiItem.name}".`);
      }
      setGantiRow(null);
      setGantiQuery("");
      setGantiResults([]);
      setGantiItem(null);
      // Refresh data.
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal ganti barang.");
    } finally {
      setGantiSaving(false);
    }
  };

  // Pencarian di-debounce: input tetap responsif, RPC hanya jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  /**
   * Jalur fallback legacy (K-4): kode load lama dipertahankan apa adanya —
   * memuat SEMUA request_items pending lalu menghitung sisa di client.
   * Dipakai hanya bila RPC get_pending_items_page gagal (migrasi
   * 20261210000003 belum diterapkan di Supabase live).
   */
  const fetchLegacyRows = async (): Promise<PendingRow[]> => {
    type RawPendingItem = {
      id: string;
      request_id: string;
      qty_requested: number | string;
      qty_approved: number | string | null;
      qty_shipped: number | string;
      resi: string | null;
      item_status: string;
      notes: string | null;
      inventory_items: { sku: string; name: string } | { sku: string; name: string }[] | null;
      requests: { request_number: string; ticket_no: string; branch_name: string } | { request_number: string; ticket_no: string; branch_name: string }[] | null;
    };
    const data = await fetchAllPages<RawPendingItem>((from, to) =>
      supabase
        .from("request_items")
        .select(
          "id, request_id, qty_requested, qty_approved, qty_shipped, resi, item_status, notes, inventory_items(sku, name), requests(request_number, ticket_no, branch_name)"
        )
        .in("item_status", ["pending_sebagian", "menunggu_stok"])
        .order("updated_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to)
    );
    const one = <T,>(v: T | T[] | null): T | null =>
      Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
    return data
      .map((x) => {
        const isMenungguStok = x.item_status === "menunggu_stok";
        const approved = Number(x.qty_approved ?? 0);
        const shipped = Number(x.qty_shipped ?? 0);
        const requested = Number(x.qty_requested ?? 0);
        // Untuk pending_sebagian yang belum pernah disetujui (qty_approved NULL),
        // pakai qty_requested sebagai dasar sisa.
        const dasar = isMenungguStok ? requested : (x.qty_approved != null ? approved : requested);
        return {
          id: x.id,
          request_id: x.request_id,
          request_number: one(x.requests)?.request_number ?? "—",
          ticket_no: one(x.requests)?.ticket_no ?? "—",
          branch_name: one(x.requests)?.branch_name ?? "—",
          sku: one(x.inventory_items)?.sku ?? "—",
          name: one(x.inventory_items)?.name ?? "—",
          qty_requested: requested,
          qty_approved: approved,
          qty_shipped: shipped,
          sisa: dasar - shipped,
          resi: x.resi,
          jenis: (isMenungguStok ? "Menunggu Stok" : "Belum Terkirim") as PendingRow["jenis"],
          keterangan: x.notes,
        };
      })
      .filter((x) => x.sisa > 0);
  };

  /**
   * Jalur utama (K-4): SATU RPC get_pending_items_page per halaman (15
   * baris) + count exact server. Dipakai awal, sesudah ganti, sesudah hapus.
   */
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchPendingItemsPage(supabase, debouncedSearch, pageIndex + 1, pageSize);
      setRows(res.rows.map(toPendingRow));
      setTotalCount(res.totalCount);
      if (res.rows.length === 0 && pageIndex > 0 && res.totalCount > 0) {
        setPageIndex(pageIndex - 1);
      }
    } catch {
      try {
        const all = await fetchLegacyRows();
        const filtered = all.filter((r) => matchesPendingSearch(r, debouncedSearch));
        setRows(filtered.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize));
        setTotalCount(filtered.length);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Gagal memuat data pending.");
      }
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch, pageIndex, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  // load() terbaru untuk dipakai ulang sesudah ganti/hapus.
  const loadRef = useRef(load);
  loadRef.current = load;

  const submitHapus = async () => {
    if (!hapusRow) return;
    setHapusSaving(true);
    try {
      const { data, error } = await supabase.rpc("cancel_pending_request_item", {
        p_item_id: hapusRow.id,
      });
      if (error) throw new Error(error.message);
      const res = data as { request_number: string; ticket_no: string; request_deleted: boolean } | null;
      toast.success(
        res?.request_deleted
          ? `"${hapusRow.name}" dihapus dari ${res.request_number}. Permintaannya ikut terhapus karena tidak ada item tersisa.`
          : `"${hapusRow.name}" (sisa ${fmt(hapusRow.sisa)}) dihapus dari ${hapusRow.request_number}.`
      );
      setHapusRow(null);
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menghapus item.");
    } finally {
      setHapusSaving(false);
    }
  };

  const exportExcel = async () => {
    // Export memakai SELURUH baris terfilter (bukan cuma halaman aktif):
    // RPC export mode (p_export=true, maks 5.000 baris) atau legacy
    // full-load bila RPC gagal.
    let exportRows: PendingRow[];
    try {
      const res = await fetchPendingItemsPage(supabase, debouncedSearch, 1, 50, true);
      exportRows = res.rows.map(toPendingRow);
    } catch {
      try {
        const all = await fetchLegacyRows();
        exportRows = all.filter((r) => matchesPendingSearch(r, debouncedSearch));
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Gagal mengekspor data pending.");
        return;
      }
    }
    if (exportRows.length === 0) {
      toast.error("Tidak ada data sisa pending untuk diekspor.");
      return;
    }
    // Pustaka Excel dimuat dinamis — chunk xlsx hanya diunduh saat export.
    const XLSX = await loadXlsx().catch(() => {
      toast.error("Gagal memuat pustaka Excel. Periksa koneksi lalu coba lagi.");
      return null;
    });
    if (!XLSX) return;
    const headers = [
      "NO. PERMINTAAN",
      "NO. TIKET",
      "CABANG / GERAI",
      "KODE BARANG",
      "NAMA BARANG",
      "JENIS PENDING",
      "SISA BELUM TERKIRIM",
      "QTY DIMINTA",
      "QTY DISETUJUI",
      "QTY TERKIRIM",
      "RESI",
      "KETERANGAN GUDANG",
    ];
    const sheetRows = [
      headers,
      ...exportRows.map((r) => [
        r.request_number,
        r.ticket_no,
        r.branch_name,
        r.sku,
        r.name,
        r.jenis,
        r.sisa,
        r.qty_requested,
        r.qty_approved,
        r.qty_shipped,
        r.resi ?? "",
        r.keterangan ?? "",
      ]),
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheetRows), "SISA_PENDING");
    const today = todayLocalDate();
    XLSX.writeFile(wb, `Sisa_Belum_Terkirim_${today}.xlsx`);
    toast.success("File Excel Sisa Belum Terkirim berhasil diunduh.");
  };

  return (
    <div>
      <PageHeader
        title="Sisa Belum Terkirim"
        description="Barang dengan sisa yang belum terpenuhi — menunggu stok atau kiriman susulan."
        actions={
          <Button variant="outline" className={DARK_OUTLINE_BTN} onClick={exportExcel} disabled={loading || totalCount === 0}>
            <Download className="mr-1 h-4 w-4" /> Export Excel
          </Button>
        }
      />

      <GlassCard className="mb-4">
        <CardContent className="flex items-center gap-4 p-5">
          <div className="rounded-xl bg-warn-500/15 p-2.5 text-warn-100 ring-1 ring-warn-500/25">
            <Hourglass className="h-5 w-5" />
          </div>
          <div>
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
              Item menunggu stok / kiriman susulan
            </p>
            <p className="tnum font-display text-[27px] font-extrabold leading-tight text-white">
              {totalCount.toLocaleString("id-ID")}
            </p>
          </div>
        </CardContent>
      </GlassCard>

      <DataTable<PendingRow>
        columns={columns}
        data={rows}
        loading={loading}
        searchPlaceholder="Cari permintaan / barang / gerai…"
        searchValue={search}
        onSearchChange={setSearch}
        pageSize={pageSize}
        serverSearch
        manualPagination={{
          pageIndex,
          pageCount: Math.ceil(totalCount / pageSize),
          totalRows: totalCount,
          onPageChange: setPageIndex,
          pageSize,
          onPageSizeChange: (size) => {
            setPageSize(size);
            setPageIndex(0);
          },
        }}
        emptyTitle="Tidak ada sisa pending"
        emptyDescription="Tidak ada item yang menunggu stok atau kiriman susulan."
        renderCard={(row) => (
          <div className="space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <Link
                  to={`/permintaan/${row.request_id}`}
                  className="font-mono text-sm font-medium text-brand-200 hover:underline"
                >
                  {row.request_number}
                </Link>
                <div className="truncate text-xs text-ink-300">
                  {row.ticket_no} • {row.branch_name}
                </div>
              </div>
              <Badge
                variant={pendingJenisVariant[row.jenis]}
                className={cn(badgeDarkClass[pendingJenisVariant[row.jenis]], "shrink-0")}
              >
                {row.jenis}
              </Badge>
            </div>
            <div>
              <div className="font-bold">{row.name}</div>
              <div className="font-mono text-xs text-ink-300">{row.sku}</div>
            </div>
            <div className="flex items-baseline gap-2">
              <span className="text-xs text-ink-300">Sisa belum terkirim</span>
              <span className="tnum text-lg font-extrabold text-warn-100">{fmt(row.sisa)}</span>
              <span className="tnum text-xs text-ink-300">
                ({fmt(row.qty_requested)} / {fmt(row.qty_approved)} / {fmt(row.qty_shipped)})
              </span>
            </div>
            {row.keterangan && (
              <p className="text-xs text-ink-300">{row.keterangan}</p>
            )}
            <div className="flex gap-2">
              <Link to={`/permintaan/${row.request_id}`} className="flex-1">
                <Button size="sm" variant="outline" className={cn(DARK_OUTLINE_BTN, "w-full")}>
                  {row.jenis === "Menunggu Stok" ? "Setujui" : "Kirim Susulan"}
                </Button>
              </Link>
              <Button
                size="sm"
                variant="outline"
                className={cn(DARK_OUTLINE_BTN, "flex-1")}
                onClick={() => {
                  setGantiRow(row);
                  setGantiQuery("");
                  setGantiResults([]);
                  setGantiItem(null);
                }}
              >
                Ganti Barang
              </Button>
              {isSuperAdmin && (
                <Button
                  size="sm"
                  variant="outline"
                  title="Hapus sisa belum terkirim"
                  className={cn(DARK_OUTLINE_BTN, "shrink-0 text-brand-200 hover:text-brand-100")}
                  onClick={() => setHapusRow(row)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>
        )}
      />

      {/* Dialog ganti barang (stok kosong → ganti jenis barang) */}
      <Dialog open={!!gantiRow} onOpenChange={(o) => !o && setGantiRow(null)}>
        <DialogHeader>
          <DialogTitle>Ganti Barang</DialogTitle>
          <DialogDescription>
            {gantiRow ? (
              <>
                Ganti <b>{gantiRow.name}</b> ({gantiRow.sku}) — sisa {gantiRow.sisa} — dengan
                barang lain karena stok kosong.
              </>
            ) : (
              "Pilih barang pengganti."
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Cari Barang Pengganti</Label>
            <Input aria-label="Cari barang pengganti"
              value={gantiQuery}
              onChange={(e) => handleGantiQueryChange(e.target.value)}
              placeholder="Ketik nama atau SKU barang…"
            />
            {gantiSearching && <p className="text-xs text-ink-500">Mencari…</p>}
            {gantiResults.length > 0 && !gantiItem && (
              <div className="max-h-48 overflow-y-auto rounded-xl border border-ink-200 bg-[#ffffff]">
                {gantiResults.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className="block w-full px-3 py-2 text-left text-sm font-semibold text-[#1F2937] hover:bg-brand-50"
                    onClick={() => {
                      setGantiItem(r);
                      setGantiQuery(r.name);
                      setGantiResults([]);
                    }}
                  >
                    <span className="font-bold">{r.name}</span>
                    <span className="ml-2 font-mono text-xs text-ink-500">{r.sku}</span>
                  </button>
                ))}
              </div>
            )}
            {gantiItem && (
              <p className="text-xs text-ink-500">
                Diganti jadi: <b className="text-[#1F2937]">{gantiItem.name}</b>{" "}
                <span className="font-mono">({gantiItem.sku})</span>
              </p>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setGantiRow(null)} disabled={gantiSaving}>
            Batal
          </Button>
          <Button onClick={submitGantiBarang} disabled={gantiSaving || !gantiItem}>
            {gantiSaving ? "Menyimpan…" : "Ganti Barang"}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Dialog hapus sisa belum terkirim (barang di-cancel, khusus super admin) */}
      <Dialog open={!!hapusRow} onOpenChange={(o) => !o && !hapusSaving && setHapusRow(null)}>
        <DialogHeader>
          <DialogTitle>Hapus Sisa Belum Terkirim?</DialogTitle>
          <DialogDescription>
            {hapusRow && (
              <>
                <b>{hapusRow.name}</b> ({hapusRow.sku}) — sisa {fmt(hapusRow.sisa)} — dari{" "}
                {hapusRow.request_number} (tiket {hapusRow.ticket_no}) akan dihapus dari daftar
                karena pengirimannya dibatalkan. Barang yang sudah terkirim tetap tercatat dan
                stok tidak berubah. Kalau ini satu-satunya item di permintaannya, permintaannya
                ikut terhapus. Penghapusan tidak bisa dibatalkan.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setHapusRow(null)} disabled={hapusSaving}>
            Batal
          </Button>
          <Button variant="destructive" onClick={submitHapus} disabled={hapusSaving}>
            {hapusSaving ? "Menghapus…" : "Ya, Hapus"}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
