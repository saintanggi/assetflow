import { useCallback, useEffect, useRef, useState } from "react";
import type { HTMLAttributes } from "react";
import { useSearchParams } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { AlertTriangle, Download } from "lucide-react";
import { supabase } from "../lib/supabase";
import { cn } from "../lib/utils";
import { badgeDarkClass } from "../lib/statusColors";
import { useAuth } from "../context/AuthContext";
import { formatDate, formatQty } from "../lib/format";
import { exportToExcel } from "../lib/excel";
import { sortLogRowsOldestFirst } from "../lib/transactionLog";
import {
  classifyJenisStok,
  displayResi,
  fetchTransactionDetailRows,
  fetchTransactionLog,
  TRANSACTION_LOG_EXPORT_LIMIT,
} from "../lib/transactionLogRpc";
import type { JenisFilter, JenisStokFilter, LogRow, TransactionLogFilters } from "../lib/transactionLogRpc";
import { parseProofUrls } from "../lib/proofUrls";
import { PageHeader } from "../components/PageHeader";
import { ProofImage } from "../components/ProofImage";
import { DataTable } from "../components/DataTable";
import { Badge } from "../components/ui/badge";
import { CardContent } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../components/ui/table";
import { Select } from "../components/ui/select";
import { Label } from "../components/ui/label";
import { Textarea } from "../components/ui/textarea";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";

/** Label tipe transaksi untuk dialog detail. */
function txnTypeLabel(t: string): string {
  return (
    {
      in: "Barang Masuk",
      out: "Barang Keluar",
      transfer: "Transfer Stok",
      adjust: "Penyesuaian",
      opname: "Stock Opname",
      return: "Retur",
    } as Record<string, string>
  )[t] ?? t;
}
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

/** Ukuran halaman default Log Transaksi. */
const DEFAULT_PAGE_SIZE = 50;
/** Jeda debounce pencarian sebelum RPC dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

export function TransactionLogPage() {
  const { isSuperAdmin } = useAuth();
  const [searchParams] = useSearchParams();
  // rows = HANYA halaman aktif (server-side); total dihitung server.
  const [rows, setRows] = useState<LogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalCount, setTotalCount] = useState(0);
  const [totalIn, setTotalIn] = useState(0);
  const [totalOut, setTotalOut] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  // Filter awal boleh datang dari URL (mis. kartu dashboard Inbound/Outbound hari ini).
  const [dateFrom, setDateFrom] = useState(() => {
    const v = searchParams.get("dari") ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "";
  });
  const [dateTo, setDateTo] = useState(() => {
    const v = searchParams.get("sampai") ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "";
  });
  const [jenis, setJenis] = useState<JenisFilter>(() => {
    const v = searchParams.get("jenis");
    return v === "in" || v === "out" ? v : "";
  });
  const [jenisStok, setJenisStok] = useState<JenisStokFilter>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [exporting, setExporting] = useState(false);
  // Koreksi jenis stok (khusus super admin).
  const [editRow, setEditRow] = useState<LogRow | null>(null);
  const [editJenis, setEditJenis] = useState("");
  const [editReason, setEditReason] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  // Hapus log transaksi + kembalikan stok (khusus super admin).
  const [deleteRow, setDeleteRow] = useState<LogRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // Detail transaksi (klik baris) — gerai, keterangan & rincian lengkap.
  const [detailRow, setDetailRow] = useState<LogRow | null>(null);
  // Rincian barang dialog diambil terpisah per transactionId (bukan dari
  // `rows` halaman aktif — transaksi bisa punya baris di luar halaman).
  const [detailRows, setDetailRows] = useState<LogRow[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Ganti filter → kembali ke halaman 1 (dibatched dengan perubahan filter
  // supaya load() efek di bawah hanya jalan sekali).
  const changeDateFrom = (v: string) => { setDateFrom(v); setPageIndex(0); };
  const changeDateTo = (v: string) => { setDateTo(v); setPageIndex(0); };
  const changeJenis = (v: string) => {
    setJenis(v === "in" || v === "out" ? v : "");
    setPageIndex(0);
  };
  const changeJenisStok = (v: string) => {
    setJenisStok(v === "baru" || v === "retur" || v === "unready" ? v : "");
    setPageIndex(0);
  };
  const resetFilters = () => {
    setDateFrom("");
    setDateTo("");
    setJenis("");
    setJenisStok("");
    setPageIndex(0);
  };

  // Pencarian di-debounce: input tetap responsif, RPC hanya jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchQuery);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchQuery]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const filters: TransactionLogFilters = {
        dateFrom,
        dateTo,
        jenis,
        jenisStok,
        search: debouncedSearch,
      };
      const res = await fetchTransactionLog(supabase, filters, pageIndex + 1, pageSize);
      setRows(res.rows);
      setTotalCount(res.totalCount);
      setTotalIn(res.totalIn);
      setTotalOut(res.totalOut);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal memuat log transaksi.");
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, jenis, jenisStok, debouncedSearch, pageIndex, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  // load() terbaru untuk dipakai ulang setelah saveCorrection/confirmDelete
  // (muat ulang halaman aktif dengan filter aktif).
  const loadRef = useRef(load);
  loadRef.current = load;

  // Ambil SEMUA baris transaksi saat dialog detail dibuka.
  useEffect(() => {
    if (!detailRow) {
      setDetailRows([]);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    fetchTransactionDetailRows(supabase, detailRow.transactionId)
      .then((r) => {
        if (!cancelled) setDetailRows(r);
      })
      .catch(() => {
        if (!cancelled) setDetailRows([]);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detailRow]);

  const columns: ColumnDef<LogRow, unknown>[] = [
    {
      header: "Tanggal",
      accessorKey: "txnDate",
      cell: ({ row }) => formatDate(row.original.txnDate),
    },
    {
      header: "Ticket",
      accessorKey: "ticket",
      cell: ({ row }) => row.original.ticket || "—",
    },
    {
      header: "No Resi / No SJ",
      id: "resi",
      accessorFn: (row) => displayResi(row),
      cell: ({ row }) => displayResi(row.original) || "—",
    },
    {
      header: "Kode",
      accessorKey: "sku",
      cell: ({ row }) => <span className="font-mono text-xs">{row.original.sku}</span>,
    },
    {
      header: "Barang",
      accessorKey: "itemName",
      cell: ({ row }) => <span className="font-bold">{row.original.itemName}</span>,
    },
    {
      header: "IN",
      id: "in",
      cell: ({ row }) =>
        row.original.qtyChange > 0 ? (
          <span className="tnum font-semibold text-ok-100">+{formatQty(row.original.qtyChange)}</span>
        ) : (
          <span className="text-ink-300">—</span>
        ),
    },
    {
      header: "OUT",
      id: "out",
      cell: ({ row }) =>
        row.original.qtyChange < 0 ? (
          <span className="tnum font-semibold text-brand-200">-{formatQty(Math.abs(row.original.qtyChange))}</span>
        ) : (
          <span className="text-ink-300">—</span>
        ),
    },
    {
      header: "Jenis Stok",
      accessorKey: "jenisStokLabel",
      cell: ({ row }) => {
        const info = classifyJenisStok(row.original.locationCode);
        return info ? (
          <Badge variant={info.variant} className={badgeDarkClass[info.variant]} title={row.original.location}>
            {info.label}
          </Badge>
        ) : (
          <span className="text-ink-300" title={row.original.location}>
            —
          </span>
        );
      },
    },
    {
      header: "Gerai",
      accessorKey: "gerai",
      cell: ({ row }) => (
        <span className="block max-w-36 truncate" title={row.original.gerai || undefined}>
          {row.original.gerai || "—"}
        </span>
      ),
    },
    {
      header: "Bukti",
      id: "bukti",
      cell: ({ row }) => (
        <ProofImage url={row.original.suratJalanUrl || null} label={row.original.docNumber} />
      ),
    },
    {
      header: "Keterangan",
      accessorKey: "notes",
      cell: ({ row }) => (
        <span className="block max-w-40 truncate text-ink-300" title={row.original.notes || row.original.docNumber}>
          {row.original.notes || row.original.docNumber || "—"}
        </span>
      ),
    },
    {
      header: "User",
      accessorKey: "userName",
      cell: ({ row }) => (
        <span title={row.original.userName}>{row.original.userName.split("@")[0]}</span>
      ),
    },
    // Kolom Aksi sengaja tidak ada: koreksi & hapus log hanya lewat dialog
    // detail (klik baris), dan hanya untuk super admin — user lain cuma
    // melihat detail tanpa tombol aksi.
  ];

  const saveCorrection = async () => {
    if (!editRow || !editJenis) {
      toast.error("Pilih jenis stok yang benar.");
      return;
    }
    setEditBusy(true);
    try {
      const { data, error } = await supabase.rpc("admin_correct_txn_item", {
        p_transaction_id: editRow.transactionId,
        p_item_id: editRow.itemId,
        p_new_status_aset:
          editJenis === "retur" ? "ASSET RETUR" : editJenis === "unready" ? "UNREADY" : "ASSET BARU",
        p_reason: editReason.trim() || null,
      });
      if (error) throw new Error(error.message);
      const res = data as { moved: boolean; doc: string | null; old_status: string; new_status: string; note?: string } | null;
      toast.success(
        res?.moved
          ? `Jenis stok dikoreksi (${res.old_status} → ${res.new_status}). Stok antar lokasi disesuaikan.`
          : "Jenis stok diperbarui."
      );
      setEditRow(null);
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal mengoreksi.");
    } finally {
      setEditBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteRow) return;
    setDeleteBusy(true);
    try {
      const { data, error } = await supabase.rpc("void_inventory_transaction", {
        p_transaction_id: deleteRow.transactionId,
      });
      if (error) throw new Error(error.message);
      const res = data as { deleted: boolean; doc: string; ledger_rows: number } | null;
      toast.success(`Log ${res?.doc ?? ""} dihapus, stok dikembalikan.`);
      setDeleteRow(null);
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menghapus.");
    } finally {
      setDeleteBusy(false);
    }
  };

  const handleExport = async () => {
    // Guard klik ganda: export adalah aksi eksplisit yang boleh menunggu.
    if (exporting) return;
    setExporting(true);
    try {
      const filters: TransactionLogFilters = {
        dateFrom,
        dateTo,
        jenis,
        jenisStok,
        search: debouncedSearch,
      };
      const res = await fetchTransactionLog(supabase, filters, 1, 50_000, true);
      if (res.rows.length === 0) {
        toast.error("Tidak ada data untuk diekspor.");
        return;
      }
      // S-20: export diam-diam terpotong di 50.000 baris adalah laporan
      // audit yang tidak lengkap tanpa disadari — peringatkan tegas
      // SEBELUM file ditulis, supaya pengguna tahu Excel ini parsial.
      if (res.exportTruncated) {
        toast.warning(
          `Export terpotong di ${TRANSACTION_LOG_EXPORT_LIMIT.toLocaleString("id-ID")} baris dari total ${res.totalCount.toLocaleString("id-ID")} baris — persempit filter tanggal/pencarian untuk mengekspor semuanya.`
        );
      }
      // File Excel dibaca seperti jurnal: tanggal tertua di atas, terbaru di
      // bawah. Tampilan layar tidak berubah (tetap terbaru di atas).
      await exportToExcel(
        "log-transaksi",
        sortLogRowsOldestFirst(res.rows).map((r) => ({
          Tanggal: r.txnDate,
          Ticket: r.ticket,
          "No Dokumen": r.docNumber,
          Tipe: txnTypeLabel(r.txnType),
          "No Resi / No SJ": displayResi(r),
          Gerai: r.gerai,
          SKU: r.sku,
          Barcode: r.barcode,
          Barang: r.itemName,
          IN: r.qtyChange > 0 ? r.qtyChange : "",
          OUT: r.qtyChange < 0 ? Math.abs(r.qtyChange) : "",
          "Stok Setelah": r.qtyAfter,
          "Jenis Stok": r.jenisStokLabel,
          "Status Asset": r.statusAset,
          Lokasi: r.location,
          Referensi: r.reference,
          "Bukti Surat Jalan": parseProofUrls(r.suratJalanUrl).join(" | "),
          Keterangan: r.notes,
          User: r.userName,
        }))
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal mengekspor.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Log Transaksi"
        description="Buku kas pergerakan barang — setiap baris IN/OUT tercatat detail."
        actions={
          <Button
            variant="outline"
            size="sm"
            className={DARK_OUTLINE_BTN}
            onClick={handleExport}
            disabled={exporting}
          >
            <Download className="mr-1 h-4 w-4" /> Download Excel
          </Button>
        }
      />

      <div className="grid grid-cols-3 gap-3">
        <GlassCard className="border-ok-500/30">
          <CardContent className="pt-4">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">TOTAL IN</p>
            <p className="tnum font-display text-[27px] font-extrabold leading-tight text-ok-100">+{formatQty(totalIn)}</p>
          </CardContent>
        </GlassCard>
        <GlassCard className="border-brand-500/40">
          <CardContent className="pt-4">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">TOTAL OUT</p>
            <p className="tnum font-display text-[27px] font-extrabold leading-tight text-brand-200">-{formatQty(totalOut)}</p>
          </CardContent>
        </GlassCard>
        <GlassCard>
          <CardContent className="pt-4">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">SELISIH IN − OUT</p>
            <p className={`tnum font-display text-[27px] font-extrabold leading-tight ${totalIn - totalOut >= 0 ? "text-warn-100" : "text-brand-200"}`}>
              {totalIn - totalOut >= 0 ? "+" : ""}{formatQty(totalIn - totalOut)}
            </p>
          </CardContent>
        </GlassCard>
      </div>

      <GlassCard>
        <CardContent className="space-y-4 pt-6">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm text-ink-300">Filter:</span>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => changeDateFrom(e.target.value)}
              className="h-9 rounded-xl border border-white/10 bg-white/10 px-3 text-sm font-semibold text-white"
            />
            <span className="text-sm text-ink-300">s/d</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => changeDateTo(e.target.value)}
              className="h-9 rounded-xl border border-white/10 bg-white/10 px-3 text-sm font-semibold text-white"
            />
            {(dateFrom || dateTo || jenis || jenisStok) && (
              <Button variant="outline" size="sm" className={DARK_OUTLINE_BTN} onClick={resetFilters}>
                Reset
              </Button>
            )}
            <div className="ml-auto flex gap-3">
              <div className="w-44">
                <Select
                  placeholder="Jenis stok: Semua"
                  value={jenisStok}
                  className="rounded-xl border-white/10 bg-white/10 font-semibold text-white"
                  onValueChange={changeJenisStok}
                  options={[
                    { value: "baru", label: "Stok Baru" },
                    { value: "retur", label: "Stok Retur" },
                    { value: "unready", label: "Stok Unready" },
                  ]}
                />
              </div>
              <div className="w-48">
                <Select
                  placeholder="Semua IN & OUT"
                  value={jenis}
                  className="rounded-xl border-white/10 bg-white/10 font-semibold text-white"
                  onValueChange={changeJenis}
                  options={[
                    { value: "in", label: "IN saja" },
                    { value: "out", label: "OUT saja" },
                  ]}
                />
              </div>
            </div>
          </div>

          {/* S-20: peringatan persisten bila total baris sudah mencapai /
              melewati batas export — export Excel hanya mengambil
              TRANSACTION_LOG_EXPORT_LIMIT baris pertama. */}
          {totalCount >= TRANSACTION_LOG_EXPORT_LIMIT && (
            <p className="flex items-start gap-2 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-sm text-warn-100">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                Total baris ({totalCount.toLocaleString("id-ID")}) sudah mencapai
                batas export Excel {TRANSACTION_LOG_EXPORT_LIMIT.toLocaleString("id-ID")}{" "}
                baris — Download Excel hanya mengambil{" "}
                {TRANSACTION_LOG_EXPORT_LIMIT.toLocaleString("id-ID")} baris pertama.
                Persempit filter tanggal/pencarian untuk mengekspor semuanya.
              </span>
            </p>
          )}

          <DataTable
            columns={columns}
            data={rows}
            loading={loading}
            searchValue={searchQuery}
            onSearchChange={setSearchQuery}
            compact
            onRowClick={setDetailRow}
            searchPlaceholder="Cari tanggal, tiket, resi/SJ, barang, gerai, jenis stok…"
            emptyTitle="Tidak ada log"
            emptyDescription="Belum ada pergerakan barang pada filter saat ini."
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
          />
        </CardContent>
      </GlassCard>

      {/* Dialog detail transaksi (klik baris) — gerai, keterangan & rincian lengkap. */}
      <Dialog open={!!detailRow} onOpenChange={(open) => !open && setDetailRow(null)}>
        {detailRow && (
          <>
            <DialogHeader>
              <DialogTitle>Detail Transaksi {detailRow.docNumber}</DialogTitle>
              <DialogDescription>
                {txnTypeLabel(detailRow.txnType)} — {formatDate(detailRow.txnDate)}
              </DialogDescription>
            </DialogHeader>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Tanggal Transaksi</dt>
                <dd className="font-bold">{formatDate(detailRow.txnDate)}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Referensi</dt>
                <dd className="font-bold">{detailRow.reference || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Ticket</dt>
                <dd className="font-bold">{detailRow.ticket || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">No Resi / No SJ</dt>
                <dd className="font-bold">{displayResi(detailRow) || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Lokasi</dt>
                <dd className="font-bold">{detailRow.location || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Status Asset</dt>
                <dd className="font-bold">
                  {detailRow.statusAset || detailRow.jenisStokLabel || "—"}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Gerai</dt>
                <dd className="font-bold">{detailRow.gerai || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">User</dt>
                <dd className="font-bold">{detailRow.userName}</dd>
              </div>
              <div className="col-span-2">
                <dt className="text-xs font-extrabold uppercase tracking-wider text-ink-500">Catatan</dt>
                <dd className="font-bold break-words">{detailRow.notes || detailRow.docNumber || "—"}</dd>
              </div>
            </dl>
            {(() => {
              const corrected =
                detailRow.corrected ||
                detailRows.some((r) => r.corrected);
              return corrected ? (
                <p className="mt-3 rounded-xl border border-warn-500/40 bg-warn-500/10 px-3 py-2 text-xs font-semibold text-warn-100">
                  Koreksi stok tercatat: status asset di bawah adalah status setelah koreksi
                  terakhir. Stok fisik dipindahkan antar lokasi oleh transaksi koreksi, jadi
                  total gudang tidak berubah.
                </p>
              ) : null;
            })()}
            <div className="mt-4">
              <h3 className="mb-2 text-sm font-semibold">Foto Surat Jalan</h3>
              <ProofImage url={detailRow.suratJalanUrl || null} label={detailRow.docNumber} variant="large" />
            </div>
            <div className="mt-4">
              <h3 className="mb-2 text-sm font-semibold">Rincian Barang</h3>
              <Table dark={false}>
                <TableHeader>
                  <TableRow>
                    <TableHead>SKU</TableHead>
                    <TableHead>Nama</TableHead>
                    <TableHead className="text-right">Perubahan</TableHead>
                    <TableHead className="text-right">Stok Setelah</TableHead>
                    <TableHead>Status Asset</TableHead>
                    <TableHead>Resi / SJ</TableHead>
                    <TableHead>Gerai</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detailLoading ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-ink-500">
                        Memuat rincian…
                      </TableCell>
                    </TableRow>
                  ) : detailRows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-center text-ink-500">
                        Tidak ada rincian barang.
                      </TableCell>
                    </TableRow>
                  ) : (
                    detailRows.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell className="font-bold">{r.sku}</TableCell>
                        <TableCell>{r.itemName}</TableCell>
                        <TableCell className="text-right">
                          {r.qtyChange > 0
                            ? `+${formatQty(r.qtyChange)}`
                            : `-${formatQty(Math.abs(r.qtyChange))}`}
                        </TableCell>
                        <TableCell className="text-right">{formatQty(r.qtyAfter)}</TableCell>
                        <TableCell>
                          {r.statusAset || r.jenisStokLabel || "—"}
                          {r.corrected && (
                            <span className="ml-1 text-[11px] font-semibold text-warn-100">(koreksi)</span>
                          )}
                        </TableCell>
                        <TableCell className="max-w-[160px] truncate" title={displayResi(r)}>
                          {displayResi(r) || "—"}
                        </TableCell>
                        <TableCell>{r.gerai || "—"}</TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
            <DialogFooter>
              {isSuperAdmin && (
                <>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setEditRow(detailRow);
                      setEditJenis("");
                      setEditReason("");
                      setDetailRow(null);
                    }}
                  >
                    Koreksi jenis stok
                  </Button>
                  <Button
                    variant="destructive"
                    onClick={() => {
                      setDeleteRow(detailRow);
                      setDetailRow(null);
                    }}
                  >
                    Hapus log
                  </Button>
                </>
              )}
              <Button variant="outline" onClick={() => setDetailRow(null)}>
                Tutup
              </Button>
            </DialogFooter>
          </>
        )}
      </Dialog>

      {/* Dialog koreksi jenis stok (khusus super admin) */}
      <Dialog open={!!editRow} onOpenChange={(o) => !o && setEditRow(null)}>
        <DialogHeader>
          <DialogTitle>Koreksi Jenis Stok</DialogTitle>
          <DialogDescription>
            {editRow && (
              <>
                {editRow.itemName} ({editRow.sku}) — {editRow.docNumber}
                <br />
                Jenis saat ini: <b>{editRow.jenisStokLabel || "—"}</b> · Lokasi: {editRow.location}
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <Label>Jenis stok yang benar</Label>
            <div className="mt-1">
              <Select
                placeholder="Pilih jenis stok…"
                value={editJenis}
                onValueChange={setEditJenis}
                options={[
                  { value: "baru", label: "Baru (Stok Barang Baru)" },
                  { value: "retur", label: "Retur (Stok Barang Retur)" },
                  { value: "unready", label: "Unready (Stok Unready)" },
                ]}
              />
            </div>
          </div>
          <div>
            <Label>Alasan koreksi</Label>
            <Textarea aria-label="Alasan koreksi"
              className="mt-1"
              rows={2}
              placeholder="cth: seharusnya ASSET RETUR sesuai permintaan A2610140956"
              value={editReason}
              onChange={(e) => setEditReason(e.target.value)}
            />
          </div>
          <p className="text-xs text-ink-500">
            Menyimpan akan memindahkan stok antar lokasi di database agar saldo benar,
            dan dicatat sebagai transaksi koreksi.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setEditRow(null)} disabled={editBusy}>
            Batal
          </Button>
          <Button onClick={saveCorrection} disabled={editBusy || !editJenis}>
            {editBusy ? "Menyimpan…" : "Simpan Koreksi"}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Dialog hapus log transaksi (khusus super admin) */}
      <Dialog open={!!deleteRow} onOpenChange={(o) => !o && setDeleteRow(null)}>
        <DialogHeader>
          <DialogTitle>Hapus Log Transaksi</DialogTitle>
          <DialogDescription>
            {deleteRow && (
              <>
                {deleteRow.itemName} ({deleteRow.sku}) — {deleteRow.docNumber}
                <br />
                <br />
                Log transaksi ini akan <b>dihapus permanen</b> dan stok akan{" "}
                <b>dikembalikan</b> seperti sebelum transaksi ini (dibatalkan).
                <br />
                <br />
                Lanjutkan?
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDeleteRow(null)} disabled={deleteBusy}>
            Batal
          </Button>
          <Button
            variant="destructive"
            onClick={confirmDelete}
            disabled={deleteBusy}
          >
            {deleteBusy ? "Menghapus…" : "Ya, Hapus"}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
