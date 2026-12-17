import { useEffect, useMemo, useState } from "react";
import type { HTMLAttributes } from "react";
import { Link } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import {
  Download,
  FileSpreadsheet,
  Flame,
  PackageX,
  Search,
  ShoppingCart,
  Turtle,
  AlertOctagon,
} from "lucide-react";
import { toast } from "sonner";
import { loadXlsx } from "../lib/xlsxLazy";
import { supabase } from "../lib/supabase";
import { exportToCsv } from "../lib/csv";
import { formatDate, todayLocalDate } from "../lib/format";
import {
  buildEmptyStockExportRows,
  getRestockAdvice,
  matchesEmptyScope,
  MOVEMENT_LABELS,
  MOVEMENT_SHORT_LABELS,
  SCOPE_LABELS,
  type EmptyScope,
  type EmptyStockRow,
  type MovementClass,
} from "../lib/emptyStock";
import { cn } from "../lib/utils";
import { useAuth } from "../context/AuthContext";
import { PageHeader } from "../components/PageHeader";
import { CardContent } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { DataTable } from "../components/DataTable";

const fmt = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 3 });

function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-all duration-300 hover:border-white/25 hover:bg-white/[0.09]",
        className
      )}
      {...props}
    />
  );
}

const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-400/60 hover:bg-white/10 hover:text-white";

const MOVEMENT_BADGE_CLASS: Record<MovementClass, string> = {
  fast: "border-brand-500/60 bg-brand-500/25 font-extrabold text-brand-100",
  medium: "border-warn-500/40 bg-warn-500/20 text-warn-100",
  slow: "border-white/25 bg-white/10 text-white",
  never: "border-white/10 bg-white/[0.05] text-ink-300",
};

interface RpcEmptyStockRow {
  item_id: string;
  sku: string;
  name: string;
  brand: string | null;
  category_name: string | null;
  unit_code: string | null;
  min_stock: number | string;
  qty_baru: number | string;
  qty_retur: number | string;
  qty_unready: number | string;
  qty_total: number | string;
  out_freq: number | string;
  out_qty: number | string;
  last_out_date: string | null;
  days_since_out: number | null;
  pending_req_qty: number | string;
  movement_class: string;
}

export function EmptyStockPage() {
  const { hasPermission } = useAuth();
  const [rows, setRows] = useState<EmptyStockRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [days, setDays] = useState<number>(90);
  const [scope, setScope] = useState<EmptyScope>("total");
  const [movement, setMovement] = useState<MovementClass | "all">("all");
  const [search, setSearch] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const { data, error } = await supabase.rpc("get_empty_stock", { p_days: days });
        if (error) throw new Error(error.message);
        if (cancelled) return;
        const mapped: EmptyStockRow[] = ((data ?? []) as RpcEmptyStockRow[]).map((r) => ({
          itemId: r.item_id,
          sku: r.sku,
          name: r.name,
          brand: r.brand,
          categoryName: r.category_name,
          unitCode: r.unit_code ?? "PCS",
          minStock: Number(r.min_stock ?? 0),
          qtyBaru: Number(r.qty_baru ?? 0),
          qtyRetur: Number(r.qty_retur ?? 0),
          qtyUnready: Number(r.qty_unready ?? 0),
          qtyTotal: Number(r.qty_total ?? 0),
          outFreq: Number(r.out_freq ?? 0),
          outQty: Number(r.out_qty ?? 0),
          lastOutDate: r.last_out_date,
          daysSinceOut: r.days_since_out === null ? null : Number(r.days_since_out),
          pendingReqQty: Number(r.pending_req_qty ?? 0),
          movementClass:
            r.movement_class === "fast" ||
            r.movement_class === "medium" ||
            r.movement_class === "slow"
              ? r.movement_class
              : "never",
        }));
        setRows(mapped);
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Gagal memuat laporan stok kosong");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [days]);

  // Statistik KPI lintas seluruh barang kosong (tidak tergantung kotak pencarian).
  const kpi = useMemo(() => {
    const emptyTotal = rows.filter((r) => matchesEmptyScope(r, "total"));
    const emptyReady = rows.filter((r) => matchesEmptyScope(r, "ready"));
    const scoped = rows.filter((r) => matchesEmptyScope(r, scope));
    const priority = scoped.filter((r) => r.movementClass === "fast" || r.pendingReqQty > 0);
    const slowOrNever = scoped.filter(
      (r) => r.movementClass === "slow" || r.movementClass === "never"
    );
    return {
      totalCount: emptyTotal.length,
      readyCount: emptyReady.length,
      baruCount: rows.length,
      priorityCount: priority.length,
      slowOrNeverCount: slowOrNever.length,
    };
  }, [rows, scope]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (!matchesEmptyScope(r, scope)) return false;
      if (movement !== "all" && r.movementClass !== movement) return false;
      if (!q) return true;
      return (
        r.sku.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        (r.brand ?? "").toLowerCase().includes(q) ||
        (r.categoryName ?? "").toLowerCase().includes(q)
      );
    });
  }, [rows, scope, movement, search]);

  const columns = useMemo<ColumnDef<EmptyStockRow, unknown>[]>(
    () => [
      {
        header: "SKU",
        accessorKey: "sku",
        cell: ({ row }) => (
          <Link
            to={`/persediaan/${row.original.itemId}`}
            className="font-mono text-xs text-brand-300 hover:underline"
          >
            {row.original.sku}
          </Link>
        ),
      },
      {
        header: "Barang",
        accessorKey: "name",
        cell: ({ row }) => (
          <div>
            <Link
              to={`/persediaan/${row.original.itemId}`}
              className="font-bold text-white hover:text-brand-200 hover:underline"
            >
              {row.original.name}
            </Link>
            <div className="text-xs text-ink-300">
              {[row.original.categoryName, row.original.brand, row.original.unitCode]
                .filter(Boolean)
                .join(" · ")}
            </div>
          </div>
        ),
      },
      {
        header: "Baru / Retur / Unready",
        accessorKey: "qtyTotal",
        cell: ({ row }) => (
          <div className="tnum text-xs">
            <span className={row.original.qtyBaru <= 0 ? "font-extrabold text-brand-200" : "font-bold text-ok-100"}>
              {fmt(row.original.qtyBaru)}
            </span>
            <span className="mx-1 text-ink-400">/</span>
            <span className={row.original.qtyRetur > 0 ? "font-bold text-warn-100" : "text-ink-300"}>
              {fmt(row.original.qtyRetur)}
            </span>
            <span className="mx-1 text-ink-400">/</span>
            <span className="text-ink-300">{fmt(row.original.qtyUnready)}</span>
          </div>
        ),
      },
      {
        header: "Antrean",
        accessorKey: "pendingReqQty",
        cell: ({ row }) =>
          row.original.pendingReqQty > 0 ? (
            <Badge className="border-brand-500/60 bg-brand-500/25 font-extrabold text-brand-100">
              Butuh {fmt(row.original.pendingReqQty)}
            </Badge>
          ) : (
            <span className="text-xs text-ink-400">—</span>
          ),
      },
      {
        header: `Keluar (${days} Hr)`,
        accessorKey: "outQty",
        cell: ({ row }) => (
          <div className="tnum text-xs">
            <div className="font-bold text-white">
              {row.original.outFreq}x ({fmt(row.original.outQty)} {row.original.unitCode})
            </div>
            <div className="text-ink-300">
              {row.original.lastOutDate
                ? `Terakhir ${formatDate(row.original.lastOutDate)}`
                : "Belum pernah keluar"}
            </div>
          </div>
        ),
      },
      {
        header: "Pergerakan",
        accessorKey: "movementClass",
        cell: ({ row }) => (
          <div className="space-y-1">
            <Badge className={MOVEMENT_BADGE_CLASS[row.original.movementClass]}>
              {MOVEMENT_SHORT_LABELS[row.original.movementClass]}
            </Badge>
            <div className="max-w-[200px] text-[11px] leading-snug text-ink-300">
              {getRestockAdvice(row.original)}
            </div>
          </div>
        ),
      },
    ],
    [days]
  );

  const exportExcel = async () => {
    if (filtered.length === 0) {
      toast.warning("Tidak ada data untuk diekspor.");
      return;
    }
    // Pustaka Excel dimuat dinamis — chunk xlsx hanya diunduh saat export.
    const XLSX = await loadXlsx().catch(() => {
      toast.error("Gagal memuat pustaka Excel. Periksa koneksi lalu coba lagi.");
      return null;
    });
    if (!XLSX) return;
    const dataRows = buildEmptyStockExportRows(filtered, days);
    const ws = XLSX.utils.json_to_sheet(dataRows);
    ws["!cols"] = [
      { wch: 5 },
      { wch: 12 },
      { wch: 36 },
      { wch: 16 },
      { wch: 18 },
      { wch: 8 },
      { wch: 10 },
      { wch: 11 },
      { wch: 13 },
      { wch: 11 },
      { wch: 10 },
      { wch: 18 },
      { wch: 18 },
      { wch: 18 },
      { wch: 16 },
      { wch: 28 },
      { wch: 38 },
    ];

    const summaryRows = [
      { Keterangan: "Tanggal Laporan", Nilai: todayLocalDate() },
      { Keterangan: "Cakupan Stok Kosong", Nilai: SCOPE_LABELS[scope] },
      {
        Keterangan: "Filter Pergerakan",
        Nilai: movement === "all" ? "Semua" : MOVEMENT_LABELS[movement],
      },
      { Keterangan: "Periode Analisis Barang Keluar", Nilai: `${days} Hari Terakhir` },
      { Keterangan: "Jumlah Barang di Laporan", Nilai: filtered.length },
      {
        Keterangan: "Sering Keluar (Fast Moving)",
        Nilai: filtered.filter((r) => r.movementClass === "fast").length,
      },
      {
        Keterangan: "Sedang (Medium Moving)",
        Nilai: filtered.filter((r) => r.movementClass === "medium").length,
      },
      {
        Keterangan: "Slow Moving",
        Nilai: filtered.filter((r) => r.movementClass === "slow").length,
      },
      {
        Keterangan: "Belum Pernah Keluar",
        Nilai: filtered.filter((r) => r.movementClass === "never").length,
      },
      {
        Keterangan: "Sedang Ada Antrean Permintaan",
        Nilai: filtered.filter((r) => r.pendingReqQty > 0).length,
      },
    ];
    const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
    wsSummary["!cols"] = [{ wch: 34 }, { wch: 42 }];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Stok Kosong");
    XLSX.utils.book_append_sheet(wb, wsSummary, "Ringkasan");
    XLSX.writeFile(wb, `laporan-stok-kosong-${todayLocalDate()}.xlsx`);
    toast.success(`Report Excel berhasil diunduh (${filtered.length} barang).`);
  };

  const exportCsv = () => {
    if (filtered.length === 0) {
      toast.warning("Tidak ada data untuk diekspor.");
      return;
    }
    const dataRows = buildEmptyStockExportRows(filtered, days);
    exportToCsv(`laporan-stok-kosong-${todayLocalDate()}.csv`, dataRows);
    toast.success(`Report CSV berhasil diunduh (${filtered.length} barang).`);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Stok Kosong"
        description="Daftar barang yang stoknya kosong lengkap dengan analisis pergerakan (Sering Keluar vs Slow Moving) dan ekspor laporan."
        actions={
          <div className="flex flex-wrap gap-2">
            {hasPermission("inventory.receive") && (
              <Link to="/pembelian/baru">
                <Button size="sm" variant="outline" className={DARK_OUTLINE_BTN}>
                  <ShoppingCart className="mr-1.5 h-4 w-4" /> Buat PO Restock
                </Button>
              </Link>
            )}
            <Button
              size="sm"
              variant="outline"
              className={DARK_OUTLINE_BTN}
              onClick={exportCsv}
              disabled={filtered.length === 0}
            >
              <Download className="mr-1.5 h-4 w-4" /> Export CSV
            </Button>
            <Button size="sm" onClick={exportExcel} disabled={filtered.length === 0}>
              <FileSpreadsheet className="mr-1.5 h-4 w-4" /> Export Excel (.xlsx)
            </Button>
          </div>
        }
      />

      {/* 4 Kartu KPI */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <button type="button" className="text-left" onClick={() => { setScope("total"); setMovement("all"); }}>
          <GlassCard className={cn(scope === "total" && movement === "all" && "border-brand-400/50 bg-white/[0.11]")}>
            <CardContent className="flex items-center justify-between pt-6">
              <div>
                <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
                  Kosong Total (= 0)
                </p>
                <p className="tnum mt-1 font-display text-3xl font-extrabold text-white">{kpi.totalCount}</p>
                <p className="mt-0.5 text-xs text-ink-300">Semua kondisi kosong</p>
              </div>
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-500/20 text-brand-200">
                <PackageX className="h-5 w-5" />
              </div>
            </CardContent>
          </GlassCard>
        </button>

        <button type="button" className="text-left" onClick={() => { setScope("ready"); setMovement("all"); }}>
          <GlassCard className={cn(scope === "ready" && movement === "all" && "border-brand-400/50 bg-white/[0.11]")}>
            <CardContent className="flex items-center justify-between pt-6">
              <div>
                <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
                  Kosong Siap Kirim
                </p>
                <p className="tnum mt-1 font-display text-3xl font-extrabold text-warn-100">{kpi.readyCount}</p>
                <p className="mt-0.5 text-xs text-ink-300">Baru + Retur = 0</p>
              </div>
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-warn-500/20 text-warn-100">
                <AlertOctagon className="h-5 w-5" />
              </div>
            </CardContent>
          </GlassCard>
        </button>

        <button type="button" className="text-left" onClick={() => setMovement("fast")}>
          <GlassCard className={cn(movement === "fast" && "border-brand-400/50 bg-white/[0.11]")}>
            <CardContent className="flex items-center justify-between pt-6">
              <div>
                <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
                  Prioritas Restock
                </p>
                <p className="tnum mt-1 font-display text-3xl font-extrabold text-brand-200">{kpi.priorityCount}</p>
                <p className="mt-0.5 text-xs text-ink-300">Sering keluar / ada antrean</p>
              </div>
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-500/20 text-brand-200">
                <Flame className="h-5 w-5" />
              </div>
            </CardContent>
          </GlassCard>
        </button>

        <button type="button" className="text-left" onClick={() => setMovement("slow")}>
          <GlassCard className={cn(movement === "slow" && "border-brand-400/50 bg-white/[0.11]")}>
            <CardContent className="flex items-center justify-between pt-6">
              <div>
                <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
                  Slow / Jarang Keluar
                </p>
                <p className="tnum mt-1 font-display text-3xl font-extrabold text-white">{kpi.slowOrNeverCount}</p>
                <p className="mt-0.5 text-xs text-ink-300">Tidak keluar {days} hr terakhir</p>
              </div>
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/10 text-ink-300">
                <Turtle className="h-5 w-5" />
              </div>
            </CardContent>
          </GlassCard>
        </button>
      </div>

      {/* Filter Bar */}
      <GlassCard>
        <CardContent className="space-y-4 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Cakupan Kosong */}
            <div className="flex flex-wrap gap-1.5">
              {(["total", "ready", "baru"] as EmptyScope[]).map((sc) => (
                <button
                  key={sc}
                  type="button"
                  onClick={() => setScope(sc)}
                  className={cn(
                    "rounded-lg px-3 py-1.5 text-xs font-bold transition-colors",
                    scope === sc
                      ? "bg-gradient-to-b from-brand-500 to-brand-700 text-[#ffffff] shadow-glow"
                      : "border border-white/10 bg-white/[0.05] text-ink-300 hover:border-brand-400/60 hover:bg-white/10 hover:text-white"
                  )}
                >
                  {sc === "total"
                    ? `Kosong Total (${kpi.totalCount})`
                    : sc === "ready"
                      ? `Kosong Siap Kirim (${kpi.readyCount})`
                      : `Kosong Asset Baru (${kpi.baruCount})`}
                </button>
              ))}
            </div>

            {/* Periode Analisis */}
            <div className="flex items-center gap-1.5 text-xs text-ink-300">
              <span>Analisis keluar:</span>
              {[30, 60, 90, 180].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setDays(d)}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-bold transition-colors",
                    days === d
                      ? "bg-gradient-to-b from-brand-500 to-brand-700 text-[#ffffff] shadow-glow"
                      : "bg-white/[0.05] text-ink-300 hover:bg-white/10 hover:text-white"
                  )}
                >
                  {d} hr
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Filter Pergerakan */}
            <div className="flex flex-wrap gap-1.5">
              {(["all", "fast", "medium", "slow", "never"] as const).map((mv) => (
                <button
                  key={mv}
                  type="button"
                  onClick={() => setMovement(mv)}
                  className={cn(
                    "rounded-full px-3 py-1 text-xs font-bold transition-colors",
                    movement === mv
                      ? "bg-gradient-to-b from-brand-500 to-brand-700 text-[#ffffff] shadow-glow"
                      : "border border-white/10 bg-white/[0.05] text-ink-300 hover:border-brand-400/60 hover:bg-white/10 hover:text-white"
                  )}
                >
                  {mv === "all" ? "Semua Pergerakan" : MOVEMENT_SHORT_LABELS[mv]}
                </button>
              ))}
            </div>

            {/* Pencarian */}
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-300" />
              <Input
                className="border-white/15 bg-white/10 pl-9 text-white placeholder:text-ink-300"
                placeholder="Cari SKU, nama, merek, kategori…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          <p className="text-xs text-ink-300">
            Aturan klasifikasi ({days} hari terakhir):{" "}
            <span className="font-bold text-brand-200">Sering Keluar (Fast)</span> = keluar ≥ 3x
            atau ≥ 10 unit · <span className="font-bold text-warn-100">Sedang</span> = keluar 1–2x
            · <span className="font-bold text-white">Slow Moving</span> = tidak keluar dalam{" "}
            {days} hari (pernah keluar sebelumnya) ·{" "}
            <span className="font-bold text-ink-300">Belum Pernah</span> = belum pernah tercatat
            keluar.
          </p>
        </CardContent>
      </GlassCard>

      {/* Tabel Barang Kosong */}
      <GlassCard>
        <CardContent className="pt-6">
          <DataTable<EmptyStockRow>
            data={filtered}
            columns={columns}
            loading={loading}
            pageSize={20}
            emptyTitle="Tidak ada barang stok kosong"
            emptyDescription="Semua barang pada filter yang dipilih masih memiliki stok tersedia."
            renderCard={(r) => (
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <Link
                      to={`/persediaan/${r.itemId}`}
                      className="font-bold text-white hover:underline"
                    >
                      {r.name}
                    </Link>
                    <div className="font-mono text-xs text-ink-300">
                      {r.sku}
                      {r.categoryName ? ` · ${r.categoryName}` : ""}
                    </div>
                  </div>
                  <Badge className={MOVEMENT_BADGE_CLASS[r.movementClass]}>
                    {MOVEMENT_SHORT_LABELS[r.movementClass]}
                  </Badge>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-300">
                  <span>
                    Baru: <b className="tnum text-brand-200">{fmt(r.qtyBaru)}</b>
                  </span>
                  <span>
                    Retur: <b className="tnum">{fmt(r.qtyRetur)}</b>
                  </span>
                  <span>
                    Keluar ({days}hr):{" "}
                    <b className="tnum">
                      {r.outFreq}x ({fmt(r.outQty)})
                    </b>
                  </span>
                  {r.pendingReqQty > 0 && (
                    <span className="font-extrabold text-brand-200">
                      Antrean: {fmt(r.pendingReqQty)}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-ink-300">{getRestockAdvice(r)}</div>
              </div>
            )}
          />
        </CardContent>
      </GlassCard>
    </div>
  );
}
