import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import type { ColumnDef } from "@tanstack/react-table";
import { Plus, Pencil, Eye } from "lucide-react";
import { supabase } from "../lib/supabase";
import { buildSearchPattern } from "../lib/format";
import { assetConditionVariant, assetStatusVariant, badgeDarkClass } from "../lib/statusColors";
import { useAuth } from "../context/AuthContext";
import { DataTable } from "../components/DataTable";
import { PageHeader } from "../components/PageHeader";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import type { Asset } from "../types/database";
import { ASSET_STATUS_LABELS, ASSET_CONDITION_LABELS } from "../types/database";
import { toast } from "sonner";

const ASSET_SELECT =
  "*, asset_categories(code,name), locations(code,name,warehouses(code,name)), departments(code,name)";

/** Ukuran halaman default Daftar Aset (sama seperti sebelumnya). */
const DEFAULT_PAGE_SIZE = 15;
/** Jeda debounce pencarian tabel sebelum query dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

/**
 * Escape karakter LIKE (\, %, _) supaya pencarian global (?q=) tetap
 * substring biasa seperti sebelumnya — bukan pola wildcard. Koma juga
 * dibuang karena pemisah kondisi .or() PostgREST.
 */
const escapeLike = (s: string) =>
  s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_").replace(/,/g, "");

export function AssetListPage() {
  const { hasPermission } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // assets = HANYA halaman aktif (server-side); total dihitung server.
  const [assets, setAssets] = useState<Asset[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalCount, setTotalCount] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [tableSearch, setTableSearch] = useState("");
  const [debouncedTableSearch, setDebouncedTableSearch] = useState("");

  const q = (searchParams.get("q") ?? "").trim().toLowerCase();

  // Pencarian tabel di-debounce: input tetap responsif, query hanya jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedTableSearch(tableSearch);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [tableSearch]);

  /**
   * K-4: paginasi server-side murni PostgREST (.range() + count: exact) —
   * tanpa RPC/DDL baru. ?q= memakai ilike biasa (bukan toleran, sama
   * seperti sebelumnya); kotak cari tabel memakai pola toleran
   * buildSearchPattern (spasi/underscore jadi %). Pencarian tabel mencakup
   * kolom aset sendiri (kode/nama/kode publik/merek/model/kondisi/status);
   * nama kategori tidak lagi ikut tercari (placeholder hanya menyebut
   * kode/nama/kode publik).
   */
  const load = useCallback(async () => {
    setLoading(true);
    try {
      let builder = supabase
        .from("assets")
        .select(ASSET_SELECT, { count: "exact" })
        .eq("archived", false);
      if (q) {
        const pat = `%${escapeLike(q)}%`;
        builder = builder.or(
          `asset_code.ilike.${pat},name.ilike.${pat},public_code.ilike.${pat}`
        );
      }
      if (debouncedTableSearch.trim()) {
        const pat = buildSearchPattern(debouncedTableSearch.replace(/,/g, ""));
        builder = builder.or(
          `asset_code.ilike.${pat},name.ilike.${pat},public_code.ilike.${pat},brand.ilike.${pat},model.ilike.${pat},condition.ilike.${pat},status.ilike.${pat}`
        );
      }
      const { data, count, error } = await builder
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(pageIndex * pageSize, (pageIndex + 1) * pageSize - 1);
      if (error) throw new Error(error.message);
      setAssets((data ?? []) as Asset[]);
      setTotalCount(count ?? 0);
      if ((data ?? []).length === 0 && pageIndex > 0 && (count ?? 0) > 0) {
        setPageIndex(pageIndex - 1);
      }
    } catch (err) {
      toast.error("Gagal memuat daftar aset", {
        description: err instanceof Error ? err.message : "unknown",
      });
      setAssets([]);
    } finally {
      setLoading(false);
    }
  }, [q, debouncedTableSearch, pageIndex, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  const columns: ColumnDef<Asset>[] = useMemo(
    () => [
      {
        header: "Kode",
        accessorKey: "asset_code",
        cell: ({ row }) => (
          <Link
            to={`/aset/${row.original.id}`}
            className="font-medium text-brand-200 hover:underline"
          >
            {row.original.asset_code}
          </Link>
        ),
      },
      {
        header: "Nama",
        accessorKey: "name",
        cell: ({ row }) => (
          <div>
            <div className="font-medium">{row.original.name}</div>
            <div className="text-xs text-ink-300">
              {row.original.brand ?? ""}
              {row.original.brand && row.original.model ? " · " : ""}
              {row.original.model ?? ""}
            </div>
          </div>
        ),
      },
      {
        header: "Kategori",
        accessorKey: "asset_categories.name",
        cell: ({ row }) => row.original.asset_categories?.name ?? "—",
      },
      {
        header: "Lokasi",
        cell: ({ row }) => {
          const loc = row.original.locations;
          if (!loc) return "—";
          const wh = loc.warehouses?.name ?? loc.warehouses?.code;
          return wh ? `${wh} — ${loc.name}` : loc.name;
        },
      },
      {
        header: "Kondisi",
        accessorKey: "condition",
        cell: ({ row }) => (
          <Badge
            variant={assetConditionVariant[row.original.condition]}
            className={badgeDarkClass[assetConditionVariant[row.original.condition]]}
          >
            {ASSET_CONDITION_LABELS[row.original.condition]}
          </Badge>
        ),
      },
      {
        header: "Status",
        accessorKey: "status",
        cell: ({ row }) => (
          <Badge
            variant={assetStatusVariant[row.original.status]}
            className={badgeDarkClass[assetStatusVariant[row.original.status]]}
          >
            {ASSET_STATUS_LABELS[row.original.status]}
          </Badge>
        ),
      },
      {
        header: "Publik",
        accessorKey: "is_published",
        cell: ({ row }) =>
          row.original.is_published ? (
            <Badge variant="success" className={badgeDarkClass.success}>Ya</Badge>
          ) : (
            <Badge variant="secondary" className={badgeDarkClass.secondary}>Tidak</Badge>
          ),
      },
      {
        header: "Aksi",
        id: "aksi",
        cell: ({ row }) => (
          <div className="flex gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="text-ink-300 hover:bg-white/10 hover:text-white"
              onClick={() => navigate(`/aset/${row.original.id}`)}
            >
              <Eye className="mr-1 h-4 w-4" /> Lihat
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-ink-300 hover:bg-white/10 hover:text-white"
              onClick={() => navigate(`/aset/${row.original.id}/ubah`)}
            >
              <Pencil className="mr-1 h-4 w-4" /> Ubah
            </Button>
          </div>
        ),
      },
    ],
    [navigate]
  );

  return (
    <div>
      <PageHeader
        title="Daftar Aset"
        description={
          q
            ? `Hasil pencarian global untuk "${searchParams.get("q")}" — ${totalCount} aset`
            : "Kelola seluruh aset yang aktif (belum diarsipkan)."
        }
        actions={
          hasPermission("assets.create") ? (
            <Button onClick={() => navigate("/aset/tambah")}>
              <Plus className="mr-2 h-4 w-4" /> Tambah Aset
            </Button>
          ) : undefined
        }
      />
      <DataTable
        columns={columns}
        data={assets}
        loading={loading}
        searchPlaceholder="Cari kode, nama, atau kode publik…"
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
        emptyTitle="Tidak ada aset"
        emptyDescription={
          q
            ? "Tidak ada aset yang cocok dengan pencarian."
            : "Belum ada aset yang terdaftar."
        }
      />
    </div>
  );
}
