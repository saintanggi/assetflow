import { useCallback, useEffect, useRef, useState } from "react";
import type { HTMLAttributes } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import { loadXlsx } from "../lib/xlsxLazy";
import { Download, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { chunkArray, fetchAllPages } from "../lib/supabasePagination";
import {
  fetchRequestsPage,
  type RequestPageRow,
  type RequestTabCounts,
} from "../lib/paginationRpc";
import {
  fetchRequestItemsExport,
  type RequestItemExportRow,
} from "../lib/exportRpc";
import { useAuth } from "../context/AuthContext";
import { PageHeader } from "../components/PageHeader";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { CardContent } from "../components/ui/card";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Textarea } from "../components/ui/textarea";
import { DataTable } from "../components/DataTable";
import { requestStatusVariant, badgeDarkClass } from "../lib/statusColors";
import { todayLocalDate } from "../lib/format";
import { cn } from "../lib/utils";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import {
  REQUEST_STATUS_LABELS,
  type Request,
} from "../types/database";

type Tab = "semua" | "diajukan" | "aktif" | "selesai" | "ditolak";

const TABS: { id: Tab; label: string }[] = [
  { id: "semua", label: "Semua" },
  { id: "diajukan", label: "Perlu Direview" },
  { id: "aktif", label: "Aktif (Proses/Kirim)" },
  { id: "selesai", label: "Selesai" },
  { id: "ditolak", label: "Ditolak" },
];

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

/** Ukuran halaman default Permintaan (sama seperti sebelumnya). */
const DEFAULT_PAGE_SIZE = 15;
/** Jeda debounce pencarian tabel sebelum RPC dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

/** Petakan satu baris RPC → Request (kolom sama persis dengan select("*")). */
function toRequest(r: RequestPageRow): Request {
  return {
    id: r.id,
    request_number: r.requestNumber,
    ticket_no: r.ticketNo ?? "",
    request_date: r.requestDate,
    branch_name: r.branchName,
    branch_code: r.branchCode,
    status: r.status as Request["status"],
    requested_by: r.requestedBy,
    reviewed_by: r.reviewedBy,
    reviewed_at: r.reviewedAt,
    rejection_reason: r.rejectionReason,
    notes: r.notes,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

const TAB_STATUSES: Record<Exclude<Tab, "semua">, string[]> = {
  diajukan: ["diajukan"],
  aktif: ["disetujui", "disetujui_sebagian", "diproses"],
  selesai: ["selesai"],
  ditolak: ["ditolak"],
};

function tabMatches(tab: Tab, status: string): boolean {
  return tab === "semua" || TAB_STATUSES[tab].includes(status);
}

/** Normalisasi pencarian toleran — sama seperti RPC & DataTable. */
const normSearch = (s: string) => s.toLowerCase().replace(/[\s_]+/g, "");

/**
 * Filter pencarian tabel client-side untuk jalur fallback legacy — memakai
 * himpunan field yang SAMA dengan RPC get_requests_page (no. permintaan /
 * tanggal / no tiket / gerai / kode gerai / status).
 */
function matchesRequestTableSearch(row: Request, query: string): boolean {
  const q = normSearch(query);
  if (!q) return true;
  return [row.request_number, row.request_date, row.ticket_no, row.branch_name, row.branch_code, row.status].some(
    (v) => v != null && normSearch(String(v)).includes(q)
  );
}

export function RequestListPage() {
  const { hasPermission, isSuperAdmin } = useAuth();
  // rows = HANYA halaman aktif (server-side); total & counts dihitung server.
  const [rows, setRows] = useState<Request[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalCount, setTotalCount] = useState(0);
  const [tabCounts, setTabCounts] = useState<RequestTabCounts>({
    semua: 0,
    diajukan: 0,
    aktif: 0,
    selesai: 0,
    ditolak: 0,
  });
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  // Tab awal boleh datang dari URL (?tab=aktif) — dipakai menu "Kirim" di
  // navigasi bawah HP supaya langsung membuka antrean kirim.
  const [searchParams] = useSearchParams();
  const initialTab: Tab = (() => {
    const t = searchParams.get("tab");
    return (["semua", "diajukan", "aktif", "selesai", "ditolak"] as Tab[]).includes(t as Tab)
      ? (t as Tab)
      : "semua";
  })();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [reqSearch, setReqSearch] = useState(() => searchParams.get("q") ?? "");
  useEffect(() => {
    const q = searchParams.get("q");
    if (q !== null) setReqSearch(q);
  }, [searchParams]);

  // Filter tanggal & pencarian database (tiket, gerai, resi, barcode, SN).
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [serverQuery, setServerQuery] = useState("");
  // Lacak hanya diterapkan saat tombol "Cari" ditekan (bukan tiap ketikan).
  const [appliedQuery, setAppliedQuery] = useState("");
  const [debouncedReqSearch, setDebouncedReqSearch] = useState(() => searchParams.get("q") ?? "");
  const [exporting, setExporting] = useState(false);

  // Pencarian tabel di-debounce: input tetap responsif, RPC hanya jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedReqSearch(reqSearch);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [reqSearch]);

  // Ganti tab/tanggal → kembali ke halaman 1.
  const changeTab = (t: Tab) => {
    setTab(t);
    setPageIndex(0);
  };
  const changeDateFrom = (v: string) => {
    setDateFrom(v);
    setPageIndex(0);
  };
  const changeDateTo = (v: string) => {
    setDateTo(v);
    setPageIndex(0);
  };

  /**
   * Jalur fallback legacy (K-4): kode load lama dipertahankan apa adanya —
   * Lacak via dua fetchAllPages + ambil per id, atau muat SEMUA permintaan.
   * Dipakai hanya bila RPC get_requests_page gagal (migrasi 20261210000003
   * belum diterapkan di Supabase live).
   */
  const fetchLegacyRows = async (q: string, from: string, to: string): Promise<Request[]> => {
    const query = q.trim();
    if (query) {
      const clean = query.replace(/[%_,]/g, "");
      const pat = `%${clean}%`;
      const [reqMatch, itemMatch] = await Promise.all([
        fetchAllPages<{ id: string }>((start, end) =>
          supabase
            .from("requests")
            .select("id")
            .or(
              `ticket_no.ilike.${pat},request_number.ilike.${pat},branch_name.ilike.${pat},branch_code.ilike.${pat}`
            )
            .order("id", { ascending: true })
            .range(start, end)
        ),
        fetchAllPages<{ request_id: string }>((start, end) =>
          supabase
            .from("request_items")
            .select("request_id")
            .or(
              `barcode.ilike.${pat},serial_number.ilike.${pat},resi.ilike.${pat},notes.ilike.${pat}`
            )
            .order("id", { ascending: true })
            .range(start, end)
        ),
      ]);
      const idSet = new Set<string>();
      for (const r of reqMatch) idSet.add(r.id);
      for (const i of itemMatch) idSet.add(i.request_id);
      if (idSet.size === 0) return [];
      const matched: Request[] = [];
      for (const batch of chunkArray([...idSet], 100)) {
        let qBuilder = supabase.from("requests").select("*").in("id", batch);
        if (from) qBuilder = qBuilder.gte("request_date", from);
        if (to) qBuilder = qBuilder.lte("request_date", to);
        const { data, error } = await qBuilder;
        if (error) throw new Error(error.message);
        matched.push(...((data ?? []) as Request[]));
      }
      matched.sort((a, b) => {
        if (a.request_date !== b.request_date) {
          return a.request_date < b.request_date ? -1 : 1;
        }
        return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
      });
      return matched;
    }
    // Muat seluruh permintaan bertahap (tanpa limit 500/1.000 PostgREST) agar
    // data lama maupun terbaru selalu tampil sinkron bertahun-tahun.
    return await fetchAllPages<Request>((start, end) => {
      let qBuilder = supabase
        .from("requests")
        .select("*")
        .order("request_date", { ascending: true })
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(start, end);
      if (from) qBuilder = qBuilder.gte("request_date", from);
      if (to) qBuilder = qBuilder.lte("request_date", to);
      return qBuilder;
    });
  };

  /**
   * Jalur utama (K-4): SATU RPC get_requests_page per halaman (15 baris) +
   * count exact + tab counts server. Lacak (appliedQuery) + filter tanggal +
   * tab + pencarian tabel semuanya dihitung server.
   */
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchRequestsPage(supabase, {
        search: appliedQuery,
        tableSearch: debouncedReqSearch,
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        tab,
        page: pageIndex + 1,
        pageSize,
      });
      setRows(res.rows.map(toRequest));
      setTotalCount(res.totalCount);
      setTabCounts(res.tabCounts);
      if (res.rows.length === 0 && pageIndex > 0 && res.totalCount > 0) {
        setPageIndex(pageIndex - 1);
      }
    } catch {
      try {
        const all = await fetchLegacyRows(appliedQuery, dateFrom, dateTo);
        const c: Record<Tab, number> = {
          semua: all.length,
          diajukan: 0,
          aktif: 0,
          selesai: 0,
          ditolak: 0,
        };
        for (const r of all) {
          if (r.status === "diajukan") c.diajukan++;
          else if (r.status === "selesai") c.selesai++;
          else if (r.status === "ditolak") c.ditolak++;
          else c.aktif++;
        }
        setTabCounts(c);
        const filtered = all
          .filter((r) => tabMatches(tab, r.status))
          .filter((r) => matchesRequestTableSearch(r, debouncedReqSearch));
        setRows(
          filtered.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize)
        );
        setTotalCount(filtered.length);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Gagal memuat daftar permintaan.");
      }
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedQuery, debouncedReqSearch, dateFrom, dateTo, tab, pageIndex, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  // load() terbaru untuk dipakai ulang setelah edit/hapus.
  const loadRef = useRef(load);
  loadRef.current = load;

  // Edit & hapus (superadmin).
  const [editReq, setEditReq] = useState<Request | null>(null);
  const [eTicket, setETicket] = useState("");
  const [eBranch, setEBranch] = useState("");
  const [eBranchCode, setEBranchCode] = useState("");
  const [eDate, setEDate] = useState("");
  const [eNotes, setENotes] = useState("");
  const [eSaving, setESaving] = useState(false);
  const [delReq, setDelReq] = useState<Request | null>(null);
  const [delBusy, setDelBusy] = useState(false);


  const exportRekapExcel = async () => {
    setExporting(true);
    try {
      // Export memakai SELURUH baris terfilter (bukan cuma halaman aktif):
      // RPC export mode (p_export=true, maks 5.000 baris) atau legacy
      // full-load bila RPC gagal. Pencarian kotak tabel (reqSearch) tidak
      // ikut — sama seperti sebelumnya (export memakai filter Lacak/tanggal/tab).
      let exportRows: Request[];
      try {
        const res = await fetchRequestsPage(supabase, {
          search: appliedQuery,
          tableSearch: "",
          dateFrom: dateFrom || null,
          dateTo: dateTo || null,
          tab,
          page: 1,
          pageSize: 50,
          exportMode: true,
        });
        exportRows = res.rows.map(toRequest);
      } catch {
        const all = await fetchLegacyRows(appliedQuery, dateFrom, dateTo);
        exportRows = all.filter((r) => tabMatches(tab, r.status));
      }
      if (exportRows.length === 0) {
        toast.error("Tidak ada data permintaan untuk diekspor.");
        return;
      }
      const reqIds = exportRows.map((r) => r.id);
      const reqById = new Map(exportRows.map((r) => [r.id, r]));
      // S-15: baris item rekap dari 1 RPC get_request_items_export —
      // bila RPC gagal/belum diterapkan, jatuh kembali ke loader lama
      // (fetchAllPages per chunk 100 request_id).
      let allItems: RequestItemExportRow[];
      try {
        allItems = await fetchRequestItemsExport(supabase, reqIds);
      } catch {
        allItems = [];
        for (const batch of chunkArray(reqIds, 100)) {
          const chunkItems = await fetchAllPages<RequestItemExportRow>(
            (start, end) =>
              supabase
                .from("request_items")
                .select(
                  "request_id, qty_requested, qty_approved, qty_shipped, barcode, serial_number, item_type, status_aset, resi, item_status, notes, inventory_items(sku, name)"
                )
                .in("request_id", batch)
                .order("created_at", { ascending: true })
                .order("id", { ascending: true })
                .range(start, end)
          );
          allItems.push(...chunkItems);
        }
      }

      const headers = [
        "In Progress Date",
        "NO. PERMINTAAN",
        "NO TICKET",
        "CABANG/GERAI",
        "KODE GERAI",
        "NAMA BARANG",
        "QTY",
        "DISETUJUI",
        "TERKIRIM",
        "KETERANGAN",
        "RESI",
        "BARCODE",
        "TYPE BARANG",
        "STATUS REQUEST",
        "STATUS ASSET",
        "STATUS TERKIRIM",
      ];

      const sheetRows: (string | number)[][] = [headers];
      for (const it of allItems) {
        const req = reqById.get(it.request_id);
        if (!req) continue;
        const inv = Array.isArray(it.inventory_items) ? it.inventory_items[0] : it.inventory_items;
        const snList: string[] = [];
        const srList: string[] = [];
        for (const n of (it.notes ?? "").split("\n")) {
          for (const p of n.split("|").map((s) => s.trim())) {
            const ketM = p.match(/^Ket:\s*(.+)$/i);
            const srM = p.match(/^Status request:\s*(.+)$/i);
            if (ketM) snList.push(ketM[1].trim());
            else if (srM) srList.push(srM[1].trim());
          }
        }
        if (snList.length === 0 && it.serial_number) {
          snList.push(it.serial_number);
        }
        const statusTerkirim =
          it.item_status === "terkirim"
            ? "TERKIRIM"
            : ["pending_sebagian", "menunggu_stok"].includes(it.item_status)
              ? "PENDING"
              : it.item_status.toUpperCase();

        sheetRows.push([
          req.request_date ?? "",
          req.request_number ?? "",
          req.ticket_no ?? "",
          req.branch_name ?? "",
          req.branch_code ?? "",
          inv?.name ?? "—",
          Number(it.qty_requested ?? 0),
          it.qty_approved != null ? Number(it.qty_approved) : 0,
          Number(it.qty_shipped ?? 0),
          snList.join(", "),
          (it.resi ?? "").replace(/\n/g, ", "),
          (it.barcode ?? "").replace(/\n/g, ", "),
          it.item_type ?? "",
          [...new Set(srList)].join(", "),
          it.status_aset ?? "ASSET BARU",
          statusTerkirim,
        ]);
      }

      // Pustaka Excel dimuat dinamis — chunk xlsx hanya diunduh saat export.
      const XLSX = await loadXlsx();
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheetRows), "REKAP_PENGIRIMAN");
      const today = todayLocalDate();
      XLSX.writeFile(wb, `Rekap_Pengiriman_${today}.xlsx`);
      toast.success(`Rekap Excel berhasil diunduh (${sheetRows.length - 1} baris barang).`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal mengekspor Excel.");
    } finally {
      setExporting(false);
    }
  };

  const openEdit = (r: Request) => {
    setEditReq(r);
    setETicket(r.ticket_no ?? "");
    setEBranch(r.branch_name ?? "");
    setEBranchCode(r.branch_code ?? "");
    setEDate(r.request_date ?? "");
    setENotes(r.notes ?? "");
  };

  const saveEdit = async () => {
    if (!editReq) return;
    setESaving(true);
    try {
      const { error } = await supabase
        .from("requests")
        .update({
          ticket_no: eTicket.trim() || null,
          branch_name: eBranch.trim(),
          branch_code: eBranchCode.trim() || null,
          request_date: eDate || editReq.request_date,
          notes: eNotes.trim() || null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", editReq.id);
      if (error) throw new Error(error.message);
      toast.success("Permintaan diperbarui.");
      setEditReq(null);
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menyimpan.");
    } finally {
      setESaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!delReq) return;
    setDelBusy(true);
    try {
      // Trigger database secara atomik menghapus ledger/transaksi turunan dan
      // mengembalikan saldo bersih tanpa membuat baris IN/OUT pembalik.
      const { error: delErr } = await supabase.from("requests").delete().eq("id", delReq.id);
      if (delErr) throw new Error(delErr.message);
      toast.success(`Permintaan ${delReq.ticket_no ?? delReq.request_number} dihapus; stok dipulihkan tanpa menambah history IN/OUT.`);
      setDelReq(null);
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menghapus.");
    } finally {
      setDelBusy(false);
    }
  };

  const columns: ColumnDef<Request, unknown>[] = [
    {
      header: "No. Permintaan",
      accessorKey: "request_number",
      cell: ({ row }) => (
        <Link
          to={`/permintaan/${row.original.id}`}
          className="font-mono text-sm text-brand-200 hover:underline"
        >
          {row.original.request_number}
        </Link>
      ),
    },
    { header: "Tanggal", accessorKey: "request_date" },
    { header: "No Tiket", accessorKey: "ticket_no" },
    {
      header: "Cabang / Gerai",
      accessorKey: "branch_name",
      cell: ({ row }) => (
        <div>
          <div className="font-bold">{row.original.branch_name}</div>
          {row.original.branch_code && (
            <div className="font-mono text-xs text-ink-300">{row.original.branch_code}</div>
          )}
        </div>
      ),
    },
    {
      header: "Status",
      accessorKey: "status",
      cell: ({ row }) => (
        <Badge
          variant={requestStatusVariant[row.original.status]}
          className={badgeDarkClass[requestStatusVariant[row.original.status]]}
        >
          {REQUEST_STATUS_LABELS[row.original.status]}
        </Badge>
      ),
    },
    ...(isSuperAdmin
      ? [
          {
            header: "",
            id: "aksi",
            cell: ({ row }: { row: { original: Request } }) => (
              <div className="flex gap-1">
                <Button variant="outline" size="sm" className={DARK_OUTLINE_BTN} onClick={() => openEdit(row.original)}>
                  <Pencil className="h-3 w-3" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className={cn(DARK_OUTLINE_BTN, "text-brand-200 hover:text-brand-100")}
                  onClick={() => setDelReq(row.original)}
                >
                  <Trash2 className="h-3 w-3" />
                </Button>
              </div>
            ),
          } as ColumnDef<Request, unknown>,
        ]
      : []),
  ];

  // counts tab & filter tab dihitung server (tabCounts); rows sudah halaman
  // aktif dari tab yang dipilih.

  return (
    <div>
      <PageHeader
        title="Permintaan Barang"
        description="Alur permintaan: Kantor input → Gudang review → Helper proses → Kirim."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              className={DARK_OUTLINE_BTN}
              onClick={exportRekapExcel}
              disabled={exporting || loading}
            >
              <Download className="mr-1 h-4 w-4" />
              {exporting ? "Mengekspor…" : "Export Rekap Excel"}
            </Button>
            {hasPermission("requests.create") && (
              <Link to="/permintaan/baru">
                <Button>
                  <Plus className="mr-1 h-4 w-4" /> Buat Permintaan
                </Button>
              </Link>
            )}
          </div>
        }
      />

      {/* Filter tanggal & pencarian penuh ke database (Resi / Barcode / SN / Tiket / Gerai) */}
      <GlassCard className="mb-4">
        <CardContent className="grid gap-3 p-4 sm:grid-cols-12 sm:items-end">
          <form
            className="sm:col-span-6"
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedQuery(serverQuery);
              setPageIndex(0);
            }}
          >
            <Label htmlFor="req-track" className="mb-1 block text-xs font-extrabold uppercase tracking-wider text-ink-300">
              Lacak Database (No Tiket, Gerai, No Resi, Barcode, atau Serial Number)
            </Label>
            <div className="flex gap-2">
              <Input
                id="req-track"
                value={serverQuery}
                onChange={(e) => setServerQuery(e.target.value)}
                placeholder="Ketik resi, barcode, SN, no tiket, atau nama gerai…"
                className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
              />
              <Button type="submit" variant="outline" className={DARK_OUTLINE_BTN} disabled={loading}>
                <Search className="mr-1 h-4 w-4" /> Cari
              </Button>
            </div>
          </form>
          <div className="sm:col-span-2">
            <Label htmlFor="req-from" className="mb-1 block text-xs font-extrabold uppercase tracking-wider text-ink-300">Dari Tanggal</Label>
            <Input
              id="req-from"
              type="date"
              value={dateFrom}
              onChange={(e) => changeDateFrom(e.target.value)}
              className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
            />
          </div>
          <div className="sm:col-span-2">
            <Label htmlFor="req-to" className="mb-1 block text-xs font-extrabold uppercase tracking-wider text-ink-300">Sampai Tanggal</Label>
            <Input
              id="req-to"
              type="date"
              value={dateTo}
              onChange={(e) => changeDateTo(e.target.value)}
              className="rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold"
            />
          </div>
          <div className="sm:col-span-2">
            {(serverQuery || dateFrom || dateTo) && (
              <Button
                variant="ghost"
                className="w-full text-ink-300 hover:bg-white/10 hover:text-white"
                onClick={() => {
                  setServerQuery("");
                  setAppliedQuery("");
                  setDateFrom("");
                  setDateTo("");
                  setPageIndex(0);
                }}
              >
                <X className="mr-1 h-4 w-4" /> Reset Filter
              </Button>
            )}
          </div>
        </CardContent>
      </GlassCard>

      <div className="mb-4 flex flex-wrap gap-2">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => changeTab(t.id)}
            className={`rounded-xl px-3 py-1.5 text-sm font-bold transition ${
              tab === t.id
                ? "bg-gradient-to-r from-brand-600 to-brand-800 text-[#ffffff] shadow-glow ring-1 ring-brand-500/40"
                : "bg-white/[0.05] font-bold text-ink-300 ring-1 ring-white/10 hover:bg-white/10 hover:text-white"
            }`}
          >
            {t.label}
            <span className="tnum ml-1.5 text-xs opacity-70">{tabCounts[t.id]}</span>
          </button>
        ))}
      </div>

      <DataTable<Request>
        columns={columns}
        data={rows}
        loading={loading}
        searchPlaceholder="Cari no. permintaan / tiket / gerai…"
        searchValue={reqSearch}
        onSearchChange={setReqSearch}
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
        emptyTitle="Belum ada permintaan"
        emptyDescription="Permintaan yang dibuat akan muncul di sini."
        renderCard={(row) => (
          <div className="space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <Link
                  to={`/permintaan/${row.id}`}
                  className="font-mono text-sm font-medium text-brand-200 hover:underline"
                >
                  {row.request_number}
                </Link>
                <div className="truncate text-xs text-ink-300">
                  {row.ticket_no} • {row.request_date}
                </div>
              </div>
              <Badge
                variant={requestStatusVariant[row.status]}
                className={badgeDarkClass[requestStatusVariant[row.status]]}
              >
                {REQUEST_STATUS_LABELS[row.status]}
              </Badge>
            </div>
            <div>
              <div className="font-bold">{row.branch_name}</div>
              {row.branch_code && (
                <div className="font-mono text-xs text-ink-300">{row.branch_code}</div>
              )}
            </div>
            {isSuperAdmin && (
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className={cn(DARK_OUTLINE_BTN, "flex-1")}
                  onClick={() => openEdit(row)}
                >
                  <Pencil className="mr-1 h-3 w-3" /> Ubah
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className={cn(DARK_OUTLINE_BTN, "flex-1 text-brand-200 hover:text-brand-100")}
                  onClick={() => setDelReq(row)}
                >
                  <Trash2 className="mr-1 h-3 w-3" /> Hapus
                </Button>
              </div>
            )}
          </div>
        )}
      />

      {/* Dialog edit (superadmin) */}
      <Dialog open={!!editReq} onOpenChange={(o) => !o && setEditReq(null)}>
        <DialogHeader>
          <DialogTitle>Edit Permintaan — {editReq?.ticket_no ?? editReq?.request_number}</DialogTitle>
          <DialogDescription>Ubah data header permintaan. Khusus superadmin.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 px-1 py-2 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>No Tiket</Label>
            <Input value={eTicket} onChange={(e) => setETicket(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Tanggal</Label>
            <Input type="date" value={eDate} onChange={(e) => setEDate(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Cabang / Gerai</Label>
            <Input value={eBranch} onChange={(e) => setEBranch(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Kode Gerai</Label>
            <Input value={eBranchCode} onChange={(e) => setEBranchCode(e.target.value)} />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Catatan</Label>
            <Textarea rows={3} value={eNotes} onChange={(e) => setENotes(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setEditReq(null)} disabled={eSaving}>
            Batal
          </Button>
          <Button onClick={saveEdit} disabled={eSaving}>
            {eSaving ? "Menyimpan…" : "Simpan"}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Dialog hapus (superadmin) */}
      <Dialog open={!!delReq} onOpenChange={(o) => !o && setDelReq(null)}>
        <DialogHeader>
          <DialogTitle>Hapus Permintaan?</DialogTitle>
          <DialogDescription>
            {delReq?.ticket_no ?? delReq?.request_number} dan semua history transaksi OUT terkait
            akan dihapus permanen. Saldo stok dipulihkan seperti sebelum permintaan, tanpa membuat
            history IN/OUT pembalik. Jika stoknya sudah dipakai transaksi berikutnya, saldo lokasi dapat menjadi
            negatif dan perlu direkonsiliasi. Tindakan ini hanya untuk Super Admin dan tidak dapat dibatalkan.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDelReq(null)} disabled={delBusy}>
            Batal
          </Button>
          <Button variant="destructive" onClick={confirmDelete} disabled={delBusy}>
            {delBusy ? "Menghapus…" : "Ya, Hapus"}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
