import { useEffect, useMemo, useState } from "react";
import type { HTMLAttributes } from "react";
import { Link } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import {
  CheckCircle2,
  FileSpreadsheet,
  RefreshCw,
  Search,
  TrendingDown,
} from "lucide-react";
import { toast } from "sonner";
import { loadXlsx } from "../lib/xlsxLazy";
import { supabase } from "../lib/supabase";
import { fetchAllPages } from "../lib/supabasePagination";
import { todayLocalDate } from "../lib/format";
import {
  buildNegativeStockExportRows,
  filterNegativeRows,
  mapNegativeBalances,
  summarizeNegativeRows,
  type NegativeStockKind,
  type NegativeStockRow,
  type RawNegativeBalance,
} from "../lib/negativeStock";
import { cn } from "../lib/utils";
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
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-colors duration-300 hover:border-white/25 hover:bg-white/[0.09]",
        className
      )}
      {...props}
    />
  );
}

const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/60 hover:bg-white/10 hover:text-white";

/* Badge jenis stok: token teks ikut tema (terang di mode gelap, tua di mode
 * terang) supaya tulisan tetap tebal jelas kontras di kedua mode. */
const KIND_BADGE_CLASS: Record<NegativeStockKind, string> = {
  baru: "border-ok-500/50 bg-ok-500/15 font-extrabold text-ok-100",
  retur: "border-warn-500/50 bg-warn-500/15 font-extrabold text-warn-100",
  unready: "border-brand-500/50 bg-brand-500/15 font-extrabold text-brand-100",
};

export function NegativeStockPage() {
  const [rows, setRows] = useState<NegativeStockRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    (async () => {
      try {
        // Paginasi sampai habis — stok minus tidak boleh terpotong diam-diam
        // oleh batas 1.000 baris PostgREST.
        const raw = await fetchAllPages<RawNegativeBalance>((from, to) =>
          supabase
            .from("inventory_balances")
            .select(
              "item_id, location_id, qty, inventory_items(sku, name, min_stock, units(code)), locations(code, name, warehouses(name))"
            )
            .lt("qty", 0)
            .order("qty", { ascending: true })
            .range(from, to)
        );
        if (cancelled) return;
        setRows(mapNegativeBalances(raw));
      } catch (e) {
        if (cancelled) return;
        // Kegagalan query = error jelas, bukan daftar kosong yang menipu.
        const msg =
          e instanceof Error ? e.message : "Gagal memuat daftar stok minus";
        setError(msg);
        toast.error(msg);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const summary = useMemo(() => summarizeNegativeRows(rows), [rows]);
  const filtered = useMemo(
    () => filterNegativeRows(rows, search),
    [rows, search]
  );

  const columns = useMemo<ColumnDef<NegativeStockRow, unknown>[]>(
    () => [
      {
        header: "NO",
        id: "no",
        cell: ({ row }) => (
          <span className="tnum font-bold text-ink-300">{row.index + 1}</span>
        ),
      },
      {
        header: "SKU",
        accessorKey: "sku",
        cell: ({ row }) => (
          <Link
            to={`/persediaan/${row.original.itemId}`}
            className="font-mono text-xs font-extrabold text-brand-200 hover:underline"
          >
            {row.original.sku || "—"}
          </Link>
        ),
      },
      {
        header: "Nama Barang",
        accessorKey: "name",
        cell: ({ row }) => (
          <div>
            <Link
              to={`/persediaan/${row.original.itemId}`}
              className="font-extrabold text-white hover:text-brand-200 hover:underline"
            >
              {row.original.name}
            </Link>
            <div className="text-xs font-semibold text-ink-300">
              Satuan {row.original.unitCode}
              {row.original.minStock > 0
                ? ` · Stok minimum ${fmt(row.original.minStock)}`
                : ""}
            </div>
          </div>
        ),
      },
      {
        header: "Jenis Stok",
        accessorKey: "kindLabel",
        cell: ({ row }) => (
          <Badge className={KIND_BADGE_CLASS[row.original.kind]}>
            {row.original.kindLabel}
          </Badge>
        ),
      },
      {
        header: "Lokasi",
        accessorKey: "locationName",
        cell: ({ row }) => (
          <div>
            <div className="font-bold text-white">{row.original.locationName}</div>
            <div className="font-mono text-xs font-semibold text-ink-300">
              {row.original.locationCode}
            </div>
          </div>
        ),
      },
      {
        header: "Stok Akhir",
        accessorKey: "qty",
        cell: ({ row }) => (
          <span className="tnum text-base font-extrabold text-brand-200">
            {fmt(row.original.qty)}
          </span>
        ),
      },
      {
        header: "Kurang",
        accessorKey: "shortage",
        cell: ({ row }) => (
          <span className="tnum font-extrabold text-white">
            {fmt(row.original.shortage)} {row.original.unitCode}
          </span>
        ),
      },
    ],
    []
  );

  const exportExcel = async () => {
    if (filtered.length === 0) {
      toast.warning("Tidak ada data stok minus untuk diekspor.");
      return;
    }
    const XLSX = await loadXlsx().catch(() => {
      toast.error("Gagal memuat pustaka Excel. Periksa koneksi lalu coba lagi.");
      return null;
    });
    if (!XLSX) return;
    const ws = XLSX.utils.json_to_sheet(buildNegativeStockExportRows(filtered));
    ws["!cols"] = [
      { wch: 5 },
      { wch: 14 },
      { wch: 38 },
      { wch: 10 },
      { wch: 14 },
      { wch: 14 },
      { wch: 28 },
      { wch: 16 },
      { wch: 12 },
      { wch: 10 },
    ];
    const wsSummary = XLSX.utils.json_to_sheet([
      { Keterangan: "Tanggal Laporan", Nilai: todayLocalDate() },
      { Keterangan: "Jumlah Baris Stok Minus", Nilai: summary.rowCount },
      { Keterangan: "Total Unit Kurang", Nilai: summary.totalShortage },
      { Keterangan: "ASSET BARU", Nilai: summary.baruCount },
      { Keterangan: "ASSET RETUR", Nilai: summary.returCount },
      { Keterangan: "UNREADY", Nilai: summary.unreadyCount },
    ]);
    wsSummary["!cols"] = [{ wch: 30 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Stok Minus");
    XLSX.utils.book_append_sheet(wb, wsSummary, "Ringkasan");
    XLSX.writeFile(wb, `laporan-stok-minus-${todayLocalDate()}.xlsx`);
    toast.success(`Report Excel berhasil diunduh (${filtered.length} baris).`);
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Stok Minus"
        description="Semua barang yang stok akhirnya di bawah nol, urut paling minus di atas — tanpa perlu memeriksa barang satu per satu."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              className={DARK_OUTLINE_BTN}
              onClick={() => setReloadKey((k) => k + 1)}
              disabled={loading}
            >
              <RefreshCw className="mr-1.5 h-4 w-4" /> Muat Ulang
            </Button>
            <Button size="sm" onClick={exportExcel} disabled={filtered.length === 0}>
              <FileSpreadsheet className="mr-1.5 h-4 w-4" /> Export Excel (.xlsx)
            </Button>
          </div>
        }
      />

      {/* Ringkasan */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <GlassCard>
          <CardContent className="flex items-center justify-between pt-6">
            <div>
              <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
                Baris Stok Minus
              </p>
              <p className="tnum mt-1 font-display text-3xl font-extrabold text-brand-200">
                {loading ? "…" : summary.rowCount}
              </p>
              <p className="mt-0.5 text-xs font-semibold text-ink-300">
                Barang × lokasi di bawah nol
              </p>
            </div>
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-500/20 text-brand-200">
              <TrendingDown className="h-5 w-5" />
            </div>
          </CardContent>
        </GlassCard>

        <GlassCard>
          <CardContent className="pt-6">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
              Total Unit Kurang
            </p>
            <p className="tnum mt-1 font-display text-3xl font-extrabold text-white">
              {loading ? "…" : fmt(summary.totalShortage)}
            </p>
            <p className="mt-0.5 text-xs font-semibold text-ink-300">
              Jumlah kekurangan semua baris
            </p>
          </CardContent>
        </GlassCard>

        <GlassCard>
          <CardContent className="pt-6">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
              Asset Baru / Retur
            </p>
            <p className="tnum mt-1 font-display text-3xl font-extrabold text-white">
              {loading ? "…" : `${summary.baruCount} / ${summary.returCount}`}
            </p>
            <p className="mt-0.5 text-xs font-semibold text-ink-300">
              Baris minus per jenis stok
            </p>
          </CardContent>
        </GlassCard>

        <GlassCard>
          <CardContent className="pt-6">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
              Unready
            </p>
            <p className="tnum mt-1 font-display text-3xl font-extrabold text-white">
              {loading ? "…" : summary.unreadyCount}
            </p>
            <p className="mt-0.5 text-xs font-semibold text-ink-300">
              Baris minus stok unready
            </p>
          </CardContent>
        </GlassCard>
      </div>

      {/* Pencarian + Tabel */}
      <GlassCard>
        <CardContent className="space-y-4 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm font-bold text-white">
              {loading
                ? "Memuat daftar stok minus…"
                : error
                  ? "Daftar stok minus gagal dimuat"
                  : summary.rowCount === 0
                    ? "Tidak ada stok minus"
                    : `Menampilkan ${filtered.length} dari ${summary.rowCount} baris stok minus`}
            </p>
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-300" />
              <Input aria-label="Cari SKU, nama barang, atau lokasi"
                className="border-white/15 bg-white/10 pl-9 font-semibold text-white placeholder:text-ink-300"
                placeholder="Cari SKU, nama barang, lokasi…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          </div>

          {error && !loading ? (
            <div className="rounded-xl border border-brand-500/50 bg-brand-500/15 px-4 py-3">
              <p className="font-extrabold text-brand-200">
                Gagal memuat daftar stok minus: {error}
              </p>
              <p className="mt-1 text-sm font-semibold text-white">
                Ini bukan berarti stok minus kosong. Periksa koneksi lalu tekan
                Muat Ulang.
              </p>
            </div>
          ) : !loading && summary.rowCount === 0 ? (
            <div className="flex items-center gap-3 rounded-xl border border-ok-500/50 bg-ok-500/15 px-4 py-3">
              <CheckCircle2 className="h-6 w-6 shrink-0 text-ok-100" />
              <div>
                <p className="font-extrabold text-ok-100">Tidak ada stok minus</p>
                <p className="text-sm font-semibold text-white">
                  Semua saldo barang saat ini nol atau di atas nol.
                </p>
              </div>
            </div>
          ) : (
            <DataTable<NegativeStockRow>
              data={filtered}
              columns={columns}
              loading={loading}
              pageSize={20}
              emptyTitle="Tidak ada stok minus yang cocok"
              emptyDescription="Tidak ada baris stok minus yang cocok dengan pencarian. Kosongkan kotak pencarian untuk melihat semuanya."
              renderCard={(r) => (
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link
                        to={`/persediaan/${r.itemId}`}
                        className="font-extrabold text-white hover:underline"
                      >
                        {r.name}
                      </Link>
                      <div className="font-mono text-xs font-bold text-ink-300">
                        {r.sku} · {r.locationName}
                      </div>
                    </div>
                    <Badge className={KIND_BADGE_CLASS[r.kind]}>{r.kindLabel}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm font-bold text-ink-300">
                    <span>
                      Stok akhir:{" "}
                      <b className="tnum text-brand-200">{fmt(r.qty)}</b>
                    </span>
                    <span>
                      Kurang:{" "}
                      <b className="tnum text-white">
                        {fmt(r.shortage)} {r.unitCode}
                      </b>
                    </span>
                  </div>
                </div>
              )}
            />
          )}
        </CardContent>
      </GlassCard>
    </div>
  );
}
