import { useEffect, useMemo, useState } from "react";
import type { HTMLAttributes } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { AlertTriangle, Siren } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { fetchAllPages } from "../lib/supabasePagination";
import { fetchStockAlerts, type StockAlertRow } from "../lib/paginationRpc";
import { isReadyConditionLocation } from "../lib/stockLocations";
import { alertLevelVariant, badgeDarkClass } from "../lib/statusColors";
import { cn } from "../lib/utils";
import { stockCellAccent, stockHeadAccent } from "../lib/stockColumnAccent";
import { PageHeader } from "../components/PageHeader";
import { CardContent } from "../components/ui/card";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { DataTable } from "../components/DataTable";
import { exportToCsv } from "../lib/csv";

type AlertLevel = "kritis" | "waspada";

interface AlertRow {
  id: string;
  sku: string;
  name: string;
  brand: string | null;
  /** Stok siap pakai (lokasi *-BARU) — dasar peringatan, karena hanya ini
   *  yang bisa dikirim untuk permintaan ASSET BARU. */
  readyStock: number;
  /** Seluruh kondisi (Baru + Retur + Unready) untuk konteks. */
  totalStock: number;
  safetyStock: number;
  reorderPoint: number;
  level: AlertLevel;
  locations: string;
}

const fmt = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 3 });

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


const alertColumns: ColumnDef<AlertRow, unknown>[] = [
  { header: "SKU", accessorKey: "sku" },
  {
    header: "Barang",
    accessorKey: "name",
    cell: ({ row }) => (
      <div>
        <div className="font-bold">{row.original.name}</div>
        {row.original.brand && (
          <div className="text-xs font-semibold text-ink-300">{row.original.brand}</div>
        )}
      </div>
    ),
  },
  { header: "Lokasi", accessorKey: "locations" },
  {
    header: "Stok Siap (Baru)",
    accessorKey: "readyStock",
    cell: ({ row }) => (
      <span className="tnum text-right font-extrabold">{fmt(row.original.readyStock)}</span>
    ),
  },
  {
    header: "Total Semua",
    accessorKey: "totalStock",
    meta: { headClassName: stockHeadAccent.akhir, cellClassName: stockCellAccent.akhir },
    cell: ({ row }) => (
      <span className="tnum text-right text-[15px] font-black">{fmt(row.original.totalStock)}</span>
    ),
  },
  {
    header: "Stok Aman Urgent",
    accessorKey: "safetyStock",
    meta: { headClassName: stockHeadAccent.urgent },
    cell: ({ row }) => (
      <span className={cn("tnum text-right font-bold", stockCellAccent.urgent)}>{fmt(row.original.safetyStock)}</span>
    ),
  },
  {
    header: "Batas PO",
    accessorKey: "reorderPoint",
    cell: ({ row }) => <span className="tnum text-right font-bold">{fmt(row.original.reorderPoint)}</span>,
  },
  {
    header: "Status",
    accessorKey: "level",
    cell: ({ row }) => (
      <Badge
        variant={alertLevelVariant[row.original.level]}
        className={badgeDarkClass[alertLevelVariant[row.original.level]]}
      >
        {row.original.level === "kritis" ? "Kritis" : "Waspada"}
      </Badge>
    ),
  },
];

export function StockAlertsPage() {
  const [rows, setRows] = useState<AlertRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    // Jalur fallback legacy (K-4): kode load lama dipertahankan apa adanya.
    const loadLegacy = async () => {
      const [items, balances, locRes] = await Promise.all([
        fetchAllPages<{
          id: string;
          sku: string;
          name: string;
          brand: string | null;
          min_stock: number;
          safety_stock: number;
        }>((from, to) =>
          supabase
            .from("inventory_items")
            .select("id, sku, name, brand, min_stock, safety_stock")
            .eq("is_active", true)
            .gt("min_stock", 0)
            .order("name")
            .range(from, to)
        ),
        fetchAllPages<{ item_id: string; location_id: string; qty: number | string }>((from, to) =>
          supabase.from("inventory_balances").select("item_id, location_id, qty").range(from, to)
        ),
        supabase.from("locations").select("id, code, name, warehouses(name)"),
      ]);
      if (locRes.error) throw new Error(locRes.error.message);
      const locName = new Map<string, string>();
      const locCode = new Map<string, string>();
      for (const l of (locRes.data ?? []) as {
        id: string;
        code: string;
        name: string;
        warehouses: { name: string }[] | null;
      }[]) {
        locName.set(l.id, l.warehouses?.[0] ? `${l.warehouses[0].name} — ${l.name}` : l.name);
        locCode.set(l.id, (l.code ?? "").toUpperCase());
      }
      // Peringatan dihitung dari stok SIAP PAKAI (lokasi berakhiran -BARU),
      // bukan total semua kondisi: stok Retur/Unready ada di gudang tetapi
      // tidak bisa dipakai untuk permintaan ASSET BARU sehingga pengiriman
      // tetap gagal walau total terlihat aman.
      const hasBaruLocation = [...locCode.values()].some((c) => isReadyConditionLocation(c));
      const isReadyLoc = (id: string) =>
        hasBaruLocation ? isReadyConditionLocation(locCode.get(id)) : true;

      const byItem = new Map<string, { qty: number; ready: number; locs: Set<string> }>();
      for (const b of balances) {
        let e = byItem.get(b.item_id);
        if (!e) {
          e = { qty: 0, ready: 0, locs: new Set() };
          byItem.set(b.item_id, e);
        }
        const q = Number(b.qty);
        if (q > 0) {
          e.qty += q;
          if (isReadyLoc(b.location_id)) e.ready += q;
          const ln = locName.get(b.location_id);
          if (ln) e.locs.add(ln);
        }
      }

      const alerts: AlertRow[] = [];
      for (const it of items) {
        const e = byItem.get(it.id);
        const total = e?.qty ?? 0;
        const ready = e?.ready ?? 0;
        const safety = Number(it.safety_stock ?? 0);
        const reorder = Number(it.min_stock ?? 0);
        let level: AlertLevel | null = null;
        if (safety > 0 && ready <= safety) level = "kritis";
        else if (reorder > 0 && ready <= reorder) level = "waspada";
        if (!level) continue;
        alerts.push({
          id: it.id,
          sku: it.sku,
          name: it.name,
          brand: it.brand,
          readyStock: ready,
          totalStock: total,
          safetyStock: safety,
          reorderPoint: reorder,
          level,
          locations: e && e.locs.size > 0 ? [...e.locs].join(", ") : "—",
        });
      }
      // Kritis dulu, lalu waspada; dalam grup urut stok terkecil.
      alerts.sort((a, b) =>
        a.level === b.level
          ? a.readyStock - b.readyStock
          : a.level === "kritis"
            ? -1
            : 1
      );
      return alerts;
    };
    (async () => {
      try {
        // Jalur utama (K-4): SATU RPC get_stock_alerts ganti 2 full-table
        // load (items + balances). Daftar peringatan memang kecil (40 live)
        // sehingga tanpa paginasi halaman; yang dihapus adalah full-table load.
        // Bila RPC gagal (migrasi belum diterapkan) → loadLegacy.
        let alerts: AlertRow[];
        try {
          const rpcRows: StockAlertRow[] = await fetchStockAlerts(supabase);
          alerts = rpcRows.map((r) => ({
            id: r.id,
            sku: r.sku,
            name: r.name,
            brand: r.brand,
            readyStock: r.readyStock,
            totalStock: r.totalStock,
            safetyStock: r.safetyStock,
            reorderPoint: r.reorderPoint,
            level: r.level as AlertLevel,
            locations: r.locations,
          }));
        } catch {
          alerts = await loadLegacy();
        }
        if (cancelled) return;
        setRows(alerts);
      } catch (err) {
        if (!cancelled)
          toast.error(err instanceof Error ? err.message : "Gagal memuat peringatan stok.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const counts = useMemo(() => {
    let kritis = 0;
    let waspada = 0;
    for (const r of rows) {
      if (r.level === "kritis") kritis++;
      else waspada++;
    }
    return { kritis, waspada };
  }, [rows]);

  const handleExport = () => {
    if (rows.length === 0) {
      toast.error("Tidak ada data untuk diekspor.");
      return;
    }
    exportToCsv(
      "peringatan-stok",
      rows.map((r) => ({
        SKU: r.sku,
        Barang: r.name,
        Merek: r.brand ?? "",
        Lokasi: r.locations,
        "Stok Siap (Baru)": r.readyStock,
        "Total Semua": r.totalStock,
        "Stok Aman Urgent": r.safetyStock,
        "Batas PO": r.reorderPoint,
        Status: r.level === "kritis" ? "Kritis (urgent)" : "Waspada (siapkan PO)",
      }))
    );
  };

  return (
    <div>
      <PageHeader
        title="Peringatan Stok"
        description="Berbasis stok SIAP PAKAI (lokasi Baru): Kritis saat menyentuh stok aman untuk kebutuhan urgent; Waspada saat mencapai batas reorder point untuk mulai menyiapkan PO. Stok Retur/Unready tidak dihitung sebagai siap pakai."
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <GlassCard>
          <CardContent className="flex items-center gap-4 p-5">
            <div className="rounded-xl bg-brand-500/15 p-2.5 text-brand-200 ring-1 ring-brand-500/25">
              <Siren className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
                Kritis
              </p>
              <p className="tnum font-display text-[27px] font-extrabold text-white">
                {counts.kritis.toLocaleString("id-ID")}
              </p>
            </div>
          </CardContent>
        </GlassCard>
        <GlassCard>
          <CardContent className="flex items-center gap-4 p-5">
            <div className="rounded-xl bg-warn-500/15 p-2.5 text-warn-100 ring-1 ring-warn-500/25">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">
                Waspada
              </p>
              <p className="tnum font-display text-[27px] font-extrabold text-white">
                {counts.waspada.toLocaleString("id-ID")}
              </p>
            </div>
          </CardContent>
        </GlassCard>
      </div>

      <div className="mt-6 flex justify-end">
        <Button variant="outline" className={DARK_OUTLINE_BTN} onClick={handleExport} disabled={rows.length === 0}>
          Export CSV
        </Button>
      </div>

      <div className="mt-4">
        <DataTable<AlertRow>
          columns={alertColumns}
          data={rows}
          loading={loading}
          searchPlaceholder="Cari barang…"
          pageSize={15}
          emptyTitle="Tidak ada peringatan"
          emptyDescription="Semua barang berada di atas ambang waspada."
          renderCard={(row) => (
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-bold">{row.name}</div>
                  <div className="font-mono text-xs text-ink-300">{row.sku}</div>
                  {row.brand && (
                    <div className="text-xs text-ink-300">{row.brand}</div>
                  )}
                </div>
                <Badge
                  variant={alertLevelVariant[row.level]}
                  className={badgeDarkClass[alertLevelVariant[row.level]]}
                >
                  {row.level === "kritis" ? "Kritis" : "Waspada"}
                </Badge>
              </div>
              <div className="text-xs text-ink-300">{row.locations}</div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <span>
                  Siap:{" "}
                  <span className="tnum font-extrabold">{fmt(row.readyStock)}</span>
                </span>
                <span>
                  Total: <span className="tnum">{fmt(row.totalStock)}</span>
                </span>
                <span>
                  Aman urgent: <span className="tnum">{fmt(row.safetyStock)}</span>
                </span>
                <span>
                  Batas PO: <span className="tnum">{fmt(row.reorderPoint)}</span>
                </span>
              </div>
            </div>
          )}
        />
      </div>
    </div>
  );
}
