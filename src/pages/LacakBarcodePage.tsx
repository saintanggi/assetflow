import { useState } from "react";
import type { FormEvent } from "react";
import { PackageSearch, ScanLine, Search } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "../lib/supabase";
import { lookupBarcodeDetails } from "../lib/unitBarcodes";
import type { UnitBarcodeDetail } from "../lib/unitBarcodes";
import { formatDate } from "../lib/format";
import { badgeDarkClass } from "../lib/statusColors";
import { PageHeader } from "../components/PageHeader";
import { BarcodeScanner } from "../components/BarcodeScanner";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { CardContent } from "../components/ui/card";

/**
 * Detail barcode dari lookupBarcodeDetails (src/lib/unitBarcodes.ts):
 * satu barcode bisa punya >1 baris (pasangan indoor/outdoor) — SEMUA unit
 * yang cocok ditampilkan, bukan hanya satu. Nilai kondisi/status
 * dinormalisasi saat tampil, jadi helper tampil di bawah menerima string
 * apa pun, bukan hanya union tipenya.
 */
type SearchState =
  | { kind: "idle" }
  | { kind: "loading"; code: string }
  | { kind: "found"; details: UnitBarcodeDetail[] }
  | { kind: "not-found"; code: string; totalUnits: number | null }
  | { kind: "error"; code: string; message: string };

/** Tombol outline di atas kaca gelap (ganti bawaan putih). */
const DARK_OUTLINE_BTN =
  "border-white/10 bg-white/[0.05] font-bold text-white hover:border-brand-500/60 hover:bg-white/10 hover:text-white";

function kondisiLabel(kondisi: string | null): string {
  const k = (kondisi ?? "").trim().toUpperCase();
  if (k === "BARU" || k === "RETUR" || k === "UNREADY") return k;
  return k || "—";
}

function kondisiBadgeVariant(
  kondisi: string | null
): "success" | "warning" | "destructive" | "secondary" {
  switch ((kondisi ?? "").trim().toUpperCase()) {
    case "BARU":
      return "success";
    case "RETUR":
      return "warning";
    case "UNREADY":
      return "destructive";
    default:
      return "secondary";
  }
}

/** Status unit: "di gudang" bila masih di stok, "terkirim" bila sudah keluar. */
function statusLabel(status: string | null): string {
  const s = (status ?? "").trim().toLowerCase();
  if (!s) return "—";
  if (s.includes("kirim") || s.includes("keluar") || s === "terkirim") return "Terkirim";
  if (s.includes("gudang") || s.includes("stok") || s === "di_gudang" || s === "tersedia")
    return "Di gudang";
  return status ?? "—";
}

function statusBadgeVariant(
  status: string | null
): "success" | "warning" | "secondary" {
  const s = (status ?? "").trim().toLowerCase();
  if (s.includes("kirim") || s.includes("keluar") || s === "terkirim") return "warning";
  if (s.includes("gudang") || s.includes("stok") || s === "di_gudang" || s === "tersedia")
    return "success";
  return "secondary";
}

function HistoryRow({
  label,
  value,
}: {
  label: string;
  value: string | null | undefined;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <span className="text-sm text-ink-300">{label}</span>
      <span className="text-right text-sm font-bold text-white">{value ?? "—"}</span>
    </div>
  );
}

export function LacakBarcodePage() {
  const [code, setCode] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  const [state, setState] = useState<SearchState>({ kind: "idle" });

  const doSearch = async (rawCode: string) => {
    const trimmed = rawCode.trim();
    if (!trimmed) return;
    setState({ kind: "loading", code: trimmed });
    try {
      const details = await lookupBarcodeDetails(supabase, trimmed);
      if (details.length === 0) {
        // Sebut scope yang dicek + jumlah unit terdaftar (bila bisa dihitung).
        let totalUnits: number | null = null;
        try {
          const { count } = await supabase
            .from("inventory_unit_barcodes")
            .select("barcode", { count: "exact", head: true });
          totalUnits = count;
        } catch {
          totalUnits = null;
        }
        setState({ kind: "not-found", code: trimmed, totalUnits });
        return;
      }
      setState({ kind: "found", details });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Gagal melacak barcode.";
      setState({ kind: "error", code: trimmed, message });
      toast.error(message);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void doSearch(code);
  };

  const handleScan = (scanned: string) => {
    setCode(scanned);
    void doSearch(scanned);
  };

  const searching = state.kind === "loading";

  return (
    <div>
      <PageHeader
        title="Lacak Barcode"
        description="Cari satu unit barang berdasarkan barcode/SN-nya untuk melihat barang, kondisi, status, dan riwayat masuk–keluar unit tersebut."
      />

      <div className="rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl">
        <CardContent className="p-5">
          <form onSubmit={handleSubmit} className="flex flex-col gap-3 sm:flex-row">
            <label htmlFor="lacak-barcode-input" className="sr-only">
              Barcode
            </label>
            <Input
              id="lacak-barcode-input"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Masukkan barcode / SN unit…"
              autoComplete="off"
              className="h-11 flex-1 border-white/15 bg-white/10 text-white placeholder:text-ink-300"
            />
            <div className="flex gap-2">
              <Button type="submit" disabled={!code.trim() || searching} className="h-11 flex-1 sm:flex-none">
                <Search className="mr-2 h-4 w-4" />
                {searching ? "Mencari…" : "Cari"}
              </Button>
              <Button
                type="button"
                variant="outline"
                className={`${DARK_OUTLINE_BTN} h-11 flex-1 sm:flex-none`}
                onClick={() => setScanOpen(true)}
              >
                <ScanLine className="mr-2 h-4 w-4" /> Scan
              </Button>
            </div>
          </form>
          <p className="mt-3 text-xs text-ink-300">
            Barcode dicek di tabel barcode per unit
            (inventory_unit_barcodes) — satu barcode mewakili satu unit
            fisik barang, kecuali pasangan indoor/outdoor AC yang berbagi
            satu nomor barcode untuk kedua unitnya.
          </p>
        </CardContent>
      </div>

      {state.kind === "loading" && (
        <p className="mt-6 text-sm text-ink-300" role="status">
          Mencari barcode “{state.code}”…
        </p>
      )}

      {state.kind === "not-found" && (
        <div
          className="mt-6 rounded-xl border border-white/10 bg-white/[0.05] p-6 text-center backdrop-blur-xl"
          role="status"
        >
          <PackageSearch className="mx-auto h-8 w-8 text-brand-200" />
          <p className="mt-3 font-extrabold text-white">Barcode tidak ditemukan</p>
          <p className="mt-1 text-sm text-ink-300">
            Barcode “{state.code}” tidak ada di tabel barcode per unit
            (inventory_unit_barcodes)
            {state.totalUnits !== null
              ? ` — saat ini terdaftar ${state.totalUnits.toLocaleString("id-ID")} unit.`
              : "."}
          </p>
        </div>
      )}

      {state.kind === "error" && (
        <div
          className="mt-6 rounded-xl border border-white/10 bg-white/[0.05] p-6 text-center backdrop-blur-xl"
          role="alert"
        >
          <p className="font-extrabold text-white">Gagal melacak barcode</p>
          <p className="mt-1 text-sm text-ink-300">{state.message}</p>
        </div>
      )}

      {state.kind === "found" && (
        <div className="mt-6 space-y-4">
          {state.details.length > 1 && (
            <p className="rounded-xl border border-white/10 bg-white/[0.05] px-5 py-3 text-sm text-ink-300 backdrop-blur-xl" role="status">
              Barcode ini terdaftar di {state.details.length} unit — pasangan
              indoor/outdoor yang berbagi satu nomor barcode.
            </p>
          )}
          {state.details.map((detail) => (
            <div key={`${detail.item_id}|${detail.kondisi}`} className="space-y-4">
          <div className="rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl">
            <CardContent className="p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="font-display text-lg font-extrabold text-white">
                    {detail.item_name ?? "—"}
                  </h2>
                  <p className="mt-0.5 font-mono text-sm text-ink-300">
                    {detail.item_sku ?? "—"}
                  </p>
                  <p className="mt-1 font-mono text-xs text-ink-300">
                    Barcode: {detail.barcode}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Badge
                    variant={kondisiBadgeVariant(detail.kondisi)}
                    className={badgeDarkClass[kondisiBadgeVariant(detail.kondisi)]}
                  >
                    {kondisiLabel(detail.kondisi)}
                  </Badge>
                  <Badge
                    variant={statusBadgeVariant(detail.status)}
                    className={badgeDarkClass[statusBadgeVariant(detail.status)]}
                  >
                    {statusLabel(detail.status)}
                  </Badge>
                </div>
              </div>
            </CardContent>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div className="rounded-xl border border-white/10 bg-white/[0.05] backdrop-blur-xl">
              <CardContent className="p-5">
                <h3 className="text-sm font-extrabold uppercase tracking-widest text-ink-300">
                  Riwayat Masuk
                </h3>
                <div className="mt-2 divide-y divide-white/10">
                  <HistoryRow label="Tanggal" value={formatDate(detail.masuk_tanggal)} />
                  <HistoryRow label="Nomor dokumen" value={detail.masuk_doc} />
                </div>
                {!detail.masuk_doc && !detail.masuk_tanggal && (
                  <p className="mt-2 text-sm text-ink-300">
                    Belum ada riwayat masuk tercatat untuk unit ini.
                  </p>
                )}
              </CardContent>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.05] backdrop-blur-xl">
              <CardContent className="p-5">
                <h3 className="text-sm font-extrabold uppercase tracking-widest text-ink-300">
                  Riwayat Keluar
                </h3>
                <div className="mt-2 divide-y divide-white/10">
                  <HistoryRow label="Tanggal" value={formatDate(detail.keluar_tanggal)} />
                  <HistoryRow label="No. tiket" value={detail.keluar_tiket} />
                  <HistoryRow label="Gerai" value={detail.gerai_terakhir} />
                  <HistoryRow label="Nomor dokumen" value={detail.keluar_doc} />
                </div>
                {!detail.keluar_tiket && !detail.keluar_tanggal && (
                  <p className="mt-2 text-sm text-ink-300">
                    Belum ada riwayat keluar tercatat untuk unit ini.
                  </p>
                )}
              </CardContent>
            </div>
          </div>
            </div>
          ))}
        </div>
      )}

      <BarcodeScanner
        open={scanOpen}
        onOpenChange={setScanOpen}
        onScan={handleScan}
        title="Scan Barcode Unit"
        description="Arahkan kamera ke barcode / SN unit. Hasil scan langsung dilacak."
      />
    </div>
  );
}
