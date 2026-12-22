import { useEffect, useMemo, useRef, useState } from "react";
import { ClipboardPaste, Plus, ScanLine, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../../lib/supabase";
import { fetchAllPages } from "../../lib/supabasePagination";
import { findLocationByCondition } from "../../lib/stockLocations";
import { serializeProofUrls } from "../../lib/proofUrls";
import { isEditablePasteTarget } from "../../lib/pasteTarget";
import { buildSearchPattern, formatQty, todayLocalDate } from "../../lib/format";
import {
  asLookupHits,
  findTransactionIdByDocNumber,
  postInventoryTransaction,
  saveMasukBarcodes,
  type BarcodeLookupHit,
} from "../../lib/barangMasukTemplate";
import {
  lookupBarcodes,
  normalizeBarcode,
  parsePastedBarcodes,
  saveUnitBarcodes,
} from "../../lib/unitBarcodes";
import { loadItemPairs, pairAllowedNote } from "../../lib/itemPairs";
import type { ItemPairMap } from "../../lib/itemPairs";
import { BarcodeScanner } from "../../components/BarcodeScanner";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Textarea } from "../../components/ui/textarea";
import { Select } from "../../components/ui/select";
import type { InventoryItem, TransactionItemInput } from "../../types/database";

type TransactionFormType = "in" | "out" | "transfer" | "adjust";

interface TransactionFormProps {
  typeLabel: string;
  type: TransactionFormType;
  needSource: boolean;
  needDest: boolean;
  submitLabel?: string;
}

interface ItemSearchResult {
  id: string;
  sku: string;
  name: string;
}

interface ItemRow {
  key: string;
  item: InventoryItem | null;
  query: string;
  qty: string;
  results: ItemSearchResult[];
  searching: boolean;
  open: boolean;
  /** Barcode unit per baris — hanya dipakai Barang Masuk (type "in"). */
  barcodes: string[];
  /** Catatan per barcode, mis. "unit kembali (dulu terkirim ke …)". */
  barcodeNotes: Record<string, string>;
  pasteOpen: boolean;
  pasteText: string;
}

interface LocationOption {
  value: string;
  label: string;
  code: string;
  warehouse: string;
}

interface ProofAttachment {
  id: string;
  file: File;
  preview: string;
}

const MAX_PROOF_PHOTOS = 10;
const MAX_PROOF_BYTES = 5 * 1024 * 1024;
const ALLOWED_PROOF_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** Jenis stok Barang Masuk/Keluar → status aset + lokasi Gudang Utama
    (tujuan untuk Masuk, asal untuk Keluar). */
const JENIS_STOK_OPTIONS = [
  { value: "baru", label: "Baru" },
  { value: "retur", label: "Retur" },
  { value: "unready", label: "Unready" },
] as const;
const JENIS_STATUS_ASET = {
  baru: "ASSET BARU",
  retur: "ASSET RETUR",
  unready: "UNREADY",
} as const;
const JENIS_SUFFIX = { baru: "BARU", retur: "RETUR", unready: "UNREADY" } as const;

function todayLocal(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function newRow(): ItemRow {
  return {
    key: crypto.randomUUID(),
    item: null,
    query: "",
    qty: "",
    results: [],
    searching: false,
    open: false,
    barcodes: [],
    barcodeNotes: {},
    pasteOpen: false,
    pasteText: "",
  };
}

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white";
const DARK_INPUT =
  "rounded-xl border-white/10 bg-white/10 text-white placeholder:text-ink-300 font-semibold";

export function TransactionForm({
  typeLabel,
  type,
  needSource,
  needDest,
  submitLabel = "Posting Transaksi",
}: TransactionFormProps) {
  const [date, setDate] = useState(todayLocal);
  const [sourceId, setSourceId] = useState("");
  const [destId, setDestId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  // Barang Masuk & Barang Keluar: jenis stok (Baru/Retur/Unready) + gerai.
  // Masuk: gerai = asal barang; Keluar: gerai = tujuan barang.
  const isMasuk = type === "in";
  const isKeluar = type === "out";
  const usesJenisStok = isMasuk || isKeluar;
  const [jenisStok, setJenisStok] = useState("");
  const [gerai, setGerai] = useState("");
  const [geraiOptions, setGeraiOptions] = useState<string[]>([]);
  // Foto surat jalan (minimal 1, boleh lebih dari 1 untuk Barang Masuk & Keluar).
  const [photos, setPhotos] = useState<ProofAttachment[]>([]);
  const photosRef = useRef<ProofAttachment[]>([]);
  const activePreviewUrlsRef = useRef<Set<string>>(new Set());
  const [photoUploading, setPhotoUploading] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<ItemRow[]>([newRow()]);
  // Barcode scan (Barang Masuk): baris yang sedang di-scan + ref-nya (onScan
  // BarcodeScanner dipanggil setelah modal menutup, jadi key dibaca dari ref).
  const [scanRowKey, setScanRowKey] = useState<string | null>(null);
  const scanRowKeyRef = useRef<string | null>(null);
  const [locationOptions, setLocationOptions] = useState<LocationOption[]>([]);
  const [sourceBalances, setSourceBalances] = useState<Map<string, number>>(new Map());
  const [loadingBalances, setLoadingBalances] = useState(false);
  // Pasangan barang yang berbagi barcode (AC Indoor ↔ Outdoor): dimuat
  // SEKALI saat form dibuka, dipakai addBarcodes — jangan fetch per barcode.
  // Gagal muat = tanpa pengecualian (perilaku lama yang ketat).
  const [itemPairs, setItemPairs] = useState<ItemPairMap>(new Map());
  const [submitting, setSubmitting] = useState(false);
  const searchTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  // Kunci idempotensi dipertahankan selama form belum berhasil di-posting
  // agar retry saat timeout tidak pernah menggandakan transaksi stok.
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());
  const uploadedPhotosRef = useRef<Map<File, string>>(new Map());

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from("locations")
        .select("id, code, name, warehouses(name)")
        .eq("is_active", true)
        .order("name");
      if (cancelled) return;
      if (error) {
        toast.error(`Gagal memuat lokasi: ${error.message}`);
        return;
      }
      // Hasil query join dinamis (client Supabase tanpa tipe generated).
      // Catatan: untuk relasi many-to-one, Supabase mengembalikan `warehouses`
      // sebagai OBJEK { name }, bukan array — tangani keduanya.
      const rows = (data ?? []) as {
        id: string;
        code: string;
        name: string;
        warehouses: { name: string }[] | { name: string } | null;
      }[];
      setLocationOptions(
        rows.map((r) => {
          const whName = Array.isArray(r.warehouses)
            ? r.warehouses[0]?.name ?? ""
            : r.warehouses?.name ?? "";
          return {
            value: r.id,
            label: whName ? `${whName} — ${r.name}` : r.name,
            code: r.code ?? "",
            warehouse: whName,
          };
        })
      );
    })();
    // Saran nama gerai dari riwayat permintaan (supaya ejaan konsisten di log).
    (async () => {
      try {
        const data = await fetchAllPages<{ branch_name: string }>((from, to) =>
          supabase
            .from("requests")
            .select("branch_name")
            .not("branch_name", "is", null)
            .neq("branch_name", "")
            .order("branch_name")
            .order("id")
            .range(from, to)
        );
        if (cancelled) return;
        const names = [...new Set(data.map((r) => r.branch_name))];
        setGeraiOptions(names);
      } catch {
        // Biarkan input gerai tetap bisa diketik bebas.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Pasangan barcode (hanya Barang Masuk yang memakai barcode).
  useEffect(() => {
    if (!isMasuk) return;
    let cancelled = false;
    (async () => {
      try {
        const map = await loadItemPairs(supabase);
        if (cancelled) return;
        setItemPairs(map);
      } catch {
        // Tanpa pengecualian pasangan — validasi tetap jalan (ketat).
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isMasuk]);
  // Dipakai sebagai tujuan (Barang Masuk) dan sebagai asal (Barang Keluar).
  // Sengaja TIDAK ada fallback ke gudang lain: kalau kodenya tidak ketemu,
  // validasi gagal daripada stok nyasar ke gudang lain (kasus IN-2026-000037
  // yang masuk CEMPAKA PUTIH karena fallback alfabetis).
  const lokasiByJenis = useMemo(() => {
    const map: Record<string, LocationOption | undefined> = {};
    for (const key of Object.keys(JENIS_SUFFIX) as (keyof typeof JENIS_SUFFIX)[]) {
      map[key] =
        findLocationByCondition(locationOptions, key, { preferMain: true }) ?? undefined;
    }
    return map;
  }, [locationOptions]);
  const effectiveDestId = isMasuk ? lokasiByJenis[jenisStok]?.value ?? "" : destId;
  const effectiveSourceId = isKeluar ? lokasiByJenis[jenisStok]?.value ?? "" : sourceId;

  // Muat saldo stok langsung (Live Stock Indicator) untuk lokasi asal saat
  // transaksi Barang Keluar atau Transfer agar operator langsung melihat stok tersedia.
  useEffect(() => {
    if (!needSource || !effectiveSourceId) {
      setSourceBalances(new Map());
      return;
    }
    let cancelled = false;
    setLoadingBalances(true);
    (async () => {
      try {
        const list = await fetchAllPages<{ item_id: string; qty: number | string }>((from, to) =>
          supabase
            .from("inventory_balances")
            .select("item_id, qty")
            .eq("location_id", effectiveSourceId)
            .range(from, to)
        );
        if (cancelled) return;
        const map = new Map<string, number>();
        for (const b of list) map.set(b.item_id, Number(b.qty));
        setSourceBalances(map);
      } catch {
        if (!cancelled) setSourceBalances(new Map());
      } finally {
        if (!cancelled) setLoadingBalances(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [needSource, effectiveSourceId]);

  useEffect(() => {
    const timers = searchTimers.current;
    const previewUrls = activePreviewUrlsRef.current;
    return () => {
      for (const t of Object.values(timers)) clearTimeout(t);
      for (const u of previewUrls) URL.revokeObjectURL(u);
      previewUrls.clear();
    };
  }, []);

  const updateRow = (key: string, patch: Partial<ItemRow>) => {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };

  const searchItems = async (key: string, q: string) => {
    const pattern = buildSearchPattern(q);
    const { data, error } = await supabase
      .from("inventory_items")
      .select("id, sku, name")
      .eq("is_active", true)
      .or(`sku.ilike.${pattern},name.ilike.${pattern}`)
      .order("name")
      .limit(15);
    if (error) {
      updateRow(key, { results: [], searching: false });
      return;
    }
    // Hasil RPC/query dinamis (client Supabase tanpa tipe generated).
    updateRow(key, {
      results: ((data ?? []) as ItemSearchResult[]),
      searching: false,
    });
  };

  const handleQueryChange = (key: string, q: string) => {
    // Ganti barang -> barcode baris lama tidak berlaku lagi.
    updateRow(key, {
      query: q,
      item: null,
      barcodes: [],
      barcodeNotes: {},
      open: true,
      searching: true,
    });
    if (searchTimers.current[key]) clearTimeout(searchTimers.current[key]);
    if (q.trim().length < 2) {
      updateRow(key, { results: [], searching: false, open: false });
      return;
    }
    searchTimers.current[key] = setTimeout(() => searchItems(key, q.trim()), 300);
  };

  const pickItem = (key: string, item: ItemSearchResult) => {
    // Ganti barang -> barcode baris lama tidak berlaku lagi.
    updateRow(key, {
      item: { ...item } as InventoryItem,
      query: `${item.sku} — ${item.name}`,
      results: [],
      searching: false,
      open: false,
      barcodes: [],
      barcodeNotes: {},
    });
  };

  /** Qty efektif satu baris: bila baris Barang Masuk punya barcode, qty = jumlah barcode unik. */
  const effectiveQty = (row: ItemRow): number =>
    isMasuk && row.barcodes.length > 0 ? row.barcodes.length : Number(row.qty);

  /**
   * Tambah barcode ke satu baris Barang Masuk. Aturan: 1 barcode = 1 unit,
   * dobel di dalam form ditolak, barcode yang sudah di_gudang ditolak
   * (menyebut nama barang + kondisi) — KECUALI bila pemiliknya barang
   * PASANGAN dengan kondisi yang sama (aturan pasangan di itemPairs.ts),
   * yang diizinkan dengan catatan info; terkirim boleh dengan catatan
   * kembali. Lookup gagal (jaringan) -> tidak ada barcode yang ditambahkan.
   */
  const addBarcodes = async (key: string, rawCodes: string[]) => {
    const unique = [...new Set(rawCodes.map((c) => normalizeBarcode(c)).filter(Boolean))];
    if (unique.length === 0) return;
    const row = rows.find((r) => r.key === key);
    if (!row) return;
    if (!row.item) {
      toast.error("Pilih barang dulu sebelum menambah barcode.");
      return;
    }
    const inForm = new Set(rows.flatMap((r) => r.barcodes));
    const dupes = unique.filter((c) => inForm.has(c));
    if (dupes.length > 0) {
      toast.error(`Barcode sudah ada di form: ${dupes.join(", ")}`);
    }
    const fresh = unique.filter((c) => !inForm.has(c));
    if (fresh.length === 0) return;
    let hits: BarcodeLookupHit[];
    try {
      hits = asLookupHits(await lookupBarcodes(supabase, fresh));
    } catch (err) {
      toast.error(
        `Gagal memeriksa barcode: ${err instanceof Error ? err.message : "kesalahan jaringan"}`
      );
      return;
    }
    // Satu barcode bisa punya >1 hit (pasangan indoor/outdoor) — kelompokkan.
    const byCode = new Map<string, BarcodeLookupHit[]>();
    for (const hit of hits) {
      const list = byCode.get(hit.barcode);
      if (list) list.push(hit);
      else byCode.set(hit.barcode, [hit]);
    }
    const targetKondisi =
      JENIS_SUFFIX[jenisStok as keyof typeof JENIS_SUFFIX] ?? "";
    const added: string[] = [];
    const notes: Record<string, string> = {};
    const rejected: string[] = [];
    for (const code of fresh) {
      const codeHits = byCode.get(code) ?? [];
      let blocked: BarcodeLookupHit | null = null;
      let pairNote: string | null = null;
      let returnedNote: string | null = null;
      for (const hit of codeHits) {
        if (hit.status === "di_gudang") {
          const note = pairAllowedNote(
            itemPairs,
            hit.itemId,
            hit.itemName,
            hit.kondisi,
            row.item.id,
            targetKondisi
          );
          if (note) {
            if (!pairNote) pairNote = note;
          } else if (!blocked) {
            blocked = hit;
          }
        } else if (hit.status === "terkirim") {
          if (!returnedNote) {
            returnedNote = hit.gerai
              ? `unit kembali (dulu terkirim ke ${hit.gerai})`
              : "unit kembali (dulu terkirim)";
          }
        } else if (!blocked) {
          blocked = hit;
        }
      }
      if (blocked) {
        rejected.push(
          blocked.status === "di_gudang"
            ? `${code} sudah di gudang (${blocked.itemName ?? "barang tak dikenal"}${blocked.kondisi ? `, ${blocked.kondisi}` : ""})`
            : `${code} berstatus ${blocked.status} — tidak bisa diterima`
        );
      } else {
        if (pairNote) notes[code] = pairNote;
        else if (returnedNote) notes[code] = returnedNote;
        added.push(code);
      }
    }
    if (rejected.length > 0) {
      toast.error(rejected.join("; "));
    }
    if (added.length > 0) {
      setRows((prev) =>
        prev.map((r) =>
          r.key === key
            ? {
                ...r,
                barcodes: [...r.barcodes, ...added],
                barcodeNotes: { ...r.barcodeNotes, ...notes },
              }
            : r
        )
      );
      toast.success(`${added.length} barcode ditambahkan ke "${row.item.name}".`);
    }
  };

  const removeBarcode = (key: string, code: string) => {
    setRows((prev) =>
      prev.map((r) => {
        if (r.key !== key) return r;
        const barcodeNotes = { ...r.barcodeNotes };
        delete barcodeNotes[code];
        return { ...r, barcodes: r.barcodes.filter((b) => b !== code), barcodeNotes };
      })
    );
  };

  const openScannerForRow = (key: string) => {
    scanRowKeyRef.current = key;
    setScanRowKey(key);
  };

  const addRow = () => setRows((prev) => [...prev, newRow()]);

  const removeRow = (key: string) => {
    setRows((prev) => (prev.length > 1 ? prev.filter((r) => r.key !== key) : prev));
  };

  const resetForm = () => {
    setDate(todayLocal());
    setSourceId("");
    setDestId("");
    setReference("");
    setNotes("");
    setJenisStok("");
    setGerai("");
    for (const p of photosRef.current) {
      URL.revokeObjectURL(p.preview);
      activePreviewUrlsRef.current.delete(p.preview);
    }
    photosRef.current = [];
    setPhotos([]);
    if (photoInputRef.current) photoInputRef.current.value = "";
    uploadedPhotosRef.current.clear();
    idempotencyKeyRef.current = crypto.randomUUID();
    setRows([newRow()]);
  };

  const appendProofFiles = (incoming: File[], fromClipboard = false) => {
    if (incoming.length === 0) return;
    const current = photosRef.current;
    const added: ProofAttachment[] = [];
    for (const file of incoming) {
      if (current.length + added.length >= MAX_PROOF_PHOTOS) {
        toast.error(`Maksimal ${MAX_PROOF_PHOTOS} foto bukti per transaksi.`);
        break;
      }
      if (file.type && !ALLOWED_PROOF_MIMES.has(file.type)) {
        toast.error(`Format "${file.name}" tidak didukung (gunakan JPG, PNG, atau WEBP).`);
        continue;
      }
      if (file.size > MAX_PROOF_BYTES) {
        toast.error(`Ukuran foto "${file.name}" maksimal 5MB.`);
        continue;
      }
      const preview = URL.createObjectURL(file);
      activePreviewUrlsRef.current.add(preview);
      added.push({ id: crypto.randomUUID(), file, preview });
    }
    if (added.length > 0) {
      const next = [...current, ...added];
      photosRef.current = next;
      setPhotos(next);
      if (fromClipboard) {
        toast.success(
          added.length > 1
            ? `${added.length} foto dari clipboard ditambahkan (total ${next.length} foto).`
            : `Foto dari clipboard ditambahkan (total ${next.length} foto).`
        );
      }
    }
  };

  const handlePhotoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    appendProofFiles(files);
  };

  const removePhoto = (id: string) => {
    const target = photosRef.current.find((p) => p.id === id);
    if (target) {
      URL.revokeObjectURL(target.preview);
      activePreviewUrlsRef.current.delete(target.preview);
    }
    const next = photosRef.current.filter((p) => p.id !== id);
    photosRef.current = next;
    setPhotos(next);
  };

  // Tempel (paste) gambar dari clipboard — mis. hasil screenshot/snip dari WA
  // yang sudah di-copy. Bisa ditempel berkali-kali untuk melampirkan banyak SJ.
  // Hanya bereaksi kalau clipboard berisi GAMBAR; paste teks tidak diganggu.
  // Paste yang targetnya kolom teks TIDAK dicegat: copy sel Excel membawa
  // format bitmap gambar selain teks, jadi paste barcode ke textarea harus
  // tetap menempel sebagai teks, bukan terlampir sebagai foto SJ.
  useEffect(() => {
    if (!usesJenisStok) return;
    const onPaste = (e: ClipboardEvent) => {
      if (isEditablePasteTarget(e.target)) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of items) {
        if (!item.type.startsWith("image/")) continue;
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
      if (imageFiles.length === 0) return;
      e.preventDefault();
      appendProofFiles(imageFiles, true);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [usesJenisStok]);

  const validate = (): string | null => {
    if (rows.length === 0 || !rows.some((r) => r.item && effectiveQty(r) > 0)) {
      return "Minimal satu barang dengan qty lebih dari 0.";
    }
    for (const r of rows) {
      if (!r.item) return "Ada baris barang yang belum dipilih.";
      if (!Number.isFinite(effectiveQty(r)) || effectiveQty(r) <= 0)
        return `Qty untuk "${r.item.name}" harus lebih dari 0.`;
    }
    // Cek duplikat barang sebelum upload foto supaya tidak menyisakan file yatim.
    const seenIds = new Set<string>();
    for (const r of rows) {
      if (!r.item) continue;
      if (seenIds.has(r.item.id)) {
        return `Barang "${r.item.name}" duplikat di daftar — gabungkan jumlahnya ke satu baris.`;
      }
      seenIds.add(r.item.id);
    }
    if (isKeluar) {
      if (!jenisStok) return "Pilih jenis stok (Baru / Retur / Unready).";
      if (!effectiveSourceId) return "Lokasi asal untuk jenis stok ini tidak ditemukan.";
    } else if (needSource && !sourceId) {
      return "Lokasi asal wajib dipilih.";
    }
    // Cek stok cukup SEBELUM upload foto surat jalan supaya tidak menyisakan file yatim.
    // R-3: selama saldo masih dimuat, JANGAN lolos diam-diam — minta tunggu.
    if (needSource && effectiveSourceId && loadingBalances) {
      return "Saldo stok masih diperiksa — tunggu sebentar lalu coba lagi.";
    }
    if (needSource && effectiveSourceId && !loadingBalances) {
      for (const r of rows) {
        if (!r.item) continue;
        const avail = sourceBalances.get(r.item.id) ?? 0;
        const want = effectiveQty(r);
        if (want > avail) {
          return `Stok "${r.item.name}" tidak mencukupi (tersedia ${formatQty(avail)}, diminta ${formatQty(want)}).`;
        }
      }
    }
    if (isMasuk) {
      if (!jenisStok) return "Pilih jenis stok (Baru / Retur / Unready).";
      if (!effectiveDestId) return "Lokasi tujuan untuk jenis stok ini tidak ditemukan.";
    } else if (needDest && !destId) {
      return "Lokasi tujuan wajib dipilih.";
    }
    // Minimal 1 foto surat jalan wajib untuk Barang Masuk & Keluar.
    // (S-1) No PO TIDAK menggantikan foto: label/pesan lama yang menyebut
    // "atau No PO" menyesatkan karena validasi tidak pernah memeriksa kolom
    // Referensi sebagai alternatif. Foto tetap wajib (aturan tetap).
    if (usesJenisStok && photos.length === 0) {
      return isMasuk
        ? "Minimal 1 foto Surat Jalan wajib dilampirkan untuk Barang Masuk."
        : "Minimal 1 foto Surat Jalan wajib dilampirkan untuk Barang Keluar.";
    }
    if (needSource && needDest && sourceId === destId)
      return "Lokasi asal dan tujuan tidak boleh sama.";
    if (!date) return "Tanggal transaksi wajib diisi.";
    return null;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const problem = validate();
    if (problem) {
      toast.error(problem);
      return;
    }
    setSubmitting(true);
    try {
      // Semua foto surat jalan diupload DULU (minimal 1 untuk Masuk/Keluar); kalau
      // upload gagal, transaksi tidak jadi diposting. Kunci idempotensi & cache
      // upload disimpan di ref agar retry (timeout / jaringan putus) tidak menggandakan stok.
      const idempotencyKey = idempotencyKeyRef.current;
      const uploadedUrls: string[] = [];
      if (usesJenisStok && photos.length > 0) {
        setPhotoUploading(true);
        try {
          const extByMime: Record<string, string> = {
            "image/jpeg": "jpg",
            "image/png": "png",
            "image/webp": "webp",
          };
          for (let idx = 0; idx < photos.length; idx++) {
            const p = photos[idx];
            const cachedUrl = uploadedPhotosRef.current.get(p.file);
            if (cachedUrl) {
              uploadedUrls.push(cachedUrl);
              continue;
            }
            if (p.file.size > MAX_PROOF_BYTES) {
              throw new Error(`Ukuran foto "${p.file.name}" maksimal 5MB.`);
            }
            // Ekstensi dari tipe MIME (gambar hasil paste dari clipboard sering
            // bernama generik "image.png" — nama file tidak bisa diandalkan).
            const ext =
              extByMime[p.file.type] ??
              p.file.name.split(".").pop()?.toLowerCase() ??
              "jpg";
            const path =
              photos.length === 1 && idx === 0
                ? `${idempotencyKey}.${ext}`
                : `${idempotencyKey}-${p.id}.${ext}`;
            const { error: upErr } = await supabase.storage
              .from("surat-jalan")
              .upload(path, p.file, { contentType: p.file.type, upsert: true });
            if (upErr) throw new Error(`Gagal upload foto surat jalan #${idx + 1}: ${upErr.message}`);
            const { data } = supabase.storage.from("surat-jalan").getPublicUrl(path);
            uploadedPhotosRef.current.set(p.file, data.publicUrl);
            uploadedUrls.push(data.publicUrl);
          }
        } finally {
          setPhotoUploading(false);
        }
      }
      const photoUrl = serializeProofUrls(uploadedUrls);
      const items: TransactionItemInput[] = rows
        .filter((r) => r.item && effectiveQty(r) > 0)
        .map((r) => ({
          item_id: r.item!.id,
          qty: effectiveQty(r),
          // Barang Masuk & Keluar: gerai + jenis stok ikut tercatat per baris,
          // supaya kolom Gerai dan Jenis Stok di Log Transaksi terisi.
          ...(usesJenisStok && gerai.trim() ? { gerai: gerai.trim() } : {}),
          ...(usesJenisStok && jenisStok
            ? { status_aset: JENIS_STATUS_ASET[jenisStok as keyof typeof JENIS_STATUS_ASET] }
            : {}),
        }));
      // Jalur posting yang sama dipakai Gas template (ReceivePage) — jangan
      // panggil RPC post_inventory_transaction langsung dari sini lagi.
      const docNumber = await postInventoryTransaction({
        idempotencyKey,
        type,
        date,
        sourceLocationId: needSource ? effectiveSourceId || null : null,
        destLocationId: needDest ? effectiveDestId || null : null,
        reference: reference.trim() || null,
        notes: notes.trim() || null,
        items,
        suratJalanUrl: photoUrl,
      });
      toast.success(`Transaksi ${docNumber} berhasil diposting`);
      // Barang Masuk: simpan barcode unit setelah posting BERHASIL. RPC hanya
      // mengembalikan doc_number, jadi id transaksi dicari lewat doc_number.
      // Kegagalan simpan barcode TIDAK menggagalkan posting stok.
      if (isMasuk) {
        const barcodeGroups = rows
          .filter((r) => r.item && r.barcodes.length > 0)
          .map((r) => ({
            itemId: r.item!.id,
            barcodes: r.barcodes,
            // KondisiUnit huruf besar ("BARU"/"RETUR"/"UNREADY").
            kondisi: JENIS_SUFFIX[jenisStok as keyof typeof JENIS_SUFFIX],
          }));
        if (barcodeGroups.length > 0) {
          let txId: string | null = null;
          try {
            txId = await findTransactionIdByDocNumber(docNumber);
          } catch {
            txId = null;
          }
          if (!txId) {
            toast.warning(
              "Stok masuk tercatat, tapi barcode tidak bisa disimpan: id transaksi tidak ditemukan."
            );
          } else {
            const { failed } = await saveMasukBarcodes(
              (barcodeRows) => saveUnitBarcodes(supabase, barcodeRows),
              txId,
              barcodeGroups
            );
            if (failed.length > 0) {
              const reasons = [...new Set(failed.map((f) => f.reason))].join("; ");
              toast.warning(
                `Stok masuk tercatat, tapi ${failed.length} barcode gagal disimpan: ${reasons}`
              );
            }
          }
        }
      }
      resetForm();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal memposting transaksi.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="trx-date" className="text-xs font-extrabold uppercase tracking-wider text-white">Tanggal</Label>
          <Input
            id="trx-date"
            type="date"
            value={date}
            max={todayLocalDate()}
            onChange={(e) => setDate(e.target.value)}
            required
            className={`${DARK_INPUT}`}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="trx-ref" className="text-xs font-extrabold uppercase tracking-wider text-white">Referensi (opsional)</Label>
          <Input
            id="trx-ref"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            placeholder="No. PO / SJ / lainnya"
            maxLength={100}
            className={DARK_INPUT}
          />
        </div>
        {needSource && !isKeluar && (
          <div className="space-y-1.5">
            <Label htmlFor="trx-source" className="text-xs font-extrabold uppercase tracking-wider text-white">Lokasi Asal</Label>
            <Select
              id="trx-source"
              options={locationOptions}
              placeholder="Pilih lokasi asal"
              value={sourceId}
              onValueChange={setSourceId}
              className="rounded-xl border-white/10 bg-white/10 font-semibold text-white"
            />
          </div>
        )}
        {needDest && !isMasuk && (
          <div className="space-y-1.5">
            <Label htmlFor="trx-dest" className="text-xs font-extrabold uppercase tracking-wider text-white">Lokasi Tujuan</Label>
            <Select
              id="trx-dest"
              options={locationOptions}
              placeholder="Pilih lokasi tujuan"
              value={destId}
              onValueChange={setDestId}
              className="rounded-xl border-white/10 bg-white/10 font-semibold text-white"
            />
          </div>
        )}
        {usesJenisStok && (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="trx-jenis" className="text-xs font-extrabold uppercase tracking-wider text-white">Jenis Stok</Label>
              <Select
                id="trx-jenis"
                options={[...JENIS_STOK_OPTIONS]}
                placeholder="Pilih jenis stok"
                value={jenisStok}
                onValueChange={setJenisStok}
                className="rounded-xl border-white/10 bg-white/10 font-semibold text-white"
              />
              {jenisStok && lokasiByJenis[jenisStok] && (
                <p className="text-xs text-ink-300">
                  {isMasuk ? "Tujuan" : "Asal"}: {lokasiByJenis[jenisStok]!.label}
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="trx-gerai" className="text-xs font-extrabold uppercase tracking-wider text-white">Gerai (opsional)</Label>
              <Input
                id="trx-gerai"
                list="trx-gerai-list"
                value={gerai}
                onChange={(e) => setGerai(e.target.value)}
                placeholder="cth: SiCepat Ekspres Bekasi Selatan LM"
                maxLength={100}
                className={DARK_INPUT}
              />
              <datalist id="trx-gerai-list">
                {geraiOptions.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </div>
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor="trx-sj-photo" className="text-xs font-extrabold uppercase tracking-wider text-white">
                Foto Surat Jalan (wajib, minimal 1)
              </Label>
              {photos.length > 0 && (
                <div className="flex flex-wrap gap-3">
                  {photos.map((p, idx) => (
                    <div
                      key={p.id}
                      className="relative flex w-28 flex-col overflow-hidden rounded-xl border border-white/10 bg-white/[0.05]"
                    >
                      <img
                        src={p.preview}
                        alt={`Foto surat jalan ${idx + 1}`}
                        className="h-24 w-full object-cover"
                      />
                      <span className="absolute left-1 top-1 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-semibold text-[#ffffff]">
                        #{idx + 1}
                      </span>
                      <button
                        type="button"
                        aria-label={`Hapus foto ${idx + 1}`}
                        onClick={() => removePhoto(p.id)}
                        disabled={submitting}
                        className="absolute right-1 top-1 rounded bg-black/80 p-1 text-[#ffffff] transition hover:bg-brand-600 disabled:opacity-50"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                      <span
                        className="truncate px-1.5 py-1 text-[10px] text-ink-300"
                        title={p.file.name}
                      >
                        {p.file.name}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor="trx-sj-photo"
                  className={`${DARK_OUTLINE_BTN} inline-flex cursor-pointer items-center rounded-xl border px-3 py-2 text-sm font-bold ${
                    photos.length >= MAX_PROOF_PHOTOS || submitting
                      ? "pointer-events-none opacity-50"
                      : ""
                  }`}
                >
                  {photos.length > 0 ? "Tambah foto lagi…" : "Pilih foto…"}
                </label>
                {photos.length > 0 && (
                  <span className="text-xs text-ink-300">
                    {photos.length}/{MAX_PROOF_PHOTOS} foto terlampir
                  </span>
                )}
              </div>
              <input
                id="trx-sj-photo"
                ref={photoInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                multiple
                disabled={photos.length >= MAX_PROOF_PHOTOS || submitting}
                className="hidden"
                onChange={handlePhotoSelect}
              />
              <p className="text-xs text-ink-300">
                Wajib minimal 1 foto surat jalan — No PO saja tidak cukup. Jika SJ lebih dari 1, pilih beberapa file sekaligus atau tambah satu per satu.
              </p>
              <p className="text-xs text-ink-300">
                Atau tempel dari clipboard: salin gambar (dari WA / screenshot), lalu tekan Ctrl+V di halaman ini (bisa tempel berkali-kali).
              </p>
              {photoUploading && (
                <p className="text-xs text-ink-300">
                  Mengupload {photos.length} foto surat jalan…
                </p>
              )}
            </div>
          </>
        )}
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <Label className="text-xs font-extrabold uppercase tracking-wider text-white">Daftar Barang</Label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={addRow}
            className={DARK_OUTLINE_BTN}
          >
            <Plus className="mr-1 h-4 w-4" /> Tambah Barang
          </Button>
        </div>

        {rows.map((row, idx) => {
          const liveAvail =
            needSource && effectiveSourceId && row.item
              ? (sourceBalances.get(row.item.id) ?? 0)
              : null;
          const reqQty = Number(row.qty);
          const isShort = liveAvail !== null && Number.isFinite(reqQty) && reqQty > liveAvail;
          return (
          <div
            key={row.key}
            className="grid gap-2 rounded-xl border border-white/10 bg-white/[0.05] p-3 sm:grid-cols-[1fr_140px_44px]"
          >
            <div className="relative">
              <Input aria-label="Cari SKU atau nama barang"
                placeholder="Ketik SKU / nama barang…"
                value={row.query}
                onChange={(e) => handleQueryChange(row.key, e.target.value)}
                onBlur={() => setTimeout(() => updateRow(row.key, { open: false }), 150)}
                onFocus={() => row.results.length > 0 && updateRow(row.key, { open: true })}
                className={DARK_INPUT}
              />
              {liveAvail !== null && (
                <p
                  className={`mt-1 text-xs font-medium ${
                    isShort ? "text-brand-200" : "text-ok-100"
                  }`}
                >
                  {loadingBalances
                    ? "Memeriksa stok…"
                    : isShort
                      ? `Stok kurang! Tersedia di lokasi asal: ${formatQty(liveAvail)}`
                      : `Stok tersedia di lokasi asal: ${formatQty(liveAvail)}`}
                </p>
              )}
              {row.open && (
                <div className="absolute z-20 mt-1 max-h-56 w-full overflow-y-auto rounded-xl border border-white/10 bg-shell/95 text-white shadow-lg backdrop-blur-xl">
                  {row.searching ? (
                    <div className="px-3 py-2 text-sm text-ink-300">Mencari…</div>
                  ) : row.results.length === 0 ? (
                    <div className="px-3 py-2 text-sm text-ink-300">
                      Tidak ada barang yang cocok.
                    </div>
                  ) : (
                    row.results.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-white/10"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pickItem(row.key, r);
                        }}
                      >
                        <span>
                          <span className="font-bold">{r.sku}</span>
                          <span className="text-ink-300"> — {r.name}</span>
                        </span>
                        {needSource && effectiveSourceId && (
                          <span className="tnum ml-2 text-xs text-ink-300">
                            Stok: {formatQty(sourceBalances.get(r.id) ?? 0)}
                          </span>
                        )}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <Input
              type="number"
              min={0}
              step="any"
              placeholder="Qty"
              aria-label={`Qty baris ${idx + 1}`}
              value={isMasuk && row.barcodes.length > 0 ? String(row.barcodes.length) : row.qty}
              disabled={isMasuk && row.barcodes.length > 0}
              title={
                isMasuk && row.barcodes.length > 0
                  ? "Qty mengikuti jumlah barcode unit"
                  : undefined
              }
              onChange={(e) => updateRow(row.key, { qty: e.target.value })}
              className={DARK_INPUT}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={rows.length === 1}
              onClick={() => removeRow(row.key)}
              aria-label={`Hapus baris ${idx + 1}`}
              className="text-ink-300 hover:bg-white/10 hover:text-white"
            >
              <Trash2 className="h-4 w-4 text-brand-200" />
            </Button>
            {isMasuk && (
              <div className="space-y-2 border-t border-white/10 pt-2 sm:col-span-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-extrabold uppercase tracking-wider text-white">
                    Barcode unit (opsional)
                    {row.barcodes.length > 0 && (
                      <span className="text-ink-300"> • {row.barcodes.length} barcode</span>
                    )}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!row.item || submitting}
                      onClick={() => openScannerForRow(row.key)}
                      className={DARK_OUTLINE_BTN}
                    >
                      <ScanLine className="mr-1 h-4 w-4" /> Scan
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!row.item || submitting}
                      onClick={() => updateRow(row.key, { pasteOpen: !row.pasteOpen })}
                      className={DARK_OUTLINE_BTN}
                    >
                      <ClipboardPaste className="mr-1 h-4 w-4" /> Tempel banyak
                    </Button>
                  </div>
                </div>
                {row.barcodes.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {row.barcodes.map((code) => (
                      <span
                        key={code}
                        title={row.barcodeNotes[code] ?? code}
                        className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-white/10 px-2 py-0.5 font-mono text-xs text-white"
                      >
                        {code}
                        <button
                          type="button"
                          aria-label={`Hapus barcode ${code}`}
                          onClick={() => removeBarcode(row.key, code)}
                          disabled={submitting}
                          className="rounded-full p-0.5 hover:bg-white/20 disabled:opacity-50"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                {Object.entries(row.barcodeNotes).map(([code, note]) => (
                  <p key={code} className="text-xs text-ok-100">
                    {code} — {note}
                  </p>
                ))}
                {row.pasteOpen && (
                  <div className="space-y-2">
                    <Textarea
                      rows={3}
                      placeholder={"Satu barcode per baris"}
                      aria-label={`Tempel barcode baris ${idx + 1}`}
                      value={row.pasteText}
                      onChange={(e) => updateRow(row.key, { pasteText: e.target.value })}
                      className="rounded-xl border-white/10 bg-white/10 font-mono text-xs text-white placeholder:text-ink-300 font-semibold"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={submitting}
                      onClick={async () => {
                        await addBarcodes(row.key, parsePastedBarcodes(row.pasteText));
                        updateRow(row.key, { pasteText: "" });
                      }}
                      className={DARK_OUTLINE_BTN}
                    >
                      <ClipboardPaste className="mr-1 h-4 w-4" /> Tambah ke baris
                    </Button>
                  </div>
                )}
                {!row.item && (
                  <p className="text-xs text-ink-300">
                    Pilih barang dulu untuk menambah barcode.
                  </p>
                )}
              </div>
            )}
          </div>
          );
        })}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="trx-notes" className="text-xs font-extrabold uppercase tracking-wider text-white">Catatan (opsional)</Label>
        <Textarea
          id="trx-notes"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder={`Catatan ${typeLabel.toLowerCase()}…`}
          maxLength={500}
          rows={3}
          className={DARK_INPUT}
        />
      </div>

      <div className="flex justify-end">
        <Button type="submit" className="px-6" disabled={submitting || (needSource && loadingBalances)}>
          {submitting
            ? "Memposting…"
            : needSource && loadingBalances
              ? "Memeriksa stok…"
              : submitLabel}
        </Button>
      </div>

      {isMasuk && (
        <BarcodeScanner
          open={scanRowKey !== null}
          onOpenChange={(open) => {
            if (!open) {
              scanRowKeyRef.current = null;
              setScanRowKey(null);
            }
          }}
          onScan={(code) => {
            const key = scanRowKeyRef.current;
            if (key) void addBarcodes(key, [code]);
          }}
          title="Scan Barcode Unit"
          description="Arahkan kamera ke barcode unit. Hasil scan langsung masuk ke baris barang."
        />
      )}
    </form>
  );
}
