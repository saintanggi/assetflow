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
        "rounded-2xl border border-white/15 bg-white/[0.07] shadow-[0_8px_32px_rgba(2,6,23,0.35)] backdrop-blur-xl transition-all duration-300 hover:border-white/25 hover:bg-white/[0.09]",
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

  /** Posting semua baris OK, dikelompokkan per (tanggal, jenisStok, gerai). */
  const handleGas = async () => {
    if (!preview || okRows.length === 0) return;
    const groups: TemplateGroup[] = groupValidatedRows(preview);
    setGasRunning(true);
    const results: TemplateGroupResult[] = [];
    try {
      for (const group of groups) {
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
          const docNumber = await postInventoryTransaction({
            idempotencyKey: crypto.randomUUID(),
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
            // PENYIMPANGAN DESAIN (lihat laporan): template bulk TIDAK meminta
            // Foto Surat Jalan, berbeda dengan form manual yang mewajibkannya.
            suratJalanUrl: null,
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
      const posted = results.filter((r) => r.docNumber).length;
      if (posted === results.length) {
        toast.success(`${posted} transaksi Barang Masuk berhasil diposting.`);
      } else {
        toast.warning(`${posted} dari ${results.length} kelompok berhasil diposting.`);
      }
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
          <CardTitle className="text-white">Upload Template Barcode</CardTitle>
          <CardDescription className="text-ink-300">
            Terima banyak barang sekaligus dari file .xlsx — tiap kelompok tanggal,
            jenis stok, gerai, dan referensi yang sama diposting sebagai satu
            transaksi. Baris yang error tidak ikut diposting. File barcode dari
            head office (sheet BARCODE 2026, atau BARCODE BARU) bisa diunggah apa adanya.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={handleDownloadTemplate}
              className="border-white/20 bg-white/10 text-white hover:border-white/25 hover:bg-white/15 hover:text-white"
            >
              <Download className="mr-2 h-4 w-4" /> Unduh Template
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
              disabled={parsing}
              className="border-white/20 bg-white/10 text-white hover:border-white/25 hover:bg-white/15 hover:text-white"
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
                <span className="font-medium text-ok-200">{okRows.length} baris OK</span>
                {errRows.length > 0 && (
                  <span className="font-medium text-brand-200">
                    {" "}• {errRows.length} baris error
                  </span>
                )}
              </p>
              {preview.length > 500 && (
                <p className="flex items-start gap-2 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-sm text-warn-100">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    Batch besar: {preview.length} baris — akan diposting sebagai{" "}
                    {groupValidatedRows(preview).length} transaksi. Periksa preview di
                    atas sebelum Gas.
                  </span>
                </p>
              )}
              <div className="max-h-96 overflow-auto rounded-lg border border-white/15">
                <table className="w-full text-left text-sm">
                  <thead className="sticky top-0 bg-shell text-xs text-ink-300">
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
                            <span className="font-medium text-ok-200">OK</span>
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
              <div className="flex justify-end">
                <Button
                  type="button"
                  onClick={handleGas}
                  disabled={gasRunning || okRows.length === 0}
                >
                  <Play className="mr-2 h-4 w-4" />
                  {gasRunning
                    ? "Memposting…"
                    : `Gas — posting ${okRows.length} baris OK (${groupValidatedRows(preview).length} transaksi)`}
                </Button>
              </div>
            </div>
          )}

          {gasResults && (
            <div className="space-y-2 rounded-lg border border-white/15 bg-white/5 p-3">
              <p className="text-sm font-medium text-white">Hasil Gas</p>
              {gasResults.map((r) => (
                <p key={r.key} className="text-sm text-white">
                  {r.tanggal} • {JENIS_LABEL[r.jenisStok] ?? r.jenisStok}
                  {r.gerai ? ` • ${r.gerai}` : ""}
                  {r.referensi ? ` • Ref ${r.referensi}` : ""} —{" "}
                  {r.docNumber ? (
                    <span className="font-medium text-ok-200">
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
      <GlassCard>
        <CardHeader>
          <CardTitle className="text-white">Form Barang Masuk</CardTitle>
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
