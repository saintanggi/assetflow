import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useForm, Controller } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import type { ColumnDef } from "@tanstack/react-table";
import { ImageOff, Plus, ScanLine, Trash2 } from "lucide-react";
import { supabase } from "../lib/supabase";
import { fetchAllPages } from "../lib/supabasePagination";
import {
  fetchInventoryItemsPage,
  type InventoryPageRow,
} from "../lib/paginationRpc";
import { generateSku } from "../lib/sku";
import {
  duplicateItemMessage,
  findItemByNormalizedName,
} from "../lib/duplicateItemName";
import { badgeDarkClass, stockStatusVariant } from "../lib/statusColors";
import { cn } from "../lib/utils";
import { stockHeadAccent } from "../lib/stockColumnAccent";
import { useAuth } from "../context/AuthContext";
import { formatQty } from "../lib/format";
import { DataTable } from "../components/DataTable";
import { BarcodeScanner } from "../components/BarcodeScanner";
import { PageHeader } from "../components/PageHeader";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { Select } from "../components/ui/select";
import { Checkbox } from "../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";
import { inventoryItemSchema } from "../schemas/inventory";

/** z.input: skema memakai .default() (is_active) sehingga tipe input berbeda
 *  dari output — pola resmi react-hook-form + zodResolver. */
type InventoryPageFormValues = z.input<typeof inventoryItemSchema>;
import type {
  AssetCategory,
  InventoryItem,
  Location,
  Supplier,
  Unit,
} from "../types/database";
import { toast } from "sonner";

const ITEM_SELECT = "*, asset_categories(code,name), units(code,name)";

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/60 hover:bg-white/10 hover:text-white";


type StockStatus = "habis" | "menipis" | "aman";

interface ItemRow extends InventoryItem {
  total_stock: number;
  stock_baru: number;
  stock_retur: number;
  opening_baru: number;
  opening_retur: number;
  stock_status: StockStatus;
}

interface LocationRow extends Location {
  warehouses?: { code: string; name: string } | null;
}

/** Ukuran halaman default Master (sama seperti sebelumnya). */
const DEFAULT_PAGE_SIZE = 15;
/** Jeda debounce pencarian sebelum RPC dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

/** Petakan satu baris RPC → ItemRow (bentuk lama dipertahankan, termasuk
 *  objek asset_categories/units yang dipakai kolom & kartu). */
function toItemRow(r: InventoryPageRow): ItemRow {
  return {
    id: r.id,
    sku: r.sku,
    name: r.name,
    category_id: r.categoryId,
    brand: r.brand,
    model: r.model,
    unit_id: r.unitId,
    barcode: r.barcode,
    min_stock: r.minStock,
    safety_stock: r.safetyStock,
    location_id: r.locationId,
    supplier_id: r.supplierId,
    purchase_price: r.purchasePrice,
    is_active: r.isActive,
    photo_url: r.photoUrl,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
    asset_categories:
      r.categoryCode || r.categoryName
        ? { code: r.categoryCode ?? "", name: r.categoryName ?? "" }
        : null,
    units:
      r.unitCode || r.unitName
        ? { code: r.unitCode ?? "", name: r.unitName ?? "" }
        : null,
    total_stock: r.totalStock,
    stock_baru: r.stockBaru,
    stock_retur: r.stockRetur,
    opening_baru: r.openingBaru,
    opening_retur: r.openingRetur,
    stock_status: r.stockStatus as StockStatus,
  };
}

/** Normalisasi pencarian toleran — sama seperti RPC & DataTable. */
const normSearch = (s: string) => s.toLowerCase().replace(/[\s_]+/g, "");

/**
 * Filter pencarian client-side untuk jalur fallback legacy — memakai
 * himpunan field yang SAMA dengan RPC get_inventory_items_page supaya
 * hasil pencarian identik di kedua jalur (nama/SKU/merek/barcode/
 * kategori/kode satuan/status stok).
 */
function matchesMasterSearch(row: ItemRow, query: string): boolean {
  const q = normSearch(query);
  if (!q) return true;
  return [
    row.name,
    row.sku,
    row.brand,
    row.barcode,
    row.asset_categories?.name,
    row.units?.code,
    row.stock_status,
  ].some((v) => v != null && normSearch(String(v)).includes(q));
}

export function InventoryListPage() {
  const { hasPermission, isSuperAdmin } = useAuth();
  // items = HANYA halaman aktif (server-side); total dihitung server.
  const [items, setItems] = useState<ItemRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [totalCount, setTotalCount] = useState(0);
  const [noPhotoCount, setNoPhotoCount] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [dialogOpen, setDialogOpen] = useState(false);

  const [categories, setCategories] = useState<AssetCategory[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [locations, setLocations] = useState<LocationRow[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [saving, setSaving] = useState(false);
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);

  const [searchParams] = useSearchParams();
  const [onlyNoPhoto, setOnlyNoPhoto] = useState(false);
  // Pencarian terkontrol (dipegang halaman) agar hasil scan barcode maupun
  // GlobalSearch (?q=...) bisa langsung mengisi kolom pencarian DataTable.
  const [search, setSearch] = useState(() => searchParams.get("q") ?? "");
  const [debouncedSearch, setDebouncedSearch] = useState(() => searchParams.get("q") ?? "");
  useEffect(() => {
    const q = searchParams.get("q");
    if (q !== null) setSearch(q);
  }, [searchParams]);
  const [scanOpen, setScanOpen] = useState(false);

  // Pencarian di-debounce: input tetap responsif, RPC hanya jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search);
      setPageIndex(0);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  // Ganti filter → kembali ke halaman 1.
  const toggleNoPhoto = () => {
    setOnlyNoPhoto((v) => !v);
    setPageIndex(0);
  };

  /**
   * Jalur fallback legacy (K-4): kode load lama dipertahankan apa adanya —
   * memuat SEMUA item + saldo lalu menghitung stok di client. Dipakai hanya
   * bila RPC get_inventory_items_page gagal (migrasi 20261210000003 belum
   * diterapkan di Supabase live); halaman tetap jalan dengan angka yang sama.
   */
  const fetchLegacyItems = async (): Promise<ItemRow[]> => {
    const [itemData, balData, locRes] = await Promise.all([
      fetchAllPages<InventoryItem>((from, to) =>
        supabase
          .from("inventory_items")
          .select(ITEM_SELECT)
          .order("name")
          .order("id")
          .range(from, to)
      ),
      fetchAllPages<{
        item_id: string;
        location_id: string;
        qty: number | string;
        opening_qty?: number | string | null;
      }>((from, to) =>
        supabase
          .from("inventory_balances")
          .select("item_id, location_id, qty, opening_qty")
          .order("item_id")
          .order("location_id")
          .range(from, to)
      ),
      supabase.from("locations").select("id, code").in("code", ["STOK-BARU", "STOK-RETUR"]),
    ]);
    if (locRes.error) throw new Error(locRes.error.message);
    const locData = locRes.data ?? [];
    const baruId = locData.find((l: { code: string }) => l.code === "STOK-BARU")?.id;
    const returId = locData.find((l: { code: string }) => l.code === "STOK-RETUR")?.id;
    const totals = new Map<string, number>();
    const baruMap = new Map<string, number>();
    const returMap = new Map<string, number>();
    const openBaruMap = new Map<string, number>();
    const openReturMap = new Map<string, number>();
    for (const b of balData) {
      const q = Number(b.qty);
      const op = Number(b.opening_qty ?? b.qty);
      totals.set(b.item_id, (totals.get(b.item_id) ?? 0) + q);
      if (baruId && b.location_id === baruId) {
        baruMap.set(b.item_id, (baruMap.get(b.item_id) ?? 0) + q);
        openBaruMap.set(b.item_id, (openBaruMap.get(b.item_id) ?? 0) + op);
      }
      if (returId && b.location_id === returId) {
        returMap.set(b.item_id, (returMap.get(b.item_id) ?? 0) + q);
        openReturMap.set(b.item_id, (openReturMap.get(b.item_id) ?? 0) + op);
      }
    }
    return itemData.map((it) => {
      const total = totals.get(it.id) ?? 0;
      const min = it.min_stock ?? 0;
      // R-5: status dari stok SIAP KIRIM (Baru + Retur) saja — Unready tidak
      // bisa dikirim, jadi tidak boleh membuat status jadi "aman".
      const shippable = (baruMap.get(it.id) ?? 0) + (returMap.get(it.id) ?? 0);
      const status: StockStatus =
        shippable <= 0 ? "habis" : shippable < min ? "menipis" : "aman";
      return {
        ...it,
        total_stock: total,
        stock_baru: baruMap.get(it.id) ?? 0,
        stock_retur: returMap.get(it.id) ?? 0,
        opening_baru: openBaruMap.get(it.id) ?? baruMap.get(it.id) ?? 0,
        opening_retur: openReturMap.get(it.id) ?? returMap.get(it.id) ?? 0,
        stock_status: status,
      };
    });
  };

  /**
   * Jalur utama (K-4): SATU RPC get_inventory_items_page per halaman (15
   * baris) + count exact server. noPhotoCount diambil dari panggilan RPC
   * kedua yang murah (pageSize 1, hanya total_count yang dipakai) supaya
   * angka di tombol "Tanpa Foto" tetap tampil walau toggle mati.
   */
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [res, noPhoto] = await Promise.all([
        fetchInventoryItemsPage(supabase, debouncedSearch, onlyNoPhoto, pageIndex + 1, pageSize),
        fetchInventoryItemsPage(supabase, "", true, 1, 1),
      ]);
      setItems(res.rows.map(toItemRow));
      setTotalCount(res.totalCount);
      setNoPhotoCount(noPhoto.totalCount);
      // Halaman aktif kosong karena baris terakhirnya baru dihapus —
      // mundur satu halaman (efek load ulang).
      if (res.rows.length === 0 && pageIndex > 0 && res.totalCount > 0) {
        setPageIndex(pageIndex - 1);
      }
    } catch {
      try {
        const all = await fetchLegacyItems();
        const filtered = all.filter(
          (i) => (!onlyNoPhoto || !i.photo_url) && matchesMasterSearch(i, debouncedSearch)
        );
        setItems(filtered.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize));
        setTotalCount(filtered.length);
        setNoPhotoCount(all.filter((i) => !i.photo_url).length);
      } catch (err) {
        toast.error("Gagal memuat persediaan", {
          description: err instanceof Error ? err.message : "unknown",
        });
        setItems([]);
      }
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch, onlyNoPhoto, pageIndex, pageSize]);

  useEffect(() => {
    void load();
  }, [load]);

  // load() terbaru untuk dipakai ulang setelah tambah/atur-stok/hapus.
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    // master data untuk dialog tambah barang
    void (async () => {
      const [cats, uns, locs, sups] = await Promise.all([
        supabase.from("asset_categories").select("*").eq("is_active", true).order("name"),
        supabase.from("units").select("*").order("name"),
        supabase
          .from("locations")
          .select("*, warehouses(code,name)")
          .eq("is_active", true)
          .order("name"),
        supabase.from("suppliers").select("*").order("name"),
      ]);
      setCategories((cats.data ?? []) as AssetCategory[]);
      setUnits((uns.data ?? []) as Unit[]);
      setLocations((locs.data ?? []) as LocationRow[]);
      setSuppliers((sups.data ?? []) as Supplier[]);
    })();
  }, []);

  const {
    register,
    handleSubmit,
    reset,
    control,
    formState: { errors },
  } = useForm<InventoryPageFormValues>({
    resolver: zodResolver(inventoryItemSchema),
    defaultValues: {
      sku: "",
      name: "",
      category_id: null,
      brand: null,
      model: null,
      unit_id: null,
      barcode: null,
      min_stock: null,
      location_id: null,
      supplier_id: null,
      purchase_price: null,
      is_active: true,
      photo_url: null,
    },
  });

  const fieldError = (name: keyof InventoryPageFormValues): string | undefined =>
    errors[name]?.message as string | undefined;

  const onAddItem = async (values: InventoryPageFormValues) => {
    setSaving(true);
    try {
      const cleanName = values.name.trim();
      // T-3: tolak duplikat nama sebelum insert — normalisasi toleran
      // (kapital/spasi/underscore/strip dianggap sama), jadi "Kabel UTP"
      // ditolak bila "kabel_utp" sudah ada di master. Jangan diam-diam
      // menimpa, jangan membuat duplikat: arahkan edit barang yang ada.
      const existing = await findItemByNormalizedName(supabase, cleanName);
      if (existing) throw new Error(duplicateItemMessage(existing));
      // SKU otomatis dari nama barang (skema keluarga XXX-NNN) —
      // tidak ditampilkan ke user, dihitung dari nomor terbesar di keluarga itu.
      const autoSku = await generateSku(supabase, cleanName);
      // Satuan default ke PCS bila tidak dipilih.
      let unitId = values.unit_id ?? null;
      if (!unitId) {
        const { data: pcs } = await supabase.from("units").select("id").ilike("code", "pcs").limit(1).maybeSingle();
        unitId = (pcs as { id: string } | null)?.id ?? null;
      }
      if (!unitId) throw new Error("Satuan wajib dipilih (unit PCS tidak ditemukan).");
      // Upload foto dulu bila ada.
      let photoUrl: string | null = null;
      if (photoFile) {
        if (photoFile.size > 5 * 1024 * 1024) throw new Error("Ukuran foto maksimal 5MB.");
        const ext = photoFile.name.split(".").pop()?.toLowerCase() ?? "jpg";
        const path = `new/${Date.now()}.${ext}`;
        const { error: upErr } = await supabase.storage
          .from("item-photos")
          .upload(path, photoFile, { contentType: photoFile.type });
        if (upErr) throw new Error(`Gagal upload foto: ${upErr.message}`);
        const { data } = supabase.storage.from("item-photos").getPublicUrl(path);
        photoUrl = data.publicUrl;
      }
      const { error } = await supabase.from("inventory_items").insert({
        sku: autoSku,
        name: cleanName,
        category_id: values.category_id ?? null,
        brand: values.brand?.trim() || null,
        model: values.model?.trim() || null,
        unit_id: unitId,
        barcode: values.barcode?.trim() || null,
        min_stock: values.min_stock ?? 0,
        location_id: values.location_id ?? null,
        supplier_id: values.supplier_id ?? null,
        purchase_price: values.purchase_price ?? null,
        is_active: values.is_active ?? true,
        photo_url: photoUrl,
      });
      if (error) {
        // T-3, balapan: dua operator menambah nama yang sama bersamaan —
        // yang kedua ditolak UNIQUE index uq_inventory_items_name_norm
        // (23505). Terjemahkan ke pesan yang sama (menyebut nama barang).
        if (error.code === "23505") {
          const dup = await findItemByNormalizedName(supabase, cleanName);
          if (dup) throw new Error(duplicateItemMessage(dup));
        }
        throw new Error(error.message);
      }
      toast.success("Barang berhasil ditambahkan");
      setDialogOpen(false);
      reset();
      setPhotoFile(null);
      setPhotoPreview(null);
      await loadRef.current();
    } catch (err) {
      toast.error("Gagal menambah barang", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSaving(false);
    }
  };

  // --- Atur Stok (isi/edit stok awal manual, pisah Baru & Retur) ---
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustItem, setAdjustItem] = useState<ItemRow | null>(null);
  const [adjustBaru, setAdjustBaru] = useState("");
  const [adjustRetur, setAdjustRetur] = useState("");
  const [adjustSaving, setAdjustSaving] = useState(false);

  const openAdjust = (row: ItemRow) => {
    setAdjustItem(row);
    // Prefill dengan STOK AWAL (bukan saldo live): angka yang dimasukkan di
    // dialog ini adalah Stok Awal baru; Stok Akhir dihitung otomatis oleh
    // set_opening_stock (Stok Akhir lama + selisih Stok Awal), mengikuti
    // IN/OUT dari Log. Simpan tanpa ubah angka = tidak ada perubahan.
    setAdjustBaru(String(row.opening_baru ?? 0));
    setAdjustRetur(String(row.opening_retur ?? 0));
    setAdjustOpen(true);
  };

  const saveAdjust = async () => {
    if (!adjustItem) return;
    // R-6a: input kosong = "tidak berubah" (pakai Stok Awal saat ini),
    // BUKAN 0 — mengosongkan kolom lalu Simpan tidak boleh mengeset 0.
    const rawBaru = adjustBaru.trim();
    const rawRetur = adjustRetur.trim();
    if (rawBaru === "" && rawRetur === "") {
      toast.error("Tidak ada perubahan — isi Stok Awal Baru atau Retur.");
      return;
    }
    const targetBaru = rawBaru === "" ? (adjustItem.opening_baru ?? 0) : Number(rawBaru);
    const targetRetur = rawRetur === "" ? (adjustItem.opening_retur ?? 0) : Number(rawRetur);
    if (isNaN(targetBaru) || targetBaru < 0 || isNaN(targetRetur) || targetRetur < 0) {
      toast.error("Stok harus angka ≥ 0.");
      return;
    }
    setAdjustSaving(true);
    try {
      const { data: locs } = await supabase
        .from("locations")
        .select("id, code")
        .in("code", ["STOK-BARU", "STOK-RETUR"]);
      const locMap = new Map(((locs ?? []) as { id: string; code: string }[]).map((l) => [l.code, l.id]));
      const jobs: { code: string; target: number }[] = [
        { code: "STOK-BARU", target: targetBaru },
        { code: "STOK-RETUR", target: targetRetur },
      ];
      for (const j of jobs) {
        const locId = locMap.get(j.code);
        if (!locId) throw new Error(`Lokasi ${j.code} belum ada.`);
        // Set langsung sebagai stok awal via RPC (bukan transaksi).
        const { error } = await supabase.rpc("set_opening_stock", {
          p_item_id: adjustItem.id,
          p_location_id: locId,
          p_qty: j.target,
        });
        if (error) throw new Error(error.message);
      }
      toast.success(`Stok awal ${adjustItem.name} diatur (Baru: ${targetBaru}, Retur: ${targetRetur}).`);
      setAdjustOpen(false);
      await loadRef.current();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Gagal mengatur stok.");
    } finally {
      setAdjustSaving(false);
    }
  };

  // Pratinjau Stok Akhir hasil hitungan (Stok Akhir lama + selisih Stok Awal)
  // untuk dialog Atur Stok — tampil di bawah tiap input.
  const previewAdjustBaru =
    adjustBaru.trim() !== "" && !isNaN(Number(adjustBaru))
      ? (adjustItem?.stock_baru ?? 0) + (Number(adjustBaru) - (adjustItem?.opening_baru ?? 0))
      : null;
  const previewAdjustRetur =
    adjustRetur.trim() !== "" && !isNaN(Number(adjustRetur))
      ? (adjustItem?.stock_retur ?? 0) + (Number(adjustRetur) - (adjustItem?.opening_retur ?? 0))
      : null;

  // --- Hapus master barang (khusus super admin, via RPC delete_inventory_item) ---
  const [deleteItem, setDeleteItem] = useState<ItemRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const confirmDeleteItem = async () => {
    if (!deleteItem) return;
    setDeleteBusy(true);
    try {
      const { error } = await supabase.rpc("delete_inventory_item", {
        p_item_id: deleteItem.id,
      });
      if (error) throw new Error(error.message);
      // Foto di storage ikut dibersihkan (best effort — gagal pun tidak masalah).
      if (deleteItem.photo_url) {
        const marker = "/item-photos/";
        const idx = deleteItem.photo_url.indexOf(marker);
        if (idx >= 0) {
          const path = deleteItem.photo_url.slice(idx + marker.length);
          await supabase.storage.from("item-photos").remove([path]);
        }
      }
      toast.success(`Barang ${deleteItem.name} berhasil dihapus`);
      setDeleteItem(null);
      await loadRef.current();
    } catch (err) {
      toast.error("Gagal menghapus barang", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setDeleteBusy(false);
    }
  };

  const stockBadge = (row: ItemRow) => {
    const v = stockStatusVariant[row.stock_status];
    return (
      <Badge variant={v} className={badgeDarkClass[v]}>
        {row.stock_status === "habis" ? "Habis" : row.stock_status === "menipis" ? "Menipis" : "Aman"}
      </Badge>
    );
  };

  const columns: ColumnDef<ItemRow>[] = useMemo(
    () => [
      {
        header: "Nama",
        accessorKey: "name",
        cell: ({ row }) => (
          <Link
            to={`/persediaan/${row.original.id}`}
            className="font-bold text-brand-200 hover:underline"
          >
            {row.original.name}
          </Link>
        ),
      },
      {
        header: "Merek",
        accessorKey: "brand",
        cell: ({ row }) => row.original.brand ?? "—",
      },
      {
        header: "Kategori",
        cell: ({ row }) => row.original.asset_categories?.name ?? "—",
      },
      {
        header: "Satuan",
        cell: ({ row }) => row.original.units?.code?.toUpperCase() ?? "—",
      },
      {
        header: "Stok Baru",
        id: "stock_baru",
        meta: { headClassName: stockHeadAccent.masuk },
        cell: ({ row }) => (
          <span className="tnum font-extrabold text-ok-100">{formatQty(row.original.stock_baru)}</span>
        ),
      },
      {
        header: "Stok Retur",
        id: "stock_retur",
        meta: { headClassName: stockHeadAccent.urgent },
        cell: ({ row }) => (
          <span className="tnum font-extrabold text-warn-100">{formatQty(row.original.stock_retur)}</span>
        ),
      },
      {
        header: "Stok Min",
        accessorKey: "min_stock",
        meta: { headClassName: stockHeadAccent.urgent },
        cell: ({ row }) => <span className="tnum font-bold">{formatQty(row.original.min_stock)}</span>,
      },
      {
        header: "Status Stok",
        accessorKey: "stock_status",
        cell: ({ row }) => stockBadge(row.original),
      },
      {
        header: "Aktif",
        accessorKey: "is_active",
        cell: ({ row }) =>
          row.original.is_active ? (
            <Badge variant="success" className={badgeDarkClass.success}>Ya</Badge>
          ) : (
            <Badge variant="secondary" className={badgeDarkClass.secondary}>Tidak</Badge>
          ),
      },
      {
        header: "",
        id: "atur-stok",
        cell: ({ row }) => (
          <div className="flex gap-1">
            <Button
              variant="outline"
              size="sm"
              className={DARK_OUTLINE_BTN}
              onClick={() => openAdjust(row.original)}
            >
              Atur Stok
            </Button>
            {isSuperAdmin && (
              <Button
                variant="outline"
                size="sm"
                title="Hapus barang (super admin)"
                className={cn(DARK_OUTLINE_BTN, "text-brand-200")}
                onClick={() => setDeleteItem(row.original)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        ),
      },
    ],
    [isSuperAdmin]
  );


  return (
    <div>
      <PageHeader
        title="Persediaan"
        description="Daftar barang persediaan beserta total stok di semua lokasi."
        actions={
          hasPermission("inventory.receive") ? (
            <Button onClick={() => setDialogOpen(true)}>
              <Plus className="mr-2 h-4 w-4" /> Tambah
            </Button>
          ) : undefined
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button
          variant={onlyNoPhoto ? "default" : "outline"}
          size="sm"
          className={onlyNoPhoto ? undefined : DARK_OUTLINE_BTN}
          onClick={toggleNoPhoto}
        >
          <ImageOff className="mr-1.5 h-4 w-4" />
          Tanpa Foto ({noPhotoCount})
        </Button>
        {onlyNoPhoto && (
          <span className="text-xs text-ink-300">
            Menampilkan {totalCount} barang tanpa foto — klik nama barang lalu upload foto di detail.
          </span>
        )}
      </div>
      <DataTable
        columns={columns}
        data={items}
        loading={loading}
        searchPlaceholder="Cari nama barang…"
        pageSize={pageSize}
        emptyTitle="Tidak ada barang"
        emptyDescription="Belum ada barang persediaan yang terdaftar."
        searchValue={search}
        onSearchChange={setSearch}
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
        searchActions={
          <Button variant="outline" className={DARK_OUTLINE_BTN} onClick={() => setScanOpen(true)}>
            <ScanLine className="mr-2 h-4 w-4" /> Scan Barcode
          </Button>
        }
        renderCard={(row) => (
          <div className="space-y-2">
            <div className="flex items-start justify-between gap-2">
              <Link
                to={`/persediaan/${row.id}`}
                className="font-bold text-brand-200 hover:underline"
              >
                {row.name}
              </Link>
              {stockBadge(row)}
            </div>
            <div className="text-xs text-ink-300">
              <span className="font-mono">{row.sku}</span>
              {row.brand ? ` • ${row.brand}` : ""}
              {row.asset_categories?.name ? ` • ${row.asset_categories.name}` : ""}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              <span>
                Baru:{" "}
                <span className="tnum font-extrabold text-ok-100">
                  {formatQty(row.stock_baru)}
                </span>
              </span>
              <span>
                Retur:{" "}
                <span className="tnum font-extrabold text-warn-100">
                  {formatQty(row.stock_retur)}
                </span>
              </span>
              <span>
                Min: <span className="tnum">{formatQty(row.min_stock)}</span>
              </span>
            </div>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                className={cn(DARK_OUTLINE_BTN, "flex-1")}
                onClick={() => openAdjust(row)}
              >
                Atur Stok
              </Button>
              {isSuperAdmin && (
                <Button
                  variant="outline"
                  size="sm"
                  title="Hapus barang (super admin)"
                  className={cn(DARK_OUTLINE_BTN, "text-brand-200")}
                  onClick={() => setDeleteItem(row)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>
        )}
      />

      <BarcodeScanner
        open={scanOpen}
        onOpenChange={setScanOpen}
        onScan={(code) => {
          setSearch(code);
          toast.success(`Hasil scan "${code}" masuk ke pencarian.`);
        }}
      />

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogHeader>
          <DialogTitle>Tambah Barang</DialogTitle>
          <DialogDescription>
            Daftarkan barang persediaan baru. Stok awal diisi lewat menu Barang Masuk.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit(onAddItem)} noValidate>
          <div className="grid gap-4 px-1 py-2 sm:grid-cols-2">
            <div>
              <Label htmlFor="inv-barcode">Barcode</Label>
              <Input id="inv-barcode" {...register("barcode")} placeholder="Opsional" />
              {fieldError("barcode") && (
                <p className="mt-1 text-xs text-brand-600">{fieldError("barcode")}</p>
              )}
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="inv-name">Nama Barang *</Label>
              <Input id="inv-name" {...register("name")} placeholder="Kabel UTP Cat6" />
              {fieldError("name") && (
                <p className="mt-1 text-xs text-brand-600">{fieldError("name")}</p>
              )}
            </div>
            <div>
              <Label htmlFor="inv-category">Kategori</Label>
              <Controller
                name="category_id"
                control={control}
                render={({ field }) => (
                  <Select
                    id="inv-category"
                    placeholder="Pilih kategori"
                    options={categories.map((c) => ({ value: c.id, label: c.name }))}
                    value={field.value ?? ""}
                    onValueChange={(v) => field.onChange(v === "" ? null : v)}
                    onBlur={field.onBlur}
                  />
                )}
              />
            </div>
            <div>
              <Label htmlFor="inv-unit">Satuan</Label>
              <Controller
                name="unit_id"
                control={control}
                render={({ field }) => (
                  <Select
                    id="inv-unit"
                    placeholder="Pilih satuan"
                    options={units.map((u) => ({ value: u.id, label: u.code.toUpperCase() }))}
                    value={field.value ?? ""}
                    onValueChange={(v) => field.onChange(v === "" ? null : v)}
                    onBlur={field.onBlur}
                  />
                )}
              />
            </div>
            <div>
              <Label htmlFor="inv-brand">Merek</Label>
              <Input id="inv-brand" {...register("brand")} />
              {fieldError("brand") && (
                <p className="mt-1 text-xs text-brand-600">{fieldError("brand")}</p>
              )}
            </div>
            <div>
              <Label htmlFor="inv-model">Model</Label>
              <Input id="inv-model" {...register("model")} />
              {fieldError("model") && (
                <p className="mt-1 text-xs text-brand-600">{fieldError("model")}</p>
              )}
            </div>
            <div>
              <Label htmlFor="inv-min">Stok Minimum</Label>
              <Input
                id="inv-min"
                type="number"
                min={0}
                placeholder="0"
                {...register("min_stock", {
                  setValueAs: (v: string) =>
                    v == null || String(v).trim() === "" ? 0 : Number(v),
                })}
              />
              {fieldError("min_stock") && (
                <p className="mt-1 text-xs text-brand-600">{fieldError("min_stock")}</p>
              )}
            </div>
            <div>
              <Label htmlFor="inv-price">Harga Beli (Rp)</Label>
              <Input
                id="inv-price"
                type="number"
                min={0}
                placeholder="0"
                {...register("purchase_price", {
                  setValueAs: (v: string) =>
                    v == null || String(v).trim() === "" ? null : Number(v),
                })}
              />
              {fieldError("purchase_price") && (
                <p className="mt-1 text-xs text-brand-600">{fieldError("purchase_price")}</p>
              )}
            </div>
            <div>
              <Label htmlFor="inv-location">Lokasi Default</Label>
              <Controller
                name="location_id"
                control={control}
                render={({ field }) => (
                  <Select
                    id="inv-location"
                    placeholder="Pilih lokasi"
                    options={locations.map((l) => ({
                      value: l.id,
                      label: l.warehouses ? `${l.warehouses.name} — ${l.name}` : l.name,
                    }))}
                    value={field.value ?? ""}
                    onValueChange={(v) => field.onChange(v === "" ? null : v)}
                    onBlur={field.onBlur}
                  />
                )}
              />
            </div>
            <div>
              <Label htmlFor="inv-supplier">Pemasok</Label>
              <Controller
                name="supplier_id"
                control={control}
                render={({ field }) => (
                  <Select
                    id="inv-supplier"
                    placeholder="Pilih pemasok"
                    options={suppliers.map((s) => ({ value: s.id, label: s.name }))}
                    value={field.value ?? ""}
                    onValueChange={(v) => field.onChange(v === "" ? null : v)}
                    onBlur={field.onBlur}
                  />
                )}
              />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="inv-photo">Foto Barang</Label>
              {photoPreview && (
                <img src={photoPreview} alt="Preview" className="mb-2 h-24 w-24 rounded-lg object-cover" />
              )}
              <Input
                id="inv-photo"
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif"
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setPhotoFile(f);
                  setPhotoPreview(f ? URL.createObjectURL(f) : null);
                }}
              />
              <p className="mt-1 text-xs text-ink-500">JPG, PNG, WEBP, GIF — maks 5MB.</p>
            </div>
            <div className="flex items-center gap-2 sm:col-span-2">
              <Checkbox id="inv-active" {...register("is_active")} />
              <Label htmlFor="inv-active" className="font-normal">
                Barang aktif (bisa dipakai transaksi)
              </Label>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDialogOpen(false)}
              disabled={saving}
            >
              Batal
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? "Menyimpan…" : "Simpan"}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      <Dialog open={adjustOpen} onOpenChange={setAdjustOpen}>
        <DialogHeader>
          <DialogTitle>Atur Stok — {adjustItem?.name}</DialogTitle>
          <DialogDescription>
            Isi atau ubah Stok Awal. Stok Akhir dihitung otomatis: Stok Akhir
            lama + selisih Stok Awal (mengikuti IN/OUT dari Log — ledger tidak
            berubah, tidak ada transaksi penyesuaian baru). Perubahan tercatat
            di Audit Log. Pakai hanya untuk koreksi awal/stock opname.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-1 py-2">
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="adjust-baru">Stok Awal Baru</Label>
              <Input
                id="adjust-baru"
                type="number"
                min="0"
                value={adjustBaru}
                onChange={(e) => setAdjustBaru(e.target.value)}
              />
              <p className="text-xs text-ink-500">
                Stok Akhir saat ini: {formatQty(adjustItem?.stock_baru ?? 0)} (Stok Awal{" "}
                {formatQty(adjustItem?.opening_baru ?? 0)})
              </p>
              {previewAdjustBaru !== null && (
                <p className="text-xs text-ink-500">
                  Stok Akhir akan jadi: <b>{formatQty(previewAdjustBaru)}</b>
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="adjust-retur">Stok Awal Retur</Label>
              <Input
                id="adjust-retur"
                type="number"
                min="0"
                value={adjustRetur}
                onChange={(e) => setAdjustRetur(e.target.value)}
              />
              <p className="text-xs text-ink-500">
                Stok Akhir saat ini: {formatQty(adjustItem?.stock_retur ?? 0)} (Stok Awal{" "}
                {formatQty(adjustItem?.opening_retur ?? 0)})
              </p>
              {previewAdjustRetur !== null && (
                <p className="text-xs text-ink-500">
                  Stok Akhir akan jadi: <b>{formatQty(previewAdjustRetur)}</b>
                </p>
              )}
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setAdjustOpen(false)} disabled={adjustSaving}>
            Batal
          </Button>
          <Button onClick={saveAdjust} disabled={adjustSaving}>
            {adjustSaving ? "Menyimpan…" : "Simpan"}
          </Button>
        </DialogFooter>
      </Dialog>

      <Dialog open={!!deleteItem} onOpenChange={(o) => !o && setDeleteItem(null)}>
        <DialogHeader>
          <DialogTitle>Hapus Barang</DialogTitle>
          <DialogDescription>
            {deleteItem && (
              <>
                {deleteItem.name} ({deleteItem.sku}) — Stok: Baru{" "}
                {formatQty(deleteItem.stock_baru)}, Retur {formatQty(deleteItem.stock_retur)}
                <br />
                <br />
                Barang akan <b>dihapus permanen</b> dari master. Hanya barang tanpa
                stok dan tanpa riwayat pemakaian yang bisa dihapus — kalau masih ada
                stok atau sudah pernah dipakai, penghapusan akan ditolak.
                <br />
                <br />
                Lanjutkan?
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => setDeleteItem(null)} disabled={deleteBusy}>
            Batal
          </Button>
          <Button
            variant="destructive"
            onClick={confirmDeleteItem}
            disabled={deleteBusy}
          >
            {deleteBusy ? "Menghapus…" : "Ya, Hapus"}
          </Button>
        </DialogFooter>
      </Dialog>
    </div>
  );
}
