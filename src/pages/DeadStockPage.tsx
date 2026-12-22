import { useEffect, useMemo, useState } from "react";
import type { HTMLAttributes } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { Clock, PackageX } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { badgeDarkClass } from "../lib/statusColors";
import { cn } from "../lib/utils";
import { PageHeader } from "../components/PageHeader";
import { CardContent } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { DataTable } from "../components/DataTable";
import { exportToCsv } from "../lib/csv";
import { todayLocalDate } from "../lib/format";

const fmt = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 3 });
const fmtRp = (n: number) => `Rp ${n.toLocaleString("id-ID")}`;

/** Permukaan kaca gelap — sama seperti dashboard. */
function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-colors duration-300 hover:border-white/25 hover:bg-white/[0.09]",
        className
      )}
      {...props}
    />
  );
}

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/60 hover:bg-white/10 hover:text-white";


interface DeadRow {
  id: string;
  sku: string;
  name: string;
  brand: string | null;
  totalStock: number;
  purchasePrice: number;
  value: number;
  lastOut: string | null;
  daysIdle: number | null;
}

const deadColumns: ColumnDef<DeadRow, unknown>[] = [
  { header: "SKU", accessorKey: "sku" },
  {
    header: "Barang",
    accessorKey: "name",
    cell: ({ row }) => (
      <div>
        <div className="font-bold">{row.original.name}</div>
        {row.original.brand && <div className="text-xs text-ink-300">{row.original.brand}</div>}
      </div>
    ),
  },
  {
    header: "Stok",
    accessorKey: "totalStock",
    cell: ({ row }) => <span className="tnum font-semibold">{fmt(row.original.totalStock)}</span>,
  },
  {
    header: "Nilai Stok",
    accessorKey: "value",
    cell: ({ row }) => <span className="tnum">{fmtRp(row.original.value)}</span>,
  },
  {
    header: "Terakhir Keluar",
    accessorKey: "lastOut",
    cell: ({ row }) => (
      <span className="text-sm">
        {row.original.lastOut
          ? new Date(row.original.lastOut).toLocaleDateString("id-ID", {
              day: "numeric",
              month: "short",
              year: "numeric",
            })
          : "Belum pernah keluar"}
      </span>
    ),
  },
  {
    header: "Tidak Bergerak",
    accessorKey: "daysIdle",
    cell: ({ row }) => (
      <Badge
        variant={row.original.daysIdle !== null && row.original.daysIdle >= 180 ? "destructive" : "secondary"}
        className={badgeDarkClass[row.original.daysIdle !== null && row.original.daysIdle >= 180 ? "destructive" : "secondary"]}
      >
        {row.original.daysIdle !== null ? `${row.original.daysIdle} hari` : "—"}
      </Badge>
    ),
  },
];

const IDLE_DAYS = 90;

export function DeadStockPage() {
  const [rows, setRows] = useState<DeadRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [threshold, setThreshold] = useState(IDLE_DAYS);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        // Prioritaskan RPC server-side get_dead_stock (bebas batas 1000 baris PostgREST,
        // memakai transaction_date & khusus transaksi keluar `out`).
        const { data: rpcData, error: rpcErr } = await supabase.rpc("get_dead_stock", {
          p_days: threshold,
        });
        if (cancelled) return;
        // K-4: RPC get_dead_stock terverifikasi ada di DB live — fallback
        // full-table (items + balances + ledger) DIHAPUS. Gagal RPC = error
        // tampil (bukan diam-diam memuat seluruh tabel).
        if (rpcErr || !Array.isArray(rpcData)) {
          throw new Error(rpcErr?.message ?? "Gagal memuat dead stock");
        }
        {
          const mapped: DeadRow[] = (
            rpcData as {
              item_id: string;
              sku: string;
              name: string;
              brand: string | null;
              total_stock: number | string;
              purchase_price: number | string;
              stock_value: number | string;
              last_out_date: string | null;
              days_idle: number | null;
            }[]
          ).map((r) => ({
            id: r.item_id,
            sku: r.sku,
            name: r.name,
            brand: r.brand,
            totalStock: Number(r.total_stock ?? 0),
            purchasePrice: Number(r.purchase_price ?? 0),
            value: Number(r.stock_value ?? 0),
            lastOut: r.last_out_date,
            daysIdle: r.days_idle !== null && r.days_idle !== undefined ? Number(r.days_idle) : null,
          }));
          setRows(mapped);
          return;
        }
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Gagal memuat data");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [threshold]);

  const totalValue = useMemo(() => rows.reduce((s, r) => s + r.value, 0), [rows]);
  const totalUnits = useMemo(() => rows.reduce((s, r) => s + r.totalStock, 0), [rows]);

  const exportCsv = () => {
    if (rows.length === 0) {
      toast.error("Tidak ada data dead stock untuk diekspor.");
      return;
    }
    exportToCsv(
      `dead-stock-${todayLocalDate()}.csv`,
      rows.map((r) => ({
        SKU: r.sku,
        "NAMA BARANG": r.name,
        MEREK: r.brand ?? "",
        STOK: r.totalStock,
        "HARGA BELI": r.purchasePrice,
        "NILAI STOK": r.value,
        "TERAKHIR KELUAR": r.lastOut ?? "Belum pernah keluar",
        "TIDAK BERGERAK (HARI)": r.daysIdle !== null ? r.daysIdle : "",
      }))
    );
  };

  return (
    <div>
      <PageHeader
        title="Barang Slow-Moving / Dead Stock"
        description={`Barang berstok yang tidak keluar selama ${threshold} hari atau lebih — modal gudang yang mengendap.`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="h-9 rounded-lg border border-white/15 bg-white/10 px-2 text-sm font-bold text-white"
            >
              <option value={30}>Tidak bergerak ≥ 30 hari</option>
              <option value={60}>Tidak bergerak ≥ 60 hari</option>
              <option value={90}>Tidak bergerak ≥ 90 hari</option>
              <option value={180}>Tidak bergerak ≥ 180 hari</option>
            </select>
            <Button variant="outline" size="sm" className={DARK_OUTLINE_BTN} onClick={exportCsv}>
              Export CSV
            </Button>
          </div>
        }
      />

      <div className="mb-4 grid gap-4 sm:grid-cols-3">
        <GlassCard>
          <CardContent className="p-5">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">Item Dead Stock</p>
            <p className="tnum mt-2 font-display text-3xl font-extrabold text-white">{rows.length.toLocaleString("id-ID")}</p>
          </CardContent>
        </GlassCard>
        <GlassCard>
          <CardContent className="p-5">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">Total Unit Mengendap</p>
            <p className="tnum mt-2 font-display text-3xl font-extrabold text-white">{fmt(totalUnits)}</p>
          </CardContent>
        </GlassCard>
        <GlassCard>
          <CardContent className="p-5">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">Nilai Modal Mengendap</p>
            <p className="tnum mt-2 font-display text-3xl font-extrabold text-white">{fmtRp(totalValue)}</p>
          </CardContent>
        </GlassCard>
      </div>

      <DataTable<DeadRow>
        columns={deadColumns}
        data={rows}
        loading={loading}
        searchPlaceholder="Cari nama barang / SKU…"
        pageSize={15}
        emptyTitle="Tidak ada dead stock"
        emptyDescription={`Tidak ada barang berstok yang tidak bergerak selama ${threshold} hari.`}
      />

      {rows.length > 0 && (
        <p className="mt-3 flex items-center gap-1.5 text-xs text-ink-300">
          <Clock className="h-3.5 w-3.5" />
          Pertimbangkan: obral / pindahkan ke cabang lain / jangan restock dulu.
          <PackageX className="ml-2 h-3.5 w-3.5" />
        </p>
      )}
    </div>
  );
}
