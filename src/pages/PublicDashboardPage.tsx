import { useEffect, useState } from "react";
import { ImageOff, PackageSearch, Search, WifiOff } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Badge } from "../components/ui/badge";
import { Skeleton } from "../components/ui/skeleton";
import { Card, CardContent } from "../components/ui/card";
import { PublicHeader } from "../components/PublicHeader";
import { Button } from "../components/ui/button";
import { EmptyState } from "../components/EmptyState";
import { PageHeader } from "../components/PageHeader";
import type {
  AssetCategory,
  PublicInventoryItem,
} from "../types/database";

const PAGE_SIZE = 48;

export function PublicDashboardPage() {
  const [q, setQ] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [kategori, setKategori] = useState("");
  const [categories, setCategories] = useState<AssetCategory[]>([]);
  const [assets, setAssets] = useState<PublicInventoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(q.trim()), 400);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    let cancelled = false;
    async function loadCategories() {
      const { data, error } = await supabase
        .from("asset_categories")
        .select("id, code, name")
        .eq("is_active", true)
        .order("name");
      if (cancelled) return;
      if (error) {
        toast.error("Gagal memuat daftar kategori");
        return;
      }
      setCategories((data ?? []) as AssetCategory[]);
    }
    void loadCategories();
    return () => {
      cancelled = true;
    };
  }, []);

  // Muat katalog (halaman pertama atau refresh).
  const loadAssets = async (offset: number, append: boolean) => {
    if (append) {
      setLoadingMore(true);
    } else {
      setLoading(true);
    }
    const { data, error } = await supabase.rpc("search_public_inventory", {
      p_query: debouncedQ || null,
      p_category: kategori || null,
      p_limit: PAGE_SIZE,
      p_offset: offset,
    });
    if (error) {
      toast.error("Gagal memuat katalog aset");
      if (!append) {
        setAssets([]);
        setLoadError(true);
      }
    } else {
      setLoadError(false);
      const rows = (data ?? []) as PublicInventoryItem[];
      setAssets((prev) => (append ? [...prev, ...rows] : rows));
      setHasMore(rows.length === PAGE_SIZE);
      setLastUpdated(new Date());
    }
    setLoading(false);
    setLoadingMore(false);
  };

  // Muat ulang saat filter berubah.
  useEffect(() => {
    void loadAssets(0, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQ, kategori]);

  // Auto-refresh tiap 60 detik agar stok selalu terupdate. Dijeda saat tab
  // tidak aktif (R-13: document.hidden) supaya tidak membebani baterai/data
  // di latar; begitu tab terlihat lagi, muat ulang sekali supaya datanya
  // tidak basi.
  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.hidden) return;
      void loadAssets(0, false);
    };
    const t = setInterval(refreshIfVisible, 60000);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedQ, kategori]);

  return (
    <div className="relative min-h-screen overflow-x-clip bg-shell bg-[radial-gradient(1000px_480px_at_85%_-10%,rgba(220,38,38,0.13),transparent),radial-gradient(800px_480px_at_0%_110%,rgba(255,255,255,0.05),transparent)]">
      {/* Cahaya latar hitam-merah (merah + netral) */}
      <div className="animate-drift pointer-events-none fixed -right-24 -top-24 h-96 w-96 rounded-full bg-brand-600/10 blur-3xl" />
      <div className="animate-drift-slow pointer-events-none fixed -bottom-24 -left-24 h-96 w-96 rounded-full bg-white/5 blur-3xl" />
      <PublicHeader />
      <div className="animate-page-in relative mx-auto max-w-7xl px-4 py-8">
      <PageHeader
        title="Katalog Aset Publik"
        description="Daftar aset yang dipublikasikan. Klik kartu untuk melihat detail."
      />

      <div className="mb-6 flex flex-col gap-3 sm:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-300" />
          <Input aria-label="Cari nama, merek, atau model aset"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Cari nama, merek, atau model aset…"
            className="h-11 border-white/10 bg-white/[0.05] pl-9 font-semibold text-white placeholder:text-ink-300 focus-visible:border-brand-500 focus-visible:ring-brand-500/25"
          />
        </div>
        <div className="w-full sm:w-64">
          <Select
            placeholder="Semua kategori"
            value={kategori}
            onValueChange={setKategori}
            options={categories.map((c) => ({ value: c.id, label: c.name }))}
            className="h-11 border-white/10 bg-white/[0.05] font-semibold text-white focus-visible:border-brand-500 focus-visible:ring-brand-500/25"
          />
        </div>
      </div>

      {loading ? (
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <Card key={i}>
              <CardContent className="space-y-3 p-4">
                <Skeleton className="aspect-[4/3] w-full" />
                <Skeleton className="h-5 w-3/4" />
                <Skeleton className="h-4 w-1/2" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : assets.length === 0 ? (
        <Card>
          <CardContent>
            {loadError ? (
              <EmptyState
                dark={false}
                icon={WifiOff}
                title="Katalog gagal dimuat"
                description="Koneksi ke server bermasalah. Ini bukan berarti katalog kosong."
                action={
                  <Button type="button" className="min-h-11" onClick={() => void loadAssets(0, false)}>
                    Coba lagi
                  </Button>
                }
              />
            ) : (
              <EmptyState
                dark={false}
                icon={PackageSearch}
                title="Tidak ada aset ditemukan"
                description="Coba ubah kata kunci pencarian atau filter kategori."
              />
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {assets.map((asset, i) => (
            <Card
              key={asset.sku}
              className="animate-glass-in overflow-hidden transition-[transform,border-color,box-shadow] hover:-translate-y-1 hover:border-brand-500/50 hover:shadow-[0_16px_40px_rgba(0,0,0,0.40)]"
              style={{ animationDelay: `${Math.min(i, 8) * 50}ms` }}
            >
              <div className="aspect-[4/3] w-full bg-ink-100">
                {asset.photo_url ? (
                  <img
                    src={asset.photo_url}
                    alt={asset.name}
                    className="h-full w-full object-cover"
                    loading="lazy"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center">
                    <ImageOff className="h-10 w-10 text-ink-700" />
                  </div>
                )}
              </div>
              <CardContent className="space-y-2 p-4">
                <h3 className="line-clamp-1 font-bold text-[#1F2937]">{asset.name}</h3>
                <p className="line-clamp-1 text-sm font-semibold text-ink-500">
                  {asset.category ?? "Tanpa kategori"}
                  {[asset.brand, asset.model].filter(Boolean).length > 0 &&
                    ` • ${[asset.brand, asset.model].filter(Boolean).join(" ")}`}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="secondary" className="font-mono text-xs">
                    {asset.sku}
                  </Badge>
                  {asset.unit && (
                    <Badge variant="outline" className="text-xs">
                      {asset.unit}
                    </Badge>
                  )}
                </div>
                <div className="space-y-1 pt-1 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-ink-500">Stok Baru</span>
                    <b className="tnum font-extrabold text-ok-600">
                      {Number(asset.stock_baru ?? 0).toLocaleString("id-ID")}
                    </b>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-ink-500">Stok Retur</span>
                    <b className="tnum font-extrabold text-warn-600">
                      {Number(asset.stock_retur ?? 0).toLocaleString("id-ID")}
                    </b>
                  </div>
                  <div className="flex items-center justify-between border-t border-ink-100 pt-1">
                    <span className="font-bold text-ink-700">Total Stok</span>
                    <b className="tnum text-sm font-extrabold text-info-700">
                      {Number(asset.total_stock).toLocaleString("id-ID")}
                    </b>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Muat lebih banyak + info update */}
      {!loading && assets.length > 0 && (
        <div className="mt-6 flex flex-col items-center gap-2">
          {hasMore && (
            <button
              onClick={() => void loadAssets(assets.length, true)}
              disabled={loadingMore}
              className="rounded-xl border border-white/10 bg-white/[0.05] px-4 py-2 text-sm font-bold text-white backdrop-blur transition-colors hover:border-brand-500/40 hover:bg-white/10 disabled:opacity-50"
            >
              {loadingMore ? "Memuat…" : "Muat lebih banyak"}
            </button>
          )}
          {lastUpdated && (
            <p className="text-xs font-semibold text-ink-300">
              Terakhir diperbarui:{" "}
              {lastUpdated.toLocaleTimeString("id-ID", {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              })}{" "}
              • otomatis refresh tiap 30 detik
            </p>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
