import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { buildSearchPattern } from "../lib/format";
import { badgeDarkClass, poStatusVariant } from "../lib/statusColors";
import { PageHeader } from "../components/PageHeader";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { DataTable } from "../components/DataTable";

export type PoStatus = "draft" | "ordered" | "received_partial" | "received" | "cancelled";

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white";

export const PO_STATUS_LABELS: Record<PoStatus, string> = {
  draft: "Draft",
  ordered: "Dipesan",
  received_partial: "Diterima Sebagian",
  received: "Diterima Penuh",
  cancelled: "Dibatalkan",
};

const fmtRp = (n: number) => `Rp ${n.toLocaleString("id-ID")}`;

interface PoRow {
  id: string;
  po_number: string;
  supplier: { name: string } | { name: string }[] | null;
  status: PoStatus;
  order_date: string;
  expected_date: string | null;
  total_amount: number;
  itemCount: number;
}

const poColumns: ColumnDef<PoRow, unknown>[] = [
  {
    header: "No. PO",
    accessorKey: "po_number",
    cell: ({ row }) => (
      <Link to={`/pembelian/${row.original.id}`} className="font-mono font-semibold text-brand-200 hover:underline">
        {row.original.po_number}
      </Link>
    ),
  },
  {
    header: "Supplier",
    accessorKey: "supplier",
    cell: ({ row }) => {
      const s = row.original.supplier;
      const name = Array.isArray(s) ? s[0]?.name : s?.name;
      return <span>{name ?? "—"}</span>;
    },
  },
  {
    header: "Status",
    accessorKey: "status",
    cell: ({ row }) => (
      <Badge variant={poStatusVariant[row.original.status]} className={badgeDarkClass[poStatusVariant[row.original.status]]}>{PO_STATUS_LABELS[row.original.status]}</Badge>
    ),
  },
  {
    header: "Tgl Pesan",
    accessorKey: "order_date",
    cell: ({ row }) =>
      new Date(row.original.order_date).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" }),
  },
  {
    header: "Estimasi Datang",
    accessorKey: "expected_date",
    cell: ({ row }) =>
      row.original.expected_date
        ? new Date(row.original.expected_date).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" })
        : "—",
  },
  {
    header: "Item",
    accessorKey: "itemCount",
    cell: ({ row }) => <span className="tnum">{row.original.itemCount}</span>,
  },
  {
    header: "Total",
    accessorKey: "total_amount",
    cell: ({ row }) => <span className="tnum font-semibold">{fmtRp(Number(row.original.total_amount))}</span>,
  },
];

type Tab = "semua" | "draft" | "ordered" | "received_partial" | "received" | "cancelled";

const TABS: { id: Tab; label: string }[] = [
  { id: "semua", label: "Semua" },
  { id: "draft", label: "Draft" },
  { id: "ordered", label: "Dipesan" },
  { id: "received_partial", label: "Diterima Sebagian" },
  { id: "received", label: "Diterima Penuh" },
  { id: "cancelled", label: "Dibatalkan" },
];

/** Ukuran halaman default PO (sama seperti sebelumnya). */
const DEFAULT_PAGE_SIZE = 15;
/** Jeda debounce pencarian sebelum query dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

const TAB_STATUSES: PoStatus[] = ["draft", "ordered", "received_partial", "received", "cancelled"];

export function PurchaseOrderListPage() {
  // rows = HANYA halaman aktif (server-side); total & counts dihitung server.
  const [rows, setRows] = useState<PoRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalCount, setTotalCount] = useState(0);
  const [tabCounts, setTabCounts] = useState<Record<PoStatus, number>>({
    draft: 0,
    ordered: 0,
    received_partial: 0,
    received: 0,
    cancelled: 0,
  });
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [tableSearch, setTableSearch] = useState("");
  const [debouncedTableSearch, setDebouncedTableSearch] = useState("");
  const [tab, setTab] = useState<Tab>("semua");

  // Pencarian di-debounce: input tetap responsif, query hanya jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedTableSearch(tableSearch);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [tableSearch]);

  // Ganti tab → kembali ke halaman 1.
  const changeTab = (t: Tab) => {
    setTab(t);
    setPageIndex(0);
  };

  /**
   * K-4: paginasi server-side murni PostgREST (.range() + count: exact) —
   * tanpa RPC/DDL baru. Tab counts dari 5 hitung head-only per status.
   * Pencarian tabel memakai pola toleran buildSearchPattern atas No. PO /
   * status / tanggal pesan. Nama supplier tidak ikut tercari: di pencarian
   * client lama pun nilainya objek ("[object Object]"), bukan nama.
   */
  const load = useCallback(async () => {
    setLoading(true);
    try {
      let builder = supabase
        .from("purchase_orders")
        .select(
          "id, po_number, status, order_date, expected_date, total_amount, suppliers(name), purchase_order_items(id)",
          { count: "exact" }
        );
      if (tab !== "semua") builder = builder.eq("status", tab);
      if (debouncedTableSearch.trim()) {
        const pat = buildSearchPattern(debouncedTableSearch.replace(/,/g, ""));
        builder = builder.or(
          `po_number.ilike.${pat},status.ilike.${pat},order_date.ilike.${pat}`
        );
      }
      const [res, counts] = await Promise.all([
        builder
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(pageIndex * pageSize, (pageIndex + 1) * pageSize - 1),
        Promise.all(
          TAB_STATUSES.map(async (s) => {
            const { count, error } = await supabase
              .from("purchase_orders")
              .select("id", { count: "exact", head: true })
              .eq("status", s);
            if (error) throw new Error(error.message);
            return [s, count ?? 0] as const;
          })
        ),
      ]);
      if (res.error) throw new Error(res.error.message);
      const data = (res.data ?? []) as {
        id: string;
        po_number: string;
        status: PoStatus;
        order_date: string;
        expected_date: string | null;
        total_amount: number | string;
        suppliers: { name: string } | { name: string }[] | null;
        purchase_order_items: { id: string }[];
      }[];
      const mapped: PoRow[] = data.map((p) => ({
        id: p.id,
        po_number: p.po_number,
        supplier: p.suppliers,
        status: p.status,
        order_date: p.order_date,
        expected_date: p.expected_date,
        total_amount: Number(p.total_amount),
        itemCount: p.purchase_order_items?.length ?? 0,
      }));
      setRows(mapped);
      setTotalCount(res.count ?? 0);
      setTabCounts(Object.fromEntries(counts) as Record<PoStatus, number>);
      if (mapped.length === 0 && pageIndex > 0 && (res.count ?? 0) > 0) {
        setPageIndex(pageIndex - 1);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal memuat PO");
    } finally {
      setLoading(false);
    }
  }, [tab, debouncedTableSearch, pageIndex, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <PageHeader
        title="Purchase Order"
        description="Pesanan pembelian ke supplier — buat PO, kirim ke supplier, terima barang masuk gudang."
        actions={
          <Link to="/pembelian/baru">
            <Button>
              <Plus className="mr-2 h-4 w-4" /> Buat PO
            </Button>
          </Link>
        }
      />

      <div className="mb-4 flex flex-wrap gap-1.5">
        {TABS.map((t) => (
          <Button
            key={t.id}
            variant={tab === t.id ? "default" : "outline"}
            size="sm"
            className={tab === t.id ? undefined : DARK_OUTLINE_BTN}
            onClick={() => changeTab(t.id)}
          >
            {t.label}
            {t.id !== "semua" && (
              <span className="tnum ml-1.5 rounded-full bg-[#ffffff]/20 px-1.5 text-[11px] font-bold">
                {tabCounts[t.id as PoStatus]}
              </span>
            )}
          </Button>
        ))}
      </div>

      <DataTable<PoRow>
        columns={poColumns}
        data={rows}
        loading={loading}
        searchPlaceholder="Cari No. PO / supplier…"
        searchValue={tableSearch}
        onSearchChange={setTableSearch}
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
        emptyTitle="Belum ada Purchase Order"
        emptyDescription="Klik “Buat PO” untuk memesan barang ke supplier."
      />
    </div>
  );
}
