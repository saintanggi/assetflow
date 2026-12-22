import { useEffect, useMemo, useState } from "react";
import type { HTMLAttributes } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { loadXlsx } from "../lib/xlsxLazy";
import { toast } from "sonner";
import { AlertTriangle, ArrowRightLeft, Download, Pencil } from "lucide-react";
import { supabase } from "../lib/supabase";
import { fetchAllPages } from "../lib/supabasePagination";
import { kondisiStatusDarkClass, kondisiStatusVariant } from "../lib/statusColors";
import { formatQty, todayLocalDate } from "../lib/format";
import { exportToCsv } from "../lib/csv";
import { loadStockReport } from "../lib/stockPeriod";
import { cn } from "../lib/utils";
import { stockCellAccent, stockHeadAccent } from "../lib/stockColumnAccent";
import { useAuth } from "../context/AuthContext";
import { PageHeader } from "../components/PageHeader";
import { DataTable } from "../components/DataTable";
import { CardContent } from "../components/ui/card";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";

export type KondisiStok = "baru" | "return" | "unready";

const KONDISI_CONFIG: Record<
  KondisiStok,
  { title: string; description: string; locationCode: string; badge: string }
> = {
  baru: {
    title: "Asset Baru",
    description: "Stok barang kondisi baru per item.",
    locationCode: "STOK-BARU",
    badge: "BARU",
  },
  return: {
    title: "Asset Return",
    description: "Stok barang return per item.",
    locationCode: "STOK-RETUR",
    badge: "RETURN",
  },
  unready: {
    title: "Asset Unready",
    description: "Stok barang unready per item.",
    locationCode: "STOK-UNREADY",
    badge: "UNREADY",
  },
};

interface StokRow {
  id: string;
  no: number;
  itemName: string;
  satuan: string;
  /** Saldo awal periode (Stok Awal + IN - OUT = Stok Akhir). */
  stokAwal: number;
  totalIn: number;
  totalOut: number;
  /** Saldo akhir periode (bila tanpa filter tanggal = saldo live). */
  stokAkhir: number;
  /** Stok awal DASAR tersimpan (opening_qty) — dipakai dialog Ubah. */
  openingBaseline: number;
  /** false = riwayat tidak sinkron (saldo ≠ stok awal dasar + ledger). */
  reconciled: boolean;
  safetyStock: number;
  reorderPoint: number;
  status: "AMAN" | "KRITIS" | "HABIS";
}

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

export function StokKondisiPage({ kondisi }: { kondisi: KondisiStok }) {
  const cfg = KONDISI_CONFIG[kondisi];
  const { isSuperAdmin, hasPermission } = useAuth();
  const canTransfer = isSuperAdmin || hasPermission("inventory.transfer");
  const [rows, setRows] = useState<StokRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [itemSearch, setItemSearch] = useState("");

  // Edit inline (superadmin): nama & qty stok awal.
  const [editOpen, setEditOpen] = useState(false);
  const [editRow, setEditRow] = useState<StokRow | null>(null);
  const [editName, setEditName] = useState("");
  const [editQty, setEditQty] = useState("");
  const [editBuffer, setEditBuffer] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  // Pindah stok UNREADY -> RETURN (selesai servis).
  const [moveRow, setMoveRow] = useState<StokRow | null>(null);
  const [moveQty, setMoveQty] = useState("");
  const [moveNotes, setMoveNotes] = useState("");
  const [moving, setMoving] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      // Cari lokasi untuk kondisi ini.
      const { data: locData } = await supabase
        .from("locations")
        .select("id")
        .eq("code", cfg.locationCode)
        .maybeSingle();
      const locationId = (locData as { id: string } | null)?.id ?? null;
      setLocationId(locationId);

      // Semua item aktif + satuan (paginasi aman >1.000 SKU).
      const items = await fetchAllPages<{
        id: string;
        name: string;
        min_stock: number | null;
        safety_stock: number | null;
        units: { code: string } | { code: string }[] | null;
      }>((from, to) =>
        supabase
          .from("inventory_items")
          .select("id, name, min_stock, safety_stock, units(code)")
          .eq("is_active", true)
          .order("name")
          .order("id")
          .range(from, to)
      );

      // Stok Awal / IN / OUT / Stok Akhir dihitung dengan SATU rumus yang
      // sama seperti Live Stok: saldo live + ledger menurut TANGGAL TRANSAKSI.
      // Tanpa filter tanggal = seluruh riwayat, jadi Stok Awal = Stok Awal
      // dasar dan Stok Akhir = saldo live.
      const rangeStart = dateFrom || "2000-01-01";
      const rangeEnd = dateTo || todayLocalDate();

      const openingMap = new Map<string, number>();
      if (locationId) {
        const bals = await fetchAllPages<{
          item_id: string;
          opening_qty: number | string | null;
        }>((from, to) =>
          supabase
            .from("inventory_balances")
            .select("item_id, opening_qty")
            .eq("location_id", locationId)
            .order("item_id")
            .range(from, to)
        );
        for (const b of bals) {
          openingMap.set(b.item_id, Number(b.opening_qty ?? 0));
        }
      }

      const report = locationId
        ? await loadStockReport(supabase, [locationId], rangeStart, rangeEnd)
        : { rows: [], integrity: [] };
      const repByItem = new Map(report.rows.map((r) => [r.item_id, r]));

      const mapped: StokRow[] = items.map((it, idx) => {
        const rep = repByItem.get(it.id);
        const stokAkhir = rep?.closing ?? 0;
        const stokAwal = rep?.opening ?? 0;
        const totalIn = rep?.totalIn ?? 0;
        const totalOut = rep?.totalOut ?? 0;
        const reorderPoint = Number(it.min_stock ?? 0);
        const safetyStock = Number(it.safety_stock ?? 0);
        const units = Array.isArray(it.units) ? it.units[0] : it.units;
        let status: StokRow["status"] = "AMAN";
        if (stokAkhir <= 0) status = "HABIS";
        else if (safetyStock > 0 && stokAkhir <= safetyStock) status = "KRITIS";
        return {
          id: it.id,
          no: idx + 1,
          itemName: it.name,
          satuan: units?.code?.toUpperCase() ?? "—",
          stokAwal,
          totalIn,
          totalOut,
          stokAkhir,
          openingBaseline: openingMap.get(it.id) ?? 0,
          reconciled: rep?.reconciled ?? true,
          safetyStock,
          reorderPoint,
          status,
        };
      });
      setRows(mapped);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal memuat data stok.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kondisi, dateFrom, dateTo]);

  const filteredRows = useMemo(() => {
    const query = itemSearch.trim().toLocaleLowerCase("id-ID").replace(/[\s_]+/g, "");
    if (!query) return rows;
    return rows.filter((row) =>
      row.itemName.toLocaleLowerCase("id-ID").replace(/[\s_]+/g, "").includes(query)
    );
  }, [rows, itemSearch]);

  const totals = useMemo(() => {
    return filteredRows.reduce(
      (s, r) => ({
        awal: s.awal + r.stokAwal,
        in: s.in + r.totalIn,
        out: s.out + r.totalOut,
        akhir: s.akhir + r.stokAkhir,
      }),
      { awal: 0, in: 0, out: 0, akhir: 0 }
    );
  }, [filteredRows]);

  const statusBadge = (s: StokRow["status"]) => (
    <Badge variant={kondisiStatusVariant[s]} className={kondisiStatusDarkClass[s]}>
      {s}
    </Badge>
  );

  const openEdit = (row: StokRow) => {
    setEditRow(row);
    setEditName(row.itemName);
    // Prefill dengan Stok Awal DASAR (opening_qty), bukan saldo awal periode
    // yang tampil di tabel. Angka di dialog ini adalah Stok Awal baru; Stok
    // Akhir bergerak sebesar selisihnya (set_opening_stock) tanpa mengubah
    // riwayat IN/OUT. Simpan tanpa ubah angka = tidak ada perubahan.
    setEditQty(String(row.openingBaseline));
    setEditBuffer(String(row.reorderPoint));
    setEditOpen(true);
  };

  // Pratinjau Stok Akhir hasil hitungan untuk dialog Ubah.
  const previewEditAkhir =
    editQty.trim() !== "" && !isNaN(Number(editQty)) && editRow
      ? editRow.stokAkhir + (Number(editQty) - editRow.openingBaseline)
      : null;

  const saveEdit = async () => {
    if (!editRow || !locationId) return;
    const qty = Number(editQty);
    const buffer = Number(editBuffer);
    if (!editName.trim()) {
      toast.error("Nama barang wajib diisi.");
      return;
    }
    if (isNaN(qty) || qty < 0) {
      toast.error("Stok awal harus angka ≥ 0.");
      return;
    }
    if (isNaN(buffer) || buffer < 0) {
      toast.error("Buffer harus angka ≥ 0.");
      return;
    }
    setEditSaving(true);
    try {
      // Update nama & buffer barang.
      const { error: nameErr } = await supabase
        .from("inventory_items")
        .update({ name: editName.trim(), min_stock: buffer })
        .eq("id", editRow.id);
      if (nameErr) throw new Error(nameErr.message);

      // Update stok awal via RPC (bypass RLS).
      const { error: balErr } = await supabase.rpc("set_opening_stock", {
        p_item_id: editRow.id,
        p_location_id: locationId,
        p_qty: qty,
      });
      if (balErr) throw new Error(balErr.message);

      toast.success("Berhasil diperbarui.");
      setEditOpen(false);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal menyimpan.");
    } finally {
      setEditSaving(false);
    }
  };

  const openMoveToReturn = (row: StokRow) => {
    setMoveRow(row);
    setMoveQty(String(Math.max(1, row.stokAkhir)));
    setMoveNotes("Selesai servis / siap pakai (Unready -> Return)");
  };

  const submitMoveToReturn = async () => {
    if (!moveRow || !locationId) return;
    const qty = Number(moveQty);
    if (!(qty > 0) || qty > moveRow.stokAkhir) {
      toast.error(`Qty pindah harus 1 s/d ${formatQty(moveRow.stokAkhir)}.`);
      return;
    }
    setMoving(true);
    try {
      const { data: returLoc, error: locErr } = await supabase
        .from("locations")
        .select("id")
        .eq("code", "STOK-RETUR")
        .maybeSingle();
      if (locErr) throw new Error(locErr.message);
      const returLocId = (returLoc as { id: string } | null)?.id;
      if (!returLocId) throw new Error("Lokasi STOK-RETUR belum ada di database.");

      const { data: docNo, error: txErr } = await supabase.rpc(
        "post_inventory_transaction",
        {
          p_idempotency_key: `unready-retur-${moveRow.id}-${Date.now()}`,
          p_type: "transfer",
          p_transaction_date: todayLocalDate(),
          p_source_location_id: locationId,
          p_dest_location_id: returLocId,
          p_reference: "SERVIS-SELESAI",
          p_notes: moveNotes.trim() || "Selesai servis (Unready -> Return)",
          p_items: [
            {
              item_id: moveRow.id,
              qty,
              status_aset: "ASSET RETUR",
              notes: moveNotes.trim() || "Selesai servis",
            },
          ],
        }
      );
      if (txErr) throw new Error(txErr.message);
      toast.success(
        `${formatQty(qty)} unit "${moveRow.itemName}" dipindahkan ke Asset Return (${String(docNo)}).`
      );
      setMoveRow(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal memindahkan stok.");
    } finally {
      setMoving(false);
    }
  };

  const columns: ColumnDef<StokRow, unknown>[] = [
    { header: "NO", accessorKey: "no", cell: ({ row }) => row.original.no },
    {
      header: "ITEM",
      accessorKey: "itemName",
      cell: ({ row }) => (
        <span className="inline-flex items-center gap-1 font-bold">
          {row.original.itemName}
          {!row.original.reconciled && (
            <span title="Saldo tidak sama dengan Stok Awal dasar + seluruh mutasi. Laporan tetap seimbang; selaraskan stok awal dasar di menu Live Stok.">
              <AlertTriangle
                className="h-3.5 w-3.5 text-warn-500"
                aria-label="Riwayat stok tidak sinkron"
              />
            </span>
          )}
        </span>
      ),
    },
    { header: "SATUAN", accessorKey: "satuan" },
    {
      header: "STOK AWAL",
      accessorKey: "stokAwal",
      meta: { headClassName: stockHeadAccent.awal },
      cell: ({ row }) => <span className="tnum font-bold">{formatQty(row.original.stokAwal)}</span>,
    },
    {
      header: "TOTAL IN",
      accessorKey: "totalIn",
      meta: { headClassName: stockHeadAccent.masuk },
      cell: ({ row }) => (
        <span className={cn("tnum font-extrabold", stockCellAccent.masuk)}>+{formatQty(row.original.totalIn)}</span>
      ),
    },
    {
      header: "TOTAL OUT",
      accessorKey: "totalOut",
      meta: { headClassName: stockHeadAccent.keluar },
      cell: ({ row }) => (
        <span className={cn("tnum font-extrabold", stockCellAccent.keluar)}>-{formatQty(row.original.totalOut)}</span>
      ),
    },
    {
      header: "STOK AKHIR",
      accessorKey: "stokAkhir",
      meta: { headClassName: stockHeadAccent.akhir, cellClassName: stockCellAccent.akhir },
      cell: ({ row }) => (
        <span className="tnum text-[15px] font-black">{formatQty(row.original.stokAkhir)}</span>
      ),
    },
    {
      header: "STOK AMAN URGENT",
      accessorKey: "safetyStock",
      meta: { headClassName: stockHeadAccent.urgent },
      cell: ({ row }) => (
        <span className={cn("tnum font-bold", stockCellAccent.urgent)}>{formatQty(row.original.safetyStock)}</span>
      ),
    },
    {
      header: "BATAS PO",
      accessorKey: "reorderPoint",
      cell: ({ row }) => <span className="tnum font-bold">{formatQty(row.original.reorderPoint)}</span>,
    },
    {
      header: "STATUS",
      accessorKey: "status",
      cell: ({ row }) => statusBadge(row.original.status),
    },
    ...(isSuperAdmin || (kondisi === "unready" && canTransfer)
      ? [
          {
            header: "",
            id: "edit",
            cell: ({ row }: { row: { original: StokRow } }) => (
              <div className="flex gap-1">
                {kondisi === "unready" && canTransfer && row.original.stokAkhir > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={DARK_OUTLINE_BTN}
                    onClick={() => openMoveToReturn(row.original)}
                    title="Barang selesai servis — pindahkan ke Asset Return"
                  >
                    <ArrowRightLeft className="mr-1 h-3 w-3" /> Ke Return
                  </Button>
                )}
                {isSuperAdmin && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={DARK_OUTLINE_BTN}
                    onClick={() => openEdit(row.original)}
                  >
                    <Pencil className="mr-1 h-3 w-3" /> Ubah
                  </Button>
                )}
              </div>
            ),
          } as ColumnDef<StokRow, unknown>,
        ]
      : []),
  ];

  const handleExport = () => {
    if (rows.length === 0) {
      toast.error("Tidak ada data untuk diekspor.");
      return;
    }
    exportToCsv(
      `stok-${kondisi}`,
      rows.map((r) => ({
        NO: r.no,
        ITEM: r.itemName,
        SATUAN: r.satuan,
        "STOK AWAL": r.stokAwal,
        "TOTAL IN": r.totalIn,
        "TOTAL OUT": r.totalOut,
        "STOK AKHIR": r.stokAkhir,
        "STOK AMAN URGENT": r.safetyStock,
        "BATAS PO (REORDER POINT)": r.reorderPoint,
        STATUS: r.status,
      }))
    );
  };

  const handleExportExcel = async () => {
    if (rows.length === 0) {
      toast.error("Tidak ada data untuk diekspor.");
      return;
    }
    // Pustaka Excel dimuat dinamis — chunk xlsx hanya diunduh saat export.
    const XLSX = await loadXlsx().catch(() => {
      toast.error("Gagal memuat pustaka Excel. Periksa koneksi lalu coba lagi.");
      return null;
    });
    if (!XLSX) return;
    const headers = [
      "NO",
      "ITEM",
      "SATUAN",
      "STOK AWAL",
      "TOTAL IN",
      "TOTAL OUT",
      "STOK AKHIR",
      "STOK AMAN URGENT",
      "BATAS PO (REORDER POINT)",
      "STATUS",
    ];
    const sheetRows = [
      headers,
      ...rows.map((r) => [
        r.no,
        r.itemName,
        r.satuan,
        r.stokAwal,
        r.totalIn,
        r.totalOut,
        r.stokAkhir,
        r.safetyStock,
        r.reorderPoint,
        r.status,
      ]),
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheetRows), `STOK_${cfg.badge}`);
    const today = todayLocalDate();
    XLSX.writeFile(wb, `Stok_${cfg.badge}_${today}.xlsx`);
    toast.success(`File Excel Stok ${cfg.badge} berhasil diunduh.`);
  };

  return (
    <div className="relative space-y-5 overflow-hidden rounded-2xl border border-white/10 bg-[radial-gradient(1000px_480px_at_85%_-10%,rgba(220,38,38,0.16),transparent),radial-gradient(800px_480px_at_0%_110%,rgba(255,255,255,0.05),transparent)] p-5 sm:p-6">
      {/* Cahaya latar hitam-merah (merah + netral, blur) */}
      <div className="animate-drift pointer-events-none absolute -right-20 -top-24 h-72 w-72 rounded-full bg-brand-600/15 blur-3xl" />
      <div className="animate-drift-slow pointer-events-none absolute -bottom-24 -left-16 h-72 w-72 rounded-full bg-white/5 blur-3xl" />
      <div className="relative space-y-5">
      <PageHeader
        title={cfg.title}
        description={`${cfg.description} Stok Awal + IN − OUT = Stok Akhir (menurut tanggal transaksi).`}
        actions={
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              className={DARK_OUTLINE_BTN}
              onClick={handleExportExcel}
            >
              <Download className="mr-1 h-4 w-4" /> Export Excel
            </Button>
            <Button
              variant="outline"
              size="sm"
              className={DARK_OUTLINE_BTN}
              onClick={handleExport}
            >
              <Download className="mr-1 h-4 w-4" /> Export CSV
            </Button>
          </div>
        }
      />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <GlassCard>
          <CardContent className="pt-4">
            <p className="text-xs font-extrabold uppercase tracking-widest text-white">TOTAL STOK AWAL</p>
            <p className="tnum font-display text-2xl font-extrabold text-white">{formatQty(totals.awal)}</p>
          </CardContent>
        </GlassCard>
        <GlassCard>
          <CardContent className="pt-4">
            <p className="text-xs font-extrabold uppercase tracking-widest text-ok-100">TOTAL IN</p>
            <p className="tnum font-display text-2xl font-extrabold text-ok-100">+{formatQty(totals.in)}</p>
          </CardContent>
        </GlassCard>
        <GlassCard>
          <CardContent className="pt-4">
            <p className="text-xs font-extrabold uppercase tracking-widest text-brand-100">TOTAL OUT</p>
            <p className="tnum font-display text-2xl font-extrabold text-brand-100">-{formatQty(totals.out)}</p>
          </CardContent>
        </GlassCard>
        <GlassCard className="border-info-500/40">
          <CardContent className="pt-4">
            <p className="text-xs font-extrabold uppercase tracking-widest text-info-100">TOTAL STOK AKHIR</p>
            <p className="tnum font-display text-[27px] font-extrabold text-info-100">{formatQty(totals.akhir)}</p>
          </CardContent>
        </GlassCard>
      </div>

      <GlassCard>
        <CardContent className="space-y-4 pt-6">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-xs font-extrabold uppercase tracking-widest text-ink-300">Filter:</span>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="h-9 rounded-lg border border-white/15 bg-white/10 px-3 text-sm text-white"
            />
            <span className="text-sm font-semibold text-ink-300">s/d</span>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="h-9 rounded-lg border border-white/15 bg-white/10 px-3 text-sm text-white"
            />
            {(dateFrom || dateTo) && (
              <Button
                variant="outline"
                size="sm"
                className={DARK_OUTLINE_BTN}
                onClick={() => { setDateFrom(""); setDateTo(""); }}
              >
                Reset
              </Button>
            )}
            {(dateFrom || dateTo) && (
              <span className="text-xs text-ink-300">
                IN/OUT menampilkan periode {dateFrom || "…"} s/d {dateTo || "…"}
              </span>
            )}
          </div>
          <DataTable
            columns={columns}
            data={filteredRows}
            loading={loading}
            searchValue={itemSearch}
            onSearchChange={setItemSearch}
            searchPlaceholder="Cari nama barang…"
            pageSize={15}
            variant="dark"
            emptyTitle="Tidak ada data"
            emptyDescription={`Belum ada barang pada kondisi ${cfg.badge}.`}
            renderCard={(row) => (
              <div className="space-y-2 text-white">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-bold">{row.itemName}</div>
                    <div className="text-xs text-ink-300">{row.satuan}</div>
                  </div>
                  {statusBadge(row.status)}
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-xs text-ink-300">Stok Akhir</span>
                  <span className="tnum text-lg font-extrabold text-info-100">{formatQty(row.stokAkhir)}</span>
                  <span className="tnum text-xs text-ink-300">
                    (Awal {formatQty(row.stokAwal)} • In +{formatQty(row.totalIn)} • Out -
                    {formatQty(row.totalOut)})
                  </span>
                </div>
                <div className="text-xs text-ink-300">
                  Stok aman urgent: <span className="tnum">{formatQty(row.safetyStock)}</span> • Batas PO: <span className="tnum">{formatQty(row.reorderPoint)}</span>
                </div>
                {(isSuperAdmin || (kondisi === "unready" && canTransfer)) && (
                  <div className="flex gap-2">
                    {kondisi === "unready" && canTransfer && row.stokAkhir > 0 && (
                      <Button
                        variant="outline"
                        size="sm"
                        className={cn("flex-1", DARK_OUTLINE_BTN)}
                        onClick={() => openMoveToReturn(row)}
                      >
                        <ArrowRightLeft className="mr-1 h-3 w-3" /> Ke Return
                      </Button>
                    )}
                    {isSuperAdmin && (
                      <Button
                        variant="outline"
                        size="sm"
                        className={cn("flex-1", DARK_OUTLINE_BTN)}
                        onClick={() => openEdit(row)}
                      >
                        <Pencil className="mr-1 h-3 w-3" /> Ubah
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          />
        </CardContent>
      </GlassCard>

      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogHeader>
          <DialogTitle>Ubah — {editRow?.itemName}</DialogTitle>
          <DialogDescription>
            Ubah nama barang dan <b>Stok Awal DASAR</b> ({cfg.badge}). Khusus superadmin.
            <br />
            Angka yang diisi di bawah adalah acuan dasar seluruh riwayat — bukan
            saldo awal periode yang tampil di tabel. Stok Akhir bergerak otomatis
            sebesar selisihnya; baris IN/OUT dan transaksi <b>tidak berubah</b>,
            dan perubahan tercatat di Audit Log.
            <br />
            Stok Akhir saat ini: <b>{formatQty(editRow?.stokAkhir ?? 0)}</b> • Stok
            Awal dasar saat ini: <b>{formatQty(editRow?.openingBaseline ?? 0)}</b> •
            IN periode: <b>+{formatQty(editRow?.totalIn ?? 0)}</b> • OUT periode:{" "}
            <b>−{formatQty(editRow?.totalOut ?? 0)}</b>.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-1 py-2">
          <div className="space-y-1.5">
            <Label>Nama Barang</Label>
            <Input value={editName} onChange={(e) => setEditName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Stok Awal Dasar ({cfg.badge})</Label>
            <Input
              type="number"
              min="0"
              value={editQty}
              onChange={(e) => setEditQty(e.target.value)}
            />
            {previewEditAkhir !== null && (
              <p className="text-xs text-ink-500">
                Stok Akhir akan jadi: <b>{formatQty(previewEditAkhir)}</b>
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label>Batas PO / Reorder Point</Label>
            <Input
              type="number"
              min="0"
              value={editBuffer}
              onChange={(e) => setEditBuffer(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setEditOpen(false)} disabled={editSaving}>
            Batal
          </Button>
          <Button onClick={saveEdit} disabled={editSaving}>
            {editSaving ? "Menyimpan…" : "Simpan"}
          </Button>
        </DialogFooter>
      </Dialog>

      <Dialog open={!!moveRow} onOpenChange={(o) => !o && setMoveRow(null)}>
        <DialogHeader>
          <DialogTitle>Selesai Servis — Pindah ke Asset Return</DialogTitle>
          <DialogDescription>
            Pindahkan stok <b>{moveRow?.itemName}</b> dari Asset Unready ke Asset Return (tersedia:{" "}
            {formatQty(moveRow?.stokAkhir ?? 0)}).
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-1 py-2">
          <div className="space-y-1.5">
            <Label>Jumlah Unit Selesai Servis</Label>
            <Input
              type="number"
              min="1"
              max={moveRow?.stokAkhir ?? 1}
              value={moveQty}
              onChange={(e) => setMoveQty(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Keterangan</Label>
            <Input aria-label="Keterangan perpindahan stok"
              value={moveNotes}
              onChange={(e) => setMoveNotes(e.target.value)}
              placeholder="cth: Selesai perbaikan teknisi"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setMoveRow(null)} disabled={moving}>
            Batal
          </Button>
          <Button onClick={submitMoveToReturn} disabled={moving}>
            {moving ? "Memindahkan…" : "Pindahkan ke Return"}
          </Button>
        </DialogFooter>
      </Dialog>
      </div>
    </div>
  );
}
