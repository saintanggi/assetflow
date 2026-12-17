import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  FileUp,
  Plus,
  ScanLine,
  Search,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import {
  fetchDaftarBarcodeRows,
  type DaftarBarcodePageRow,
  type DaftarBarcodeSummary as RpcDaftarBarcodeSummary,
} from "../lib/paginationRpc";
import {
  loadDaftarBarcodeData,
  fetchPairUnits,
  buildDaftarBarcodeRows,
  summarizeDaftarBarcode,
  filterDaftarBarcodeRows,
  paginateRows,
  slicePairUnits,
  validateTambahBarcode,
  validateRegistrasiTemplateRows,
} from "../lib/daftarBarcode";
import type {
  DaftarBarcodeRow,
  DaftarBarcodeUnit,
  DaftarBarcodeSummary,
  RegistrasiTemplateRow,
} from "../lib/daftarBarcode";
import {
  lookupBarcodes,
  lookupItemBySkuOrName,
  saveUnitBarcodes,
  parseTemplateFile,
  downloadBarcodeTemplate,
  parsePastedBarcodes,
  normalizeBarcode,
} from "../lib/unitBarcodes";
import { loadItemPairs } from "../lib/itemPairs";
import type { ItemPairMap } from "../lib/itemPairs";
import { formatDate } from "../lib/format";
import { badgeDarkClass } from "../lib/statusColors";
import { PageHeader } from "../components/PageHeader";
import { BarcodeScanner } from "../components/BarcodeScanner";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Textarea } from "../components/ui/textarea";
import { Select } from "../components/ui/select";
import { Label } from "../components/ui/label";
import { CardContent } from "../components/ui/card";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog";

/**
 * Daftar Barcode Barang — semua barang master aktif per kondisi (BARU /
 * RETUR) beserta barcode per unitnya. Barcode ditempel belakangan, setelah
 * barang masuk; registrasi barcode TIDAK mengubah stok.
 *
 * Kontrak lib (src/lib/daftarBarcode.ts, dibangun paralel oleh worker lib):
 * loadDaftarBarcodeData, fetchPairUnits, buildDaftarBarcodeRows,
 * summarizeDaftarBarcode, filterDaftarBarcodeRows, paginateRows,
 * slicePairUnits, validateTambahBarcode, validateRegistrasiTemplateRows.
 */

const PAGE_SIZE = 20;
const PAIR_LIMIT = 100;
/** Jeda debounce pencarian sebelum RPC dikirim (input tetap responsif). */
const SEARCH_DEBOUNCE_MS = 400;

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-400/60 hover:bg-white/10 hover:text-white";

const GLASS_CARD =
  "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl";

type KondisiFilter = "SEMUA" | "BARU" | "RETUR";
type StatusFilter = "SEMUA" | "PERLU_BARCODE" | "DI_GUDANG" | "TERKIRIM";

function fmt(n: number): string {
  return n.toLocaleString("id-ID");
}

function rowKey(row: DaftarBarcodeRow): string {
  return `${row.item_id}|${row.kondisi}`;
}

/** Perlu barcode: ada stok live tapi belum ada satu pun barcode di gudang. */
function perluBarcode(row: DaftarBarcodeRow): boolean {
  return row.perlu_barcode;
}

function kondisiBadgeVariant(
  kondisi: string
): "success" | "warning" | "secondary" {
  switch ((kondisi ?? "").trim().toUpperCase()) {
    case "BARU":
      return "success";
    case "RETUR":
      return "warning";
    default:
      return "secondary";
  }
}

/** Status unit: "di gudang" bila masih di stok, "terkirim" bila sudah keluar. */
function statusLabel(status: string | null | undefined): string {
  const s = (status ?? "").trim().toLowerCase();
  if (!s) return "—";
  if (s.includes("kirim") || s.includes("keluar") || s === "terkirim") return "Terkirim";
  if (s.includes("gudang") || s.includes("stok") || s === "di_gudang" || s === "tersedia")
    return "Di gudang";
  return status ?? "—";
}

function statusBadgeVariant(
  status: string | null | undefined
): "success" | "warning" | "secondary" {
  const s = (status ?? "").trim().toLowerCase();
  if (s.includes("kirim") || s.includes("keluar") || s === "terkirim") return "warning";
  if (s.includes("gudang") || s.includes("stok") || s === "di_gudang" || s === "tersedia")
    return "success";
  return "secondary";
}

/** Normalisasi nilai errors/notes yang bisa string atau string[]. */
function toTextList(value: string | string[] | null | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function SummaryCard({ label, value }: { label: string; value: number }) {
  return (
    <div className={GLASS_CARD}>
      <CardContent className="p-5">
        <p className="text-xs font-extrabold uppercase tracking-widest text-ink-300">{label}</p>
        <p className="tnum mt-1 font-display text-[27px] font-extrabold text-white">{fmt(value)}</p>
      </CardContent>
    </div>
  );
}

/** Petakan satu baris RPC → DaftarBarcodeRow (searchText tidak dipakai di
 *  jalur RPC karena pencarian dihitung server; diisi "" saja). */
function toDaftarBarcodeRow(r: DaftarBarcodePageRow): DaftarBarcodeRow {
  return {
    item_id: r.itemId,
    item_name: r.itemName,
    item_sku: r.itemSku,
    kondisi: r.kondisi as "BARU" | "RETUR",
    stok_live: r.stokLive,
    di_gudang: r.diGudang,
    terkirim: r.terkirim,
    perlu_barcode: r.perluBarcode,
    searchText: "",
  };
}

function toDaftarBarcodeSummary(s: RpcDaftarBarcodeSummary): DaftarBarcodeSummary {
  return {
    total_terdaftar: s.totalTerdaftar,
    total_di_gudang: s.totalDiGudang,
    total_terkirim: s.totalTerkirim,
    perlu_barcode: s.perluBarcode,
  };
}

export function DaftarBarcodePage() {
  // rows = HANYA halaman aktif (server-side); total & summary dihitung server.
  const [rows, setRows] = useState<DaftarBarcodeRow[] | null>(null);
  const [summary, setSummary] = useState<DaftarBarcodeSummary | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [kondisiFilter, setKondisiFilter] = useState<KondisiFilter>("SEMUA");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("SEMUA");
  const [page, setPage] = useState(1);

  // Expand per pasangan (item, kondisi) — hasil fetch di-cache supaya
  // buka-tutup tidak fetch ulang.
  const [openKeys, setOpenKeys] = useState<Record<string, boolean>>({});
  const [pairUnits, setPairUnits] = useState<Record<string, DaftarBarcodeUnit[]>>({});
  const [pairLoading, setPairLoading] = useState<Record<string, boolean>>({});
  const [pairError, setPairError] = useState<Record<string, string>>({});

  // Modal Tambah Barcode.
  const [modalRow, setModalRow] = useState<DaftarBarcodeRow | null>(null);
  const [referensiInput, setReferensiInput] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [scanOpen, setScanOpen] = useState(false);
  const [savingModal, setSavingModal] = useState(false);
  const [modalValidation, setModalValidation] = useState<ReturnType<
    typeof validateTambahBarcode
  > | null>(null);

  // Pasangan barang yang berbagi barcode (AC Indoor ↔ Outdoor): dimuat
  // SEKALI saat halaman dibuka, dipakai modal Tambah Barcode + template
  // registrasi — jangan fetch per barcode. Gagal muat = tanpa pengecualian
  // (perilaku lama yang ketat).
  const [itemPairs, setItemPairs] = useState<ItemPairMap>(new Map());

  useEffect(() => {
    let cancelled = false;
    loadItemPairs(supabase)
      .then((map) => {
        if (!cancelled) setItemPairs(map);
      })
      .catch(() => {
        // Tanpa pengecualian pasangan — validasi tetap jalan (ketat).
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Seksi Daftar via Template.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [templatePreview, setTemplatePreview] = useState<RegistrasiTemplateRow[] | null>(null);
  const [templateFileName, setTemplateFileName] = useState("");
  const [parsingTemplate, setParsingTemplate] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);

  // Pencarian di-debounce: input tetap responsif, RPC hanya jalan setelah jeda.
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedQuery(query);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  /**
   * Jalur utama (K-4): SATU RPC get_daftar_barcode_rows per halaman (20
   * baris) + count exact + summary server. fetchPairUnits tetap satu-satunya
   * jalur untuk memuat barcode per pasangan saat baris di-expand.
   * Bila RPC gagal (migrasi 20261210000003 belum diterapkan), kembali ke
   * loadDaftarBarcodeData (kode lama: muat semua barcodes) + filter/slice
   * client-side dengan fungsi lib yang sama seperti sebelumnya.
   */
  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetchDaftarBarcodeRows(
        supabase,
        debouncedQuery,
        kondisiFilter,
        statusFilter,
        page,
        PAGE_SIZE
      );
      setRows(res.rows.map(toDaftarBarcodeRow));
      setSummary(toDaftarBarcodeSummary(res.summary));
      setTotal(res.totalCount);
      if (res.rows.length === 0 && page > 1 && res.totalCount > 0) {
        setPage(page - 1);
      }
    } catch {
      try {
        const data = await loadDaftarBarcodeData(supabase);
        const built = buildDaftarBarcodeRows(data.items, data.barcodes, data.balances);
        setSummary(summarizeDaftarBarcode(built));
        const filtered = filterDaftarBarcodeRows(built, {
          query: debouncedQuery,
          kondisi: kondisiFilter,
          status: statusFilter,
        });
        const { pageRows, total: filteredTotal } = paginateRows(filtered, page, PAGE_SIZE);
        setRows(pageRows);
        setTotal(filteredTotal);
      } catch (err) {
        setLoadError(
          err instanceof Error ? err.message : "Gagal memuat daftar barcode."
        );
      }
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery, kondisiFilter, statusFilter, page]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const pageRows = rows ?? [];
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const displayTotalPages = totalPages;
  const displayPage = Math.min(page, displayTotalPages);

  const toggleExpand = async (row: DaftarBarcodeRow) => {
    const key = rowKey(row);
    if (openKeys[key]) {
      setOpenKeys((prev) => ({ ...prev, [key]: false }));
      return;
    }
    setOpenKeys((prev) => ({ ...prev, [key]: true }));
    if (pairUnits[key] || pairLoading[key]) return;
    setPairLoading((prev) => ({ ...prev, [key]: true }));
    try {
      const units = await fetchPairUnits(supabase, row.item_id, row.kondisi);
      setPairUnits((prev) => ({ ...prev, [key]: units }));
    } catch (err) {
      setPairError((prev) => ({
        ...prev,
        [key]: err instanceof Error ? err.message : "Gagal memuat barcode.",
      }));
    } finally {
      setPairLoading((prev) => ({ ...prev, [key]: false }));
    }
  };

  // ---- Modal Tambah Barcode ----
  const openModal = (row: DaftarBarcodeRow) => {
    setModalRow(row);
    setReferensiInput("");
    setPasteText("");
    setCodes([]);
    setModalValidation(null);
    setScanOpen(false);
  };

  const closeModal = () => {
    setModalRow(null);
    setCodes([]);
    setModalValidation(null);
  };

  const addCodes = (incoming: string[]) => {
    const normalized = incoming.map(normalizeBarcode).filter(Boolean);
    if (normalized.length === 0) return;
    setCodes((prev) => {
      const seen = new Set(prev);
      const next = [...prev];
      for (const c of normalized) {
        if (!seen.has(c)) {
          seen.add(c);
          next.push(c);
        }
      }
      return next;
    });
  };

  const handleScan = (scanned: string) => {
    addCodes([scanned]);
  };

  // Validasi live saat daftar kode berubah (peringatan over-stok + daftar
  // penolakan tampil sebelum Simpan; validasi ulang tetap jalan saat Simpan).
  // Selama validasi tertunda (modalValidation null), tombol Simpan memakai
  // jumlah kode yang ditempel; setelah hasil datang, memakai jumlah VALID.
  useEffect(() => {
    if (!modalRow || codes.length === 0) {
      setModalValidation(null);
      return;
    }
    setModalValidation(null);
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const existing = await lookupBarcodes(supabase, codes);
          if (cancelled) return;
          setModalValidation(
            validateTambahBarcode({
              codes,
              existingByCode: existing,
              itemId: modalRow.item_id,
              kondisi: modalRow.kondisi,
              pairs: itemPairs,
              stokLive: modalRow.stok_live,
              diGudangSaatIni: modalRow.di_gudang,
            })
          );
        } catch {
          if (!cancelled) setModalValidation(null);
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [modalRow, codes, itemPairs]);

  const handleSaveModal = async () => {
    if (!modalRow || codes.length === 0 || savingModal) return;
    setSavingModal(true);
    try {
      const existing = await lookupBarcodes(supabase, codes);
      const validation = validateTambahBarcode({
        codes,
        existingByCode: existing,
        itemId: modalRow.item_id,
        kondisi: modalRow.kondisi,
        pairs: itemPairs,
        stokLive: modalRow.stok_live,
        diGudangSaatIni: modalRow.di_gudang,
      });
      setModalValidation(validation);
      if (validation.valid.length === 0) {
        toast.error("Semua barcode ditolak — periksa daftar penolakan di bawah.");
        return;
      }
      const referensi = referensiInput.trim() || null;
      const result = await saveUnitBarcodes(
        supabase,
        validation.valid.map((code) => ({
          barcode: code,
          item_id: modalRow.item_id,
          kondisi: modalRow.kondisi,
          masuk_transaction_id: null,
          referensi,
        }))
      );
      const saved = result.inserted + result.updated;
      const rejectedCount = validation.rejected.length + result.skipped.length;
      toast.success(
        `${saved} barcode ditambahkan ke ${modalRow.item_name} (${modalRow.kondisi})` +
          (rejectedCount > 0 ? ` — ${rejectedCount} barcode ditolak` : "") +
          // R-6d: over-stok hanya peringatan (tetap menyimpan), tapi harus
          // tegas di toast sukses — bukan diam-diam.
          (validation.overStockWarning
            ? " — peringatan: jumlah barcode melebihi stok live"
            : "")
      );
      closeModal();
      await reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal menyimpan barcode.");
    } finally {
      setSavingModal(false);
    }
  };

  // ---- Seksi Daftar via Template ----
  const handleDownloadTemplate = async () => {
    try {
      await downloadBarcodeTemplate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal mengunduh template.");
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    e.target.value = "";
    setSelectedFile(file);
  };

  const handleUploadTemplate = async () => {
    if (!selectedFile || parsingTemplate) return;
    setParsingTemplate(true);
    try {
      const parsed = await parseTemplateFile(selectedFile);
      if (parsed.length === 0) {
        toast.error("Template kosong — tidak ada baris data.");
        setTemplatePreview(null);
        setTemplateFileName("");
        return;
      }
      const validated = await validateRegistrasiTemplateRows(parsed, {
        lookupItem: (q) => lookupItemBySkuOrName(supabase, q),
        lookupBarcodes: (codes) => lookupBarcodes(supabase, codes),
        pairs: itemPairs,
      });
      setTemplatePreview(validated);
      setTemplateFileName(selectedFile.name);
      const ok = validated.filter((r) => r.ok).length;
      toast.success(
        `${selectedFile.name}: ${ok} dari ${validated.length} baris OK, ${validated.length - ok} baris error.`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal membaca template.");
      setTemplatePreview(null);
      setTemplateFileName("");
    } finally {
      setParsingTemplate(false);
    }
  };

  const templateOkRows = useMemo(
    () =>
      (templatePreview ?? []).filter(
        (r): r is RegistrasiTemplateRow & { itemId: string; barcode: string } =>
          r.ok && !!r.itemId && !!r.barcode
      ),
    [templatePreview]
  );
  const templateErrRows = useMemo(
    () => (templatePreview ?? []).filter((r) => !r.ok),
    [templatePreview]
  );

  const handleSaveTemplate = async () => {
    if (!templatePreview || templateOkRows.length === 0 || savingTemplate) return;
    setSavingTemplate(true);
    try {
      // Registrasi saja — masuk_transaction_id null, tanpa transaksi dan
      // tanpa perubahan stok.
      const result = await saveUnitBarcodes(
        supabase,
        templateOkRows.map((r) => ({
          barcode: r.barcode,
          item_id: r.itemId,
          kondisi: r.kondisi as "BARU" | "RETUR",
          masuk_transaction_id: null,
          referensi: r.referensi?.trim() ? r.referensi.trim() : null,
        }))
      );
      const saved = result.inserted + result.updated;
      const failed =
        (templatePreview.length - templateOkRows.length) + result.skipped.length;
      toast.success(
        `${saved} barcode didaftarkan dari template` +
          (failed > 0 ? ` — ${failed} baris/barcode ditolak` : "")
      );
      setTemplatePreview(null);
      setTemplateFileName("");
      setSelectedFile(null);
      await reload();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal menyimpan barcode template.");
    } finally {
      setSavingTemplate(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Daftar Barcode Barang"
        description="Semua barang master aktif per kondisi (BARU / RETUR) beserta barcode per unitnya. Barcode ditempel belakangan, setelah barang masuk — registrasi barcode tidak mengubah stok."
      />

      {loading && !rows && (
        <p className="mt-6 text-sm text-ink-300" role="status">
          Memuat daftar barcode…
        </p>
      )}

      {loadError && !loading && (
        <div
          className="mt-6 rounded-xl border border-white/10 bg-white/[0.05] p-6 text-center backdrop-blur-xl"
          role="alert"
        >
          <p className="font-extrabold text-white">Gagal memuat daftar barcode</p>
          <p className="mt-1 text-sm text-ink-300">{loadError}</p>
          <Button type="button" className="mt-4" onClick={() => void reload()}>
            Coba lagi
          </Button>
        </div>
      )}

      {summary && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <SummaryCard label="Total Barcode Terdaftar" value={summary.total_terdaftar} />
          <SummaryCard label="Di Gudang" value={summary.total_di_gudang} />
          <SummaryCard label="Terkirim" value={summary.total_terkirim} />
          <SummaryCard label="Perlu Barcode" value={summary.perlu_barcode} />
        </div>
      )}

      {rows && (
        <>
          {/* Seksi Daftar via Template */}
          <div className={`${GLASS_CARD} mt-6`}>
            <CardContent className="space-y-4 p-5">
              <div>
                <h2 className="font-display text-lg font-extrabold text-white">
                  Daftar via Template
                </h2>
                <p className="mt-1 text-sm text-ink-300">
                  Daftarkan banyak barcode sekaligus dari file .xlsx — template
                  aplikasi maupun file barcode head office (sheet BARCODE 2026
                  atau BARCODE BARU) bisa diunggah apa adanya. Baris yang error
                  tidak ikut disimpan, dan tidak ada transaksi maupun perubahan
                  stok dari alur ini.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleDownloadTemplate}
                  className={DARK_OUTLINE_BTN}
                >
                  <Download className="mr-2 h-4 w-4" /> Unduh Template
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={parsingTemplate}
                  className={DARK_OUTLINE_BTN}
                >
                  <FileUp className="mr-2 h-4 w-4" />
                  {selectedFile ? selectedFile.name : "Pilih File (.xlsx)"}
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".xlsx"
                  className="hidden"
                  onChange={handleFileSelect}
                  aria-label="Pilih file template barcode"
                />
                <Button
                  type="button"
                  onClick={() => void handleUploadTemplate()}
                  disabled={!selectedFile || parsingTemplate}
                >
                  {parsingTemplate ? "Membaca file…" : "Upload Template"}
                </Button>
              </div>

              {templatePreview && (
                <div className="space-y-3">
                  <p className="text-sm text-white">
                    {templateFileName} —{" "}
                    <span className="font-bold text-ok-100">
                      {templateOkRows.length} baris OK
                    </span>
                    {templateErrRows.length > 0 && (
                      <span className="font-bold text-brand-200">
                        {" "}• {templateErrRows.length} baris error
                      </span>
                    )}
                  </p>
                  {templatePreview.length > 500 && (
                    <p className="flex items-start gap-2 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-sm text-warn-100">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>
                        File besar ({templatePreview.length} baris) — proses
                        mungkin agak lama. Periksa preview di atas sebelum
                        menyimpan.
                      </span>
                    </p>
                  )}
                  <div className="max-h-96 overflow-auto rounded-xl border border-white/10">
                    <table className="w-full text-left text-sm">
                      <thead className="sticky top-0 bg-shell text-[11px] font-extrabold uppercase tracking-widest text-ink-300">
                        <tr>
                          <th className="px-3 py-2">Baris</th>
                          <th className="px-3 py-2">Barang</th>
                          <th className="px-3 py-2">Barcode</th>
                          <th className="px-3 py-2">Kondisi</th>
                          <th className="px-3 py-2">Referensi / PO</th>
                          <th className="px-3 py-2">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {templatePreview.map((r) => (
                          <tr
                            key={r.rowNumber}
                            className="border-t border-white/10 text-white"
                          >
                            <td className="px-3 py-2">{r.rowNumber}</td>
                            <td className="px-3 py-2">
                              {r.itemName || r.itemSku || "—"}
                              {r.itemSku && r.itemName && (
                                <span className="block font-mono text-xs text-ink-300">
                                  {r.itemSku}
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-xs">
                              {r.barcode || "—"}
                            </td>
                            <td className="px-3 py-2">{r.kondisi || "—"}</td>
                            <td className="px-3 py-2">{r.referensi || "—"}</td>
                            <td className="px-3 py-2">
                              {r.ok ? (
                                <span className="font-bold text-ok-100">OK</span>
                              ) : (
                                <span className="font-bold text-brand-200">
                                  {toTextList(r.errors).join("; ") || "Error"}
                                </span>
                              )}
                              {toTextList(r.notes).map((n) => (
                                <span key={n} className="block text-xs text-ink-300">
                                  {n}
                                </span>
                              ))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      onClick={() => void handleSaveTemplate()}
                      disabled={savingTemplate || templateOkRows.length === 0}
                    >
                      {savingTemplate
                        ? "Menyimpan…"
                        : `Simpan ${templateOkRows.length} barcode`}
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </div>

          {/* Filter */}
          <div className={`${GLASS_CARD} mt-6`}>
            <CardContent className="p-5">
              <div className="flex flex-col gap-3 md:flex-row">
                <div className="relative flex-1">
                  <label htmlFor="daftar-barcode-search" className="sr-only">
                    Cari barang
                  </label>
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-300" />
                  <Input
                    id="daftar-barcode-search"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setPage(1);
                    }}
                    placeholder="Cari nama barang, SKU, barcode, atau no PO…"
                    autoComplete="off"
                    className="h-11 border-white/15 bg-white/10 pl-9 text-white placeholder:text-ink-300"
                  />
                </div>
                <Select
                  aria-label="Filter kondisi"
                  value={kondisiFilter}
                  className="h-11 border-white/15 bg-white/10 text-white md:w-40"
                  onValueChange={(v) => {
                    setKondisiFilter(v as KondisiFilter);
                    setPage(1);
                  }}
                  options={[
                    { value: "SEMUA", label: "Semua Kondisi" },
                    { value: "BARU", label: "BARU" },
                    { value: "RETUR", label: "RETUR" },
                  ]}
                />
                <Select
                  aria-label="Filter status"
                  value={statusFilter}
                  className="h-11 border-white/15 bg-white/10 text-white md:w-48"
                  onValueChange={(v) => {
                    setStatusFilter(v as StatusFilter);
                    setPage(1);
                  }}
                  options={[
                    { value: "SEMUA", label: "Semua Status" },
                    { value: "PERLU_BARCODE", label: "Perlu Barcode" },
                    { value: "DI_GUDANG", label: "Di Gudang" },
                    { value: "TERKIRIM", label: "Terkirim" },
                  ]}
                />
              </div>
            </CardContent>
          </div>

          {/* Tabel */}
          <div className={`${GLASS_CARD} mt-6 overflow-hidden`}>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-white/10 text-[11px] font-extrabold uppercase tracking-widest text-ink-300">
                  <tr>
                    <th className="px-4 py-3">Barang</th>
                    <th className="px-4 py-3">Kondisi</th>
                    <th className="px-4 py-3 text-right">Stok Live</th>
                    <th className="px-4 py-3 text-right">Di Gudang</th>
                    <th className="px-4 py-3 text-right">Terkirim</th>
                    <th className="px-4 py-3 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((row) => {
                    const key = rowKey(row);
                    const isOpen = !!openKeys[key];
                    const isPerlu = perluBarcode(row);
                    const pair = pairUnits[key] ?? [];
                    const { shown, remaining } = isOpen
                      ? slicePairUnits(pair, PAIR_LIMIT)
                      : { shown: [] as DaftarBarcodeUnit[], remaining: 0 };
                    return (
                      <Fragment key={key}>
                        <tr className="border-t border-white/10 text-white">
                          <td className="px-4 py-3">
                            <span className="block font-bold">{row.item_name}</span>
                            <span className="block font-mono text-xs text-ink-300">
                              {row.item_sku}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <Badge
                              variant={kondisiBadgeVariant(row.kondisi)}
                              className={
                                badgeDarkClass[kondisiBadgeVariant(row.kondisi)]
                              }
                            >
                              {row.kondisi}
                            </Badge>
                          </td>
                          <td className="tnum px-4 py-3 text-right">
                            {fmt(row.stok_live)}
                          </td>
                          <td className="tnum px-4 py-3 text-right">
                            {isPerlu ? (
                              <span className="font-extrabold text-warn-500">
                                {fmt(row.di_gudang)}
                              </span>
                            ) : (
                              fmt(row.di_gudang)
                            )}
                          </td>
                          <td className="tnum px-4 py-3 text-right">
                            {fmt(row.terkirim)}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className={DARK_OUTLINE_BTN}
                                aria-label={`Tambah barcode untuk ${row.item_name}`}
                                onClick={() => openModal(row)}
                              >
                                <Plus className="mr-1 h-4 w-4" /> Tambah Barcode
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="text-ink-300 hover:bg-white/10 hover:text-white"
                                aria-label={
                                  isOpen
                                    ? `Sembunyikan barcode ${row.item_name}`
                                    : `Tampilkan barcode ${row.item_name}`
                                }
                                aria-expanded={isOpen}
                                onClick={() => void toggleExpand(row)}
                              >
                                {isOpen ? (
                                  <ChevronUp className="h-4 w-4" />
                                ) : (
                                  <ChevronDown className="h-4 w-4" />
                                )}
                              </Button>
                            </div>
                          </td>
                        </tr>
                        {isOpen && (
                          <tr className="border-t border-white/10">
                            <td colSpan={6} className="bg-white/[0.03] px-4 py-3">
                              {pairLoading[key] && (
                                <p className="text-sm text-ink-300" role="status">
                                  Memuat barcode…
                                </p>
                              )}
                              {pairError[key] && (
                                <p className="text-sm text-brand-200" role="alert">
                                  {pairError[key]}
                                </p>
                              )}
                              {!pairLoading[key] && !pairError[key] && pair.length === 0 && (
                                <p className="text-sm text-ink-300">
                                  Belum ada barcode terdaftar untuk barang ini (
                                  {row.kondisi}).
                                </p>
                              )}
                              {!pairLoading[key] && !pairError[key] && pair.length > 0 && (
                                <div className="space-y-2">
                                  <div className="overflow-x-auto rounded-xl border border-white/10">
                                    <table className="w-full text-left text-sm">
                                      <thead className="bg-shell text-[11px] font-extrabold uppercase tracking-widest text-ink-300">
                                        <tr>
                                          <th className="px-3 py-2">Barcode</th>
                                          <th className="px-3 py-2">Status</th>
                                          <th className="px-3 py-2">Gerai Terakhir</th>
                                          <th className="px-3 py-2">Referensi / PO</th>
                                          <th className="px-3 py-2">Tgl Masuk</th>
                                          <th className="px-3 py-2">Tgl Keluar</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {shown.map((unit) => (
                                          <tr
                                            key={unit.barcode}
                                            className="border-t border-white/10 text-white"
                                          >
                                            <td className="px-3 py-2 font-mono text-xs">
                                              {unit.barcode}
                                            </td>
                                            <td className="px-3 py-2">
                                              <Badge
                                                variant={statusBadgeVariant(unit.status)}
                                                className={
                                                  badgeDarkClass[
                                                    statusBadgeVariant(unit.status)
                                                  ]
                                                }
                                              >
                                                {statusLabel(unit.status)}
                                              </Badge>
                                            </td>
                                            <td className="px-3 py-2">
                                              {unit.gerai_terakhir || "—"}
                                            </td>
                                            <td className="px-3 py-2">
                                              {unit.referensi || "—"}
                                            </td>
                                            <td className="px-3 py-2">
                                              {formatDate(unit.masuk_tanggal)}
                                            </td>
                                            <td className="px-3 py-2">
                                              {formatDate(unit.keluar_tanggal)}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                  {remaining > 0 && (
                                    <p className="text-xs text-ink-300">
                                      dan {fmt(remaining)} nomor lagi
                                    </p>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {pageRows.length === 0 && (
              <p className="px-4 py-6 text-center text-sm text-ink-300">
                {total === 0 && !query && kondisiFilter === "SEMUA" && statusFilter === "SEMUA"
                  ? "Belum ada barang master aktif."
                  : "Tidak ada barang yang cocok dengan filter."}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 px-4 py-3">
              <p className="text-sm text-ink-300">
                Menampilkan {pageRows.length} dari {fmt(total)} barang — Halaman{" "}
                {displayPage} dari {displayTotalPages}
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={DARK_OUTLINE_BTN}
                  disabled={displayPage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Sebelumnya
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={DARK_OUTLINE_BTN}
                  disabled={displayPage >= displayTotalPages}
                  onClick={() => setPage((p) => Math.min(displayTotalPages, p + 1))}
                >
                  Berikutnya
                </Button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Modal Tambah Barcode — panel Dialog terang, jadi isi pakai teks gelap. */}
      <Dialog open={!!modalRow} onOpenChange={(o) => !o && closeModal()}>
        {modalRow && (
          <>
            <DialogHeader>
              <DialogTitle>Tambah Barcode</DialogTitle>
              <DialogDescription>
                Daftarkan barcode per unit untuk barang di bawah. Registrasi ini
                tidak mengubah stok.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="rounded-lg border border-ink-200 bg-ink-50 px-3 py-2">
                <p className="font-medium text-[#1F2937]">{modalRow.item_name}</p>
                <p className="font-mono text-xs text-ink-500">{modalRow.item_sku}</p>
                <div className="mt-2">
                  <Badge
                    variant={kondisiBadgeVariant(modalRow.kondisi)}
                    className={badgeDarkClass[kondisiBadgeVariant(modalRow.kondisi)]}
                  >
                    {modalRow.kondisi}
                  </Badge>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="tambah-barcode-referensi">No PO / Referensi (opsional)</Label>
                <Input
                  id="tambah-barcode-referensi"
                  value={referensiInput}
                  onChange={(e) => setReferensiInput(e.target.value)}
                  placeholder="Mis. PO 3100011965"
                  autoComplete="off"
                />
              </div>

              <div className="space-y-1.5">
                <Label>Scan barcode</Label>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setScanOpen(true)}
                >
                  <ScanLine className="mr-2 h-4 w-4" /> Scan
                </Button>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="tambah-barcode-tempel">Tempel banyak barcode</Label>
                <Textarea
                  id="tambah-barcode-tempel"
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder="Satu barcode per baris"
                  rows={4}
                />
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={!pasteText.trim()}
                    onClick={() => {
                      addCodes(parsePastedBarcodes(pasteText));
                      setPasteText("");
                    }}
                  >
                    Tambah ke daftar
                  </Button>
                </div>
              </div>

              {codes.length > 0 && (
                <div className="space-y-1.5">
                  <Label>
                    Daftar kode yang akan disimpan ({codes.length})
                  </Label>
                  <div className="flex flex-wrap gap-1.5">
                    {codes.map((code) => (
                      <span
                        key={code}
                        className="inline-flex items-center gap-1 rounded-full border border-ink-200 bg-ink-50 px-2.5 py-1 font-mono text-xs text-[#1F2937]"
                      >
                        {code}
                        <button
                          type="button"
                          aria-label={`Hapus ${code}`}
                          onClick={() =>
                            setCodes((prev) => prev.filter((c) => c !== code))
                          }
                          className="rounded-full p-0.5 text-ink-500 hover:bg-ink-100 hover:text-[#1F2937]"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {modalValidation?.overStockWarning && (
                <p className="flex items-start gap-2 rounded-lg border border-warn-500/40 bg-warn-500/10 px-3 py-2 text-sm text-[#1F2937]">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn-500" />
                  <span>
                    Jumlah barcode akan melebihi stok live (stok{" "}
                    {fmt(modalRow.stok_live)}, sudah {fmt(modalRow.di_gudang)} di
                    gudang) — tetap boleh simpan, cek lagi barangnya.
                  </span>
                </p>
              )}

              {modalValidation && modalValidation.rejected.length > 0 && (
                <div className="space-y-1.5">
                  <Label>Ditolak ({modalValidation.rejected.length})</Label>
                  <ul className="space-y-1 text-sm">
                    {modalValidation.rejected.map((r) => (
                      <li key={r.code} className="text-brand-600">
                        <span className="font-mono text-xs">{r.code}</span> —{" "}
                        {r.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {modalValidation && modalValidation.pairNotes?.length > 0 && (
                <div className="space-y-1.5">
                  <Label>Pasangan ({modalValidation.pairNotes.length})</Label>
                  <ul className="space-y-1 text-sm">
                    {modalValidation.pairNotes.map((p) => (
                      <li key={p.code} className="text-ink-500">
                        <span className="font-mono text-xs">{p.code}</span> —{" "}
                        {p.note}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {modalValidation && codes.length > 0 && (
                <p className="text-sm text-ink-500">
                  {modalValidation.valid.length} siap disimpan
                  {modalValidation.rejected.length > 0 &&
                    ` • ${modalValidation.rejected.length} ditolak`}
                  .
                </p>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={closeModal}>
                Batal
              </Button>
              <Button
                type="button"
                disabled={
                  codes.length === 0 ||
                  savingModal ||
                  (modalValidation !== null && modalValidation.valid.length === 0)
                }
                onClick={() => void handleSaveModal()}
              >
                {savingModal
                  ? "Menyimpan…"
                  : `Simpan ${
                      modalValidation ? modalValidation.valid.length : codes.length
                    } barcode`}
              </Button>
            </DialogFooter>
          </>
        )}
      </Dialog>

      <BarcodeScanner
        open={scanOpen}
        onOpenChange={setScanOpen}
        onScan={handleScan}
        title="Scan Barcode Unit"
        description="Arahkan kamera ke barcode / SN unit. Hasil scan masuk ke daftar kode."
      />
    </div>
  );
}
