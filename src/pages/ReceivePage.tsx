import { useEffect, useRef, useState } from "react";
import type { HTMLAttributes } from "react";
import { AlertTriangle, Download, FileUp, Play } from "lucide-react";
import { toast } from "sonner";
import { cn } from "../lib/utils";
import { supabase } from "../lib/supabase";
import { findLocationByCondition } from "../lib/stockLocations";
import {
  STATUS_ASET_BY_KONDISI,
  findTransactionIdByDocNumber,
  groupValidatedRows,
  postInventoryTransaction,
  saveMasukBarcodes,
  validateTemplateRows,
  type TemplateGroup,
  type TemplateGroupResult,
  type TemplateValidatedRow,
} from "../lib/barangMasukTemplate";
import {
  downloadBarcodeTemplate,
  lookupBarcodes,
  lookupItemBySkuOrName,
  parseTemplateFile,
  saveUnitBarcodes,
} from "../lib/unitBarcodes";
import { PageHeader } from "../components/PageHeader";
import { Button } from "../components/ui/button";
import { loadItemPairs } from "../lib/itemPairs";
import type { ItemPairMap } from "../lib/itemPairs";
import {
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card";
import { TransactionForm } from "../features/transactions/TransactionForm";

/** Permukaan kaca gelap — sama seperti dashboard & Stok Kondisi. */
function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_10px_36px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-colors duration-300 hover:border-brand-500/30 hover:bg-white/[0.07]",
        className
      )}
      {...props}
    />
  );
}

interface TemplateLocation {
  id: string;
  code: string;
}

const JENIS_LABEL: Record<string, string> = {
  BARU: "BARU",
  RETUR: "RETUR",
  UNREADY: "UNREADY",
};

export function ReceivePage() {
  const [locations, setLocations] = useState<TemplateLocation[]>([]);
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<TemplateValidatedRow[] | null>(null);
  const [parsing, setParsing] = useState(false);
  const [gasRunning, setGasRunning] = useState(false);
  const [gasResults, setGasResults] = useState<TemplateGroupResult[] | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /**
   * S-2: 1 foto Surat Jalan per file template (wajib sebelum Gas). Foto
   * dilampirkan ke SEMUA kelompok/transaksi dari file ini — satu file
   * template = satu pengiriman, jadi 1 foto cukup walau kelompoknya beda
   * tanggal/gerai. Diunggah sekali saat Gas (bukan saat dipilih) supaya
   * tidak ada file yatim bila Gas tidak jadi; URL hasil upload disimpan di
   * ref agar Gas ulang (mis. sebagian kelompok gagal) tidak mengunggah ulang.
   */
  const [templatePhoto, setTemplatePhoto] = useState<File | null>(null);
  const [templatePhotoPreview, setTemplatePhotoPreview] = useState("");
  const photoInputRef = useRef<HTMLInputElement>(null);
  const templatePhotoKeyRef = useRef("");
  const templatePhotoUrlRef = useRef<string | null>(null);
  /**
   * S-3: kunci idempotensi per kelompok, dibuat SEKALI per pratinjau dan
   * dipakai ulang tiap klik Gas — jangan regenerate per klik, kalau tidak
   * Gas kedua memposting ulang kelompok yang sama dengan kunci baru.
   * Kelompok yang sudah sukses dicatat di postedGroupKeys dan dilewati
   * (tombol Gas juga nonaktif bila semua kelompok sudah terposting).
   */
  const idempotencyKeysRef = useRef(new Map<string, string>());
  const [postedGroupKeys, setPostedGroupKeys] = useState<Set<string>>(new Set());
  // Pasangan barang yang berbagi barcode (AC Indoor ↔ Outdoor): dimuat
  // SEKALI saat halaman dibuka, dipakai validasi template — jangan fetch
  // per barcode. Gagal muat = tanpa pengecualian (perilaku lama yang ketat).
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

  // Lokasi Gudang Utama per jenis stok (tujuan Barang Masuk) — sama seperti
  // TransactionForm: kode STOK-* KHUSUS Gudang Utama, tanpa fallback.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from("locations")
        .select("id, code")
        .eq("is_active", true)
        .order("name");
      if (cancelled) return;
      if (error) {
        toast.error(`Gagal memuat lokasi: ${error.message}`);
        return;
      }
      setLocations((data ?? []) as TemplateLocation[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const okRows = preview?.filter((r) => r.ok) ?? [];
  const errRows = preview?.filter((r) => !r.ok) ?? [];
  const previewGroups = preview ? groupValidatedRows(preview) : [];
  const allGroupsPosted =
    previewGroups.length > 0 && previewGroups.every((g) => postedGroupKeys.has(g.key));

  /** Pratinjau baru = sesi Gas baru: foto, kunci idempotensi, dan jejak kelompok terposting direset. */
  const resetTemplateSession = () => {
    if (templatePhotoPreview) URL.revokeObjectURL(templatePhotoPreview);
    setTemplatePhoto(null);
    setTemplatePhotoPreview("");
    templatePhotoKeyRef.current = "";
    templatePhotoUrlRef.current = null;
    idempotencyKeysRef.current.clear();
    setPostedGroupKeys(new Set());
  };

  const handleDownloadTemplate = async () => {
    try {
      await downloadBarcodeTemplate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal mengunduh template.");
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setParsing(true);
    setGasResults(null);
    resetTemplateSession();
    try {
      const parsed = await parseTemplateFile(file);
      if (parsed.length === 0) {
        toast.error("Template kosong — tidak ada baris data.");
        setPreview(null);
        setFileName("");
        return;
      }
      const validated = await validateTemplateRows(parsed, {
        lookupItem: (query) => lookupItemBySkuOrName(supabase, query),
        lookupBarcodes: (codes) => lookupBarcodes(supabase, codes),
        pairs: itemPairs,
      });
      setPreview(validated);
      setFileName(file.name);
      const ok = validated.filter((r) => r.ok).length;
      toast.success(
        `${file.name}: ${ok} dari ${validated.length} baris OK, ${validated.length - ok} baris error.`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal membaca template.");
      setPreview(null);
      setFileName("");
    } finally {
      setParsing(false);
    }
  };

  const handleTemplatePhotoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      toast.error("Foto Surat Jalan harus JPG, PNG, atau WebP.");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error(`Ukuran foto "${file.name}" maksimal 5MB.`);
      return;
    }
    if (templatePhotoPreview) URL.revokeObjectURL(templatePhotoPreview);
    templatePhotoUrlRef.current = null; // foto baru -> diunggah ulang saat Gas
    setTemplatePhoto(file);
    setTemplatePhotoPreview(URL.createObjectURL(file));
  };

  const handleTemplatePhotoRemove = () => {
    if (templatePhotoPreview) URL.revokeObjectURL(templatePhotoPreview);
    templatePhotoUrlRef.current = null;
    setTemplatePhoto(null);
    setTemplatePhotoPreview("");
  };

  /** Unggah foto SJ template sekali; URL-nya dipakai semua kelompok. */
  const uploadTemplatePhoto = async (): Promise<string> => {
    if (templatePhotoUrlRef.current) return templatePhotoUrlRef.current;
    if (!templatePhoto) {
      throw new Error(
        "Lampirkan minimal 1 foto Surat Jalan untuk file template ini sebelum Gas."
      );
    }
    const extByMime: Record<string, string> = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
    };
    const ext =
      extByMime[templatePhoto.type] ??
      templatePhoto.name.split(".").pop()?.toLowerCase() ??
      "jpg";
    if (!templatePhotoKeyRef.current) templatePhotoKeyRef.current = crypto.randomUUID();
    const path = `template-${templatePhotoKeyRef.current}.${ext}`;
    const { error } = await supabase.storage
      .from("surat-jalan")
      .upload(path, templatePhoto, { contentType: templatePhoto.type, upsert: true });
    if (error) throw new Error(`Gagal upload foto surat jalan: ${error.message}`);
    const { data } = supabase.storage.from("surat-jalan").getPublicUrl(path);
    templatePhotoUrlRef.current = data.publicUrl;
    return data.publicUrl;
  };

  /** Posting semua baris OK, dikelompokkan per (tanggal, jenisStok, gerai). */
  const handleGas = async () => {
    if (!preview || okRows.length === 0) return;
    if (!templatePhoto) {
      toast.error(
        "Lampirkan minimal 1 foto Surat Jalan untuk file template ini sebelum Gas — 1 foto berlaku untuk semua kelompok di file ini."
      );
      return;
    }
    const groups: TemplateGroup[] = previewGroups;
    // S-3: kelompok yang sudah sukses tidak diposting ulang — hasil
    // sebelumnya dipertahankan di daftar hasil.
    const prevResults = (gasResults ?? []).filter((r) => postedGroupKeys.has(r.key));
    const pendingGroups = groups.filter((g) => !postedGroupKeys.has(g.key));
    if (pendingGroups.length === 0) {
      toast.info("Semua kelompok sudah terposting — tidak ada yang bisa di-Gas ulang.");
      return;
    }
    setGasRunning(true);
    const results: TemplateGroupResult[] = [...prevResults];
    try {
      // S-2: foto diunggah DULU; bila gagal, tidak ada kelompok yang diposting.
      const photoUrl = await uploadTemplatePhoto();
      for (const group of pendingGroups) {
        const dest = findLocationByCondition(locations, group.jenisStok, {
          preferMain: true,
        });
        if (!dest) {
          results.push({
            ...group,
            docNumber: null,
            error: `Lokasi tujuan untuk jenis stok ${JENIS_LABEL[group.jenisStok] ?? group.jenisStok} tidak ditemukan.`,
            barcodeFailed: [],
          });
          continue;
        }
        try {
          // Jalur posting yang SAMA dengan form manual (TransactionForm).
          // Referensi: nomor PO bila file HO membawanya, kalau tidak nama file.
          // S-3: kunci idempotensi dibuat sekali per kelompok dan dipakai
          // ulang — Gas ulang (mis. setelah gagal sebagian) tidak mendobel
          // kelompok yang sama.
          let idempotencyKey = idempotencyKeysRef.current.get(group.key);
          if (!idempotencyKey) {
            idempotencyKey = crypto.randomUUID();
            idempotencyKeysRef.current.set(group.key, idempotencyKey);
          }
          const docNumber = await postInventoryTransaction({
            idempotencyKey,
            type: "in",
            date: group.tanggal,
            sourceLocationId: null,
            destLocationId: dest.id,
            reference: group.referensi ? group.referensi : `Template ${fileName}`,
            notes: null,
            items: group.items.map((item) => ({
              item_id: item.itemId,
              qty: item.qty,
              ...(group.gerai ? { gerai: group.gerai } : {}),
              status_aset: STATUS_ASET_BY_KONDISI[group.jenisStok],
            })),
            // S-2: foto SJ template (1 foto per file, wajib sebelum Gas)
            // dilampirkan ke tiap transaksi dari file ini — memenuhi
            // validasi foto di server (S-12), jadi requireProof tetap true.
            suratJalanUrl: photoUrl,
          });
          // Simpan barcode unit — kegagalan di sini tidak membatalkan stok.
          let barcodeFailed: { barcode: string; reason: string }[] = [];
          const barcodeGroups = group.items
            .filter((item) => item.barcodes.length > 0)
            .map((item) => ({
              itemId: item.itemId,
              barcodes: item.barcodes,
              kondisi: group.jenisStok,
            }));
          if (barcodeGroups.length > 0) {
            let txId: string | null = null;
            try {
              txId = await findTransactionIdByDocNumber(docNumber);
            } catch {
              txId = null;
            }
            if (!txId) {
              barcodeFailed = barcodeGroups.flatMap((g) =>
                g.barcodes.map((barcode) => ({
                  barcode,
                  reason: "id transaksi tidak ditemukan",
                }))
              );
            } else {
              const saved = await saveMasukBarcodes(
                (barcodeRows) => saveUnitBarcodes(supabase, barcodeRows),
                txId,
                barcodeGroups
              );
              barcodeFailed = saved.failed;
            }
          }
          results.push({ ...group, docNumber, error: null, barcodeFailed });
        } catch (err) {
          results.push({
            ...group,
            docNumber: null,
            error: err instanceof Error ? err.message : "Gagal memposting transaksi.",
            barcodeFailed: [],
          });
        }
      }
      setGasResults(results);
      // S-3: tandai kelompok yang sukses supaya tidak bisa di-Gas ulang.
      const newlyPosted = results.filter((r) => r.docNumber).map((r) => r.key);
      if (newlyPosted.length > 0) {
        setPostedGroupKeys((prev) => new Set([...prev, ...newlyPosted]));
      }
      const posted = results.filter((r) => r.docNumber).length;
      if (posted === results.length) {
        toast.success(`${posted} transaksi Barang Masuk berhasil diposting.`);
      } else {
        toast.warning(`${posted} dari ${results.length} kelompok berhasil diposting.`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal memposting template.");
    } finally {
      setGasRunning(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="Barang Masuk"
        description="Catat penerimaan barang ke gudang"
      />
      <GlassCard className="mb-4">
        <CardHeader>
          <CardTitle className="font-extrabold text-white">Upload Template Barcode</CardTitle>
          <CardDescription className="text-ink-300">
            Terima banyak barang sekaligus dari file .xlsx — tiap kelompok tanggal,
            jenis stok, gerai, dan referensi yang sama diposting sebagai satu
            transaksi. Baris yang error tidak ikut diposting. File barcode dari
            head office (sheet BARCODE 2026, atau BARCODE BARU) bisa diunggah apa adanya.
            Lampirkan 1 foto Surat Jalan untuk file ini (wajib, berlaku untuk semua kelompok).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={handleDownloadTemplate}
              className="border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white"
            >
              <Download className="mr-2 h-4 w-4" /> Unduh Template
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
              disabled={parsing}
              className="border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white"
            >
              <FileUp className="mr-2 h-4 w-4" />
              {parsing ? "Membaca file…" : "Upload Template"}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".xlsx"
              className="hidden"
              onChange={handleFileChange}
            />
          </div>

          {preview && (
            <div className="space-y-3">
              <p className="text-sm text-white">
                {fileName} —{" "}
                <span className="font-medium text-ok-100">{okRows.length} baris OK</span>
                {errRows.length > 0 && (
                  <span className="font-medium text-brand-200">
                    {" "}• {errRows.length} baris error
                  </span>
                )}
              </p>
              {preview.length > 500 && (
                <p className="flex items-start gap-2 rounded-xl border border-white/10 bg-white/[0.05] px-3 py-2 text-sm text-warn-100">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    Batch besar: {preview.length} baris — akan diposting sebagai{" "}
                    {previewGroups.length} transaksi. Periksa preview di
                    atas sebelum Gas.
                  </span>
                </p>
              )}
              {/* S-2: foto SJ template (wajib, minimal 1 per file). */}
              <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.05] p-3">
                <p className="text-sm font-extrabold text-white">
                  Foto Surat Jalan (wajib, minimal 1)
                </p>
                <p className="text-xs text-ink-300">
                  1 foto berlaku untuk semua kelompok di file ini — walau tanggal/gerai
                  berbeda, bukti SJ-nya sama (satu file template = satu pengiriman).
                  Foto dilampirkan ke tiap transaksi yang diposting dari file ini.
                </p>
                {templatePhotoPreview && (
                  <div className="flex items-center gap-3">
                    <img
                      src={templatePhotoPreview}
                      alt="Foto surat jalan template"
                      className="h-20 w-28 rounded-xl border border-white/10 object-cover"
                    />
                    <span className="truncate text-xs text-ink-300" title={templatePhoto?.name}>
                      {templatePhoto?.name}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleTemplatePhotoRemove}
                      disabled={gasRunning}
                      className="border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white"
                    >
                      Hapus foto
                    </Button>
                  </div>
                )}
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => photoInputRef.current?.click()}
                    disabled={gasRunning}
                    className="border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/40 hover:bg-white/10 hover:text-white"
                  >
                    <FileUp className="mr-2 h-4 w-4" />
                    {templatePhoto ? "Ganti foto…" : "Pilih foto…"}
                  </Button>
                  <input
                    ref={photoInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="hidden"
                    onChange={handleTemplatePhotoSelect}
                  />
                </div>
                {!templatePhoto && (
                  <p className="text-xs text-warn-100">
                    Belum ada foto — Gas tidak bisa jalan sebelum foto dilampirkan.
                  </p>
                )}
              </div>
              <div className="max-h-96 overflow-auto rounded-xl border border-white/10">
                <table className="w-full text-left text-sm">
                  <thead className="sticky top-0 bg-shell text-xs font-extrabold uppercase tracking-wider text-ink-300">
                    <tr>
                      <th className="px-3 py-2">Baris</th>
                      <th className="px-3 py-2">Barang</th>
                      <th className="px-3 py-2">Jenis</th>
                      <th className="px-3 py-2">Tanggal</th>
                      <th className="px-3 py-2">Qty</th>
                      <th className="px-3 py-2">Gerai</th>
                      <th className="px-3 py-2">Barcode</th>
                      <th className="px-3 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.map((r) => (
                      <tr key={r.rowNumber} className="border-t border-white/10 text-white">
                        <td className="px-3 py-2">{r.rowNumber}</td>
                        <td className="px-3 py-2">
                          {r.itemName ?? r.itemSku ?? "—"}
                          {r.itemSku && r.itemName && (
                            <span className="block text-xs text-ink-300">{r.itemSku}</span>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          {r.jenisStok ? (JENIS_LABEL[r.jenisStok] ?? r.jenisStok) : "—"}
                        </td>
                        <td className="px-3 py-2">{r.tanggal ?? "—"}</td>
                        <td className="px-3 py-2">{r.qty}</td>
                        <td className="px-3 py-2">{r.gerai || "—"}</td>
                        <td className="px-3 py-2 font-mono text-xs">{r.barcode ?? "—"}</td>
                        <td className="px-3 py-2">
                          {r.ok ? (
                            <span className="font-medium text-ok-100">OK</span>
                          ) : (
                            <span className="font-medium text-brand-200">
                              {r.errors.join("; ")}
                            </span>
                          )}
                          {r.notes.map((n) => (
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
              <div className="flex flex-col items-end gap-1">
                <Button
                  type="button"
                  onClick={handleGas}
                  disabled={gasRunning || okRows.length === 0 || !templatePhoto || allGroupsPosted}
                >
                  <Play className="mr-2 h-4 w-4" />
                  {gasRunning
                    ? "Memposting…"
                    : allGroupsPosted
                      ? "Semua kelompok sudah terposting"
                      : `Gas — posting ${okRows.length} baris OK (${previewGroups.length} transaksi)`}
                </Button>
                {allGroupsPosted && (
                  <p className="text-xs text-ink-300">
                    Tombol Gas nonaktif supaya kelompok yang sama tidak terposting dua kali.
                    Upload file baru untuk batch berikutnya.
                  </p>
                )}
              </div>
            </div>
          )}

          {gasResults && (
            <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.05] p-3">
              <p className="text-sm font-extrabold text-white">Hasil Gas</p>
              {allGroupsPosted && (
                <p className="text-xs text-ink-300">
                  Semua kelompok sudah terposting — Gas ulang tidak akan memposting ulang kelompok ini.
                </p>
              )}
              {gasResults.map((r) => (
                <p key={r.key} className="text-sm text-white">
                  {r.tanggal} • {JENIS_LABEL[r.jenisStok] ?? r.jenisStok}
                  {r.gerai ? ` • ${r.gerai}` : ""}
                  {r.referensi ? ` • Ref ${r.referensi}` : ""} —{" "}
                  {r.docNumber ? (
                    <span className="font-medium text-ok-100">
                      {r.docNumber} berhasil diposting
                    </span>
                  ) : (
                    <span className="font-medium text-brand-200">
                      gagal: {r.error ?? "kesalahan tidak dikenal"}
                    </span>
                  )}
                  {r.barcodeFailed.length > 0 && (
                    <span className="block text-xs text-warn-100">
                      Stok tercatat, tapi {r.barcodeFailed.length} barcode gagal disimpan:{" "}
                      {[...new Set(r.barcodeFailed.map((f) => f.reason))].join("; ")}
                    </span>
                  )}
                </p>
              ))}
            </div>
          )}
        </CardContent>
      </GlassCard>
      <GlassCard className="border-ok-500/30">
        <CardHeader>
          <CardTitle className="font-extrabold text-white">Form Barang Masuk</CardTitle>
          <CardDescription className="text-ink-300">
            Transaksi ini menambah stok di lokasi tujuan.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <TransactionForm
            type="in"
            typeLabel="Barang Masuk"
            needSource={false}
            needDest
            submitLabel="Posting Barang Masuk"
          />
        </CardContent>
      </GlassCard>
    </div>
  );
}
