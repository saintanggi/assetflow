import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Hourglass,
  RefreshCw,
} from "lucide-react";
import { supabase } from "../lib/supabase";
import { chunkArray, fetchAllPages } from "../lib/supabasePagination";
import { fetchGudangDigitalStats } from "../lib/paginationRpc";
import { Skeleton } from "../components/ui/skeleton";
import { Button } from "../components/ui/button";
import { CardContent, CardHeader, CardTitle } from "../components/ui/card";
import { cn } from "../lib/utils";
import { todayLocalDate } from "../lib/format";
import {
  computeGudangDigital,
  type GudangDigitalData,
} from "../lib/gudangDigital";

/**
 * Gudang Digital — denah gudang isometrik dengan angka live.
 * HANYA TAMPILAN + baca data: tidak ada tulis ke DB, tidak ada perubahan
 * logika/API. Semua angka dihitung ulang dari Supabase setiap kali halaman
 * dibuka; klik pod/kartu membuka halaman terkait yang sudah ada.
 */

/** Permukaan kaca gelap — sama seperti GlassCard di DashboardPage. */
function GlassCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-white/10 bg-white/[0.05] shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur transition-all duration-300 hover:border-white/25 hover:bg-white/[0.09]",
        className
      )}
      {...props}
    />
  );
}

/** Kartu pod yang melayang di atas denah — klik untuk membuka halaman terkait. */
function PodCard({
  to,
  tag,
  title,
  status,
  tone = "ok",
  className,
  children,
}: {
  to: string;
  tag: string;
  title: string;
  status?: string;
  tone?: "ok" | "warn";
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      to={to}
      aria-label={`${tag} — ${title}`}
      className={cn(
        "absolute block w-[132px] rounded-xl border border-white/10 bg-white/[0.05] p-2.5 shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur transition-all duration-300 hover:-translate-y-0.5 hover:border-brand-500/40 sm:w-[170px] sm:p-3 lg:w-[210px]",
        className
      )}
    >
      <p className="text-[9px] font-extrabold uppercase tracking-widest text-brand-100 sm:text-[10px]">
        {tag}
      </p>
      <p className="mt-0.5 text-[13px] font-extrabold leading-tight text-white sm:text-sm">
        {title}
      </p>
      <div className="mt-1 space-y-0.5 text-[11px] font-semibold leading-snug text-ink-300 sm:text-xs">
        {children}
      </div>
      {status && (
        <span
          className={cn(
            "mt-1.5 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold sm:text-[11px]",
            tone === "warn" ? "bg-warn-500/15 text-warn-100" : "bg-ok-500/15 text-ok-100"
          )}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {status}
        </span>
      )}
    </Link>
  );
}

/** Pekerja gudang (gambar manual — figure Hairline tidak punya orang).
 * Digambar dengan kaki di (0,0) supaya mudah diposisikan atau dijalankan
 * di jalurnya. Warna baju memakai token (ikut tema): kaki/topi putih ikut
 * tema (terang di mode gelap, gelap di mode terang) supaya tetap terbaca
 * di kedua mode. */
function WorkerFigure({
  shirt,
  box = false,
  scanner = false,
}: {
  shirt: string;
  box?: boolean;
  scanner?: boolean;
}) {
  return (
    <g aria-hidden="true">
      <ellipse cx="0" cy="1" rx="10" ry="3.5" className="fill-black opacity-15" />
      <rect x="-5" y="-11" width="4" height="11" rx="1.5" className="fill-white" />
      <rect x="2" y="-11" width="4" height="11" rx="1.5" className="fill-white/70" />
      <rect x="-8" y="-24" width="16" height="14" rx="5" className={shirt} />
      {box && (
        <rect
          x="3"
          y="-20"
          width="12"
          height="9"
          rx="1"
          className="fill-warn-500 stroke-warn-600"
          strokeWidth={0.5}
        />
      )}
      {scanner && <rect x="8" y="-22" width="7" height="4" rx="1" className="fill-white" />}
      <circle cx="0" cy="-29" r="5.5" className="fill-[#FCD9B8]" />
      <path d="M -5.5,-29 a 5.5,5.5 0 0 1 11,0 z" className="fill-white" />
    </g>
  );
}

export function GudangDigitalPage() {
  const [data, setData] = useState<GudangDigitalData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const mapRef = useRef<SVGSVGElement | null>(null);

  // prefers-reduced-motion: animasi CSS dimatikan lewat media query di
  // index.css; animasi SMIL (animateMotion pejalan) tidak terjangkau CSS,
  // jadi dijeda lewat API SVG di sini. R-14: animasi pekerja/conveyor juga
  // dijeda saat tab tidak terlihat (visibilitychange) — animasi CSS dijeda
  // lewat kelas .gd-paused, SMIL lewat pauseAnimations(); begitu tab
  // terlihat lagi keduanya jalan kembali.
  useEffect(() => {
    const svg = mapRef.current;
    if (!svg) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => {
      const paused = mq.matches || document.hidden;
      svg.classList.toggle("gd-paused", document.hidden);
      if (paused) svg.pauseAnimations();
      else svg.unpauseAnimations();
    };
    apply();
    mq.addEventListener("change", apply);
    document.addEventListener("visibilitychange", apply);
    return () => {
      mq.removeEventListener("change", apply);
      document.removeEventListener("visibilitychange", apply);
    };
  }, [loading]);

  const todayStr = todayLocalDate();
  const monthLabel = (() => {
    const [y, m, d] = todayStr.split("-").map(Number);
    const name = new Date(y, m - 1, 1).toLocaleDateString("id-ID", {
      month: "short",
      year: "numeric",
    });
    return `1–${d} ${name}`;
  })();

  useEffect(() => {
    let cancelled = false;
    async function loadLegacy() {
      setLoading(true);
      setError(null);
      try {
        const today = todayLocalDate();
        const monthStart = `${today.slice(0, 8)}01`;
        const [items, balances, locRes, pendingRows, monthTx, ticketsDoneRes] =
          await Promise.all([
            fetchAllPages<{ id: string; name: string; min_stock: number | null }>(
              (from, to) =>
                supabase
                  .from("inventory_items")
                  .select("id, name, min_stock")
                  .eq("is_active", true)
                  .order("id")
                  .range(from, to)
            ),
            fetchAllPages<{ item_id: string; qty: number | string; location_id: string }>(
              (from, to) =>
                supabase
                  .from("inventory_balances")
                  .select("item_id, qty, location_id")
                  .order("item_id")
                  .order("location_id")
                  .range(from, to)
            ),
            supabase.from("locations").select("id, code"),
            fetchAllPages<{ id: string; request_id: string }>((from, to) =>
              supabase
                .from("request_items")
                .select("id, request_id")
                .in("item_status", ["pending_sebagian", "menunggu_stok"])
                .order("id")
                .range(from, to)
            ),
            fetchAllPages<{ id: string; type: string }>((from, to) =>
              supabase
                .from("inventory_transactions")
                .select("id, type")
                .in("type", ["in", "out"])
                .gte("transaction_date", monthStart)
                .lte("transaction_date", today)
                .order("id")
                .range(from, to)
            ),
            supabase
              .from("requests")
              .select("id", { count: "exact", head: true })
              .eq("status", "selesai")
              .gte("request_date", monthStart)
              .lte("request_date", today),
          ]);
        if (locRes.error) throw new Error(locRes.error.message);
        if (ticketsDoneRes.error) throw new Error(ticketsDoneRes.error.message);

        // Mutasi ledger bulan ini: ambil lewat id transaksi (ledger tidak
        // menyimpan transaction_date; pola yang sama dipakai LiveStockPage).
        const txIds = monthTx.map((t) => t.id);
        let monthLedger: { transaction_id: string; qty_change: number | string }[] = [];
        if (txIds.length > 0) {
          const chunks = await Promise.all(
            chunkArray(txIds, 100).map((chunk) =>
              fetchAllPages<{ transaction_id: string; qty_change: number | string }>(
                (from, to) =>
                  supabase
                    .from("inventory_ledger")
                    .select("transaction_id, qty_change")
                    .in("transaction_id", chunk)
                    .order("id")
                    .range(from, to)
              )
            )
          );
          monthLedger = chunks.flat();
        }

        if (cancelled) return;
        setData(
          computeGudangDigital({
            items,
            balances,
            locations: (locRes.data ?? []) as { id: string; code: string | null }[],
            pendingRows,
            monthTx,
            monthLedger,
            ticketsDoneMonth: ticketsDoneRes.count ?? 0,
          })
        );
      } catch (err) {
        if (!cancelled)
          setError(err instanceof Error ? err.message : "Gagal memuat data gudang digital.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    /**
     * Jalur utama (K-4): SATU RPC get_gudang_digital_stats menggantikan 6
     * query full-table + fan-out ledger di atas. Bila RPC gagal — migrasi
     * 20261210000003 belum diterapkan di Supabase live — kembali ke
     * loadLegacy supaya halaman tetap jalan dengan angka yang sama.
     * `workers` diturunkan dari angka RPC (aturan yang sama seperti
     * computeGudangDigital).
     */
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const stats = await fetchGudangDigitalStats(supabase);
        if (cancelled) return;
        setData({
          totalBaru: stats.totalBaru,
          totalRetur: stats.totalRetur,
          totalUnready: stats.totalUnready,
          totalStock: stats.totalStock,
          activeItems: stats.activeItems,
          criticalCount: stats.criticalCount,
          criticalTop: stats.criticalTop,
          pendingItems: stats.pendingItems,
          pendingTickets: stats.pendingTickets,
          inboundMonth: stats.inboundMonth,
          outboundMonth: stats.outboundMonth,
          ticketsDoneMonth: stats.ticketsDoneMonth,
          workers: {
            walker: stats.inboundMonth + stats.outboundMonth > 0,
            receiving: stats.inboundMonth > 0,
            rack: stats.criticalCount > 0,
            shipping: stats.pendingTickets > 0,
          },
        });
      } catch {
        await loadLegacy();
        return;
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  if (loading || !data) {
    if (!loading && error) {
      return (
        <div className="space-y-5">
          <div className="mb-2 h-[3px] w-12 rounded-full bg-gradient-to-r from-brand-500 to-brand-800" />
          <h1 className="font-display text-[26px] font-extrabold tracking-tight text-white">
            Gudang Digital
          </h1>
          <GlassCard>
            <CardContent className="p-6 text-center">
              <AlertTriangle className="mx-auto h-8 w-8 text-warn-500" />
              <p className="mt-3 font-bold text-white">
                Gagal memuat data gudang digital
              </p>
              <p className="mt-1 text-sm font-semibold text-ink-300">{error}</p>
              <Button className="mt-4" onClick={() => setReloadKey((k) => k + 1)}>
                <RefreshCw className="mr-2 h-4 w-4" /> Muat ulang
              </Button>
            </CardContent>
          </GlassCard>
        </div>
      );
    }
    return (
      <div className="space-y-5">
        <Skeleton className="h-10 w-64 bg-white/10" />
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
          <Skeleton className="aspect-[860/700] w-full bg-white/10" />
          <Skeleton className="h-96 w-full bg-white/10" />
        </div>
      </div>
    );
  }

  const now = new Date().toLocaleDateString("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  const actionCount = data.criticalCount + (data.pendingTickets > 0 ? 1 : 0);
  const fmt = (n: number) => n.toLocaleString("id-ID");

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="mb-2 h-[3px] w-12 rounded-full bg-gradient-to-r from-brand-500 to-brand-800" />
          <div className="flex items-center gap-2.5">
            <h1 className="font-display text-[26px] font-extrabold tracking-tight text-white">
              Gudang Digital
            </h1>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-ok-500/30 bg-ok-500/10 px-2.5 py-1 text-xs font-bold uppercase tracking-widest text-ok-100">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-ok-500 opacity-75 motion-reduce:animate-none" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-ok-500" />
              </span>
              Live
            </span>
          </div>
          <p className="mt-1 text-sm font-semibold text-ink-300">
            {now} — denah gudang dengan angka live, klik zona untuk membuka menunya
          </p>
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        {/* Denah isometrik */}
        <GlassCard className="relative aspect-[860/700] overflow-hidden">
          <svg
            ref={mapRef}
            viewBox="0 0 860 700"
            preserveAspectRatio="xMidYMid meet"
            className="absolute inset-0 h-full w-full"
            aria-hidden="true"
          >
            {/* lantai gudang */}
            <polygon
              points="430,60 800,250 430,440 60,250"
              className="fill-white/[0.06] stroke-white/15"
              strokeWidth={1.5}
            />
            <g className="stroke-white/10" strokeWidth={1}>
              <line x1="245" y1="155" x2="615" y2="345" />
              <line x1="615" y1="155" x2="245" y2="345" />
              <line x1="430" y1="60" x2="430" y2="440" />
              <line x1="60" y1="250" x2="800" y2="250" />
            </g>
            <polygon
              points="430,250 560,315 430,380 300,315"
              className="fill-white/[0.04] stroke-white/10"
            />
            {/* tint zona di lantai + jalur jalan merah */}
            <polygon
              points="150,240 300,240 300,330 150,330"
              className="fill-ok-500/5"
            />
            <polygon
              points="560,180 740,180 740,330 560,330"
              className="fill-white/5"
            />
            <polygon
              points="560,400 740,400 740,540 560,540"
              className="fill-brand-500/5"
            />
            <polygon
              points="150,390 300,390 300,540 150,540"
              className="fill-[#F97316]/5"
            />
            <polyline
              points="200,300 430,400 660,300"
              className="fill-none stroke-brand-500 opacity-30"
              strokeWidth={9}
              strokeLinejoin="round"
            />
            <polyline
              points="200,300 430,400 660,300"
              className="fill-none stroke-brand-700 opacity-60"
              strokeWidth={1.5}
              strokeDasharray="8 8"
              strokeLinejoin="round"
            />
            {/* rak penyimpanan 2 baris, rangka netral + box merah brand */}
            <g>
              <polygon
                points="600,190 730,255 730,215 600,150"
                className="fill-ink-100 stroke-ink-400"
                strokeWidth={1.2}
              />
              <polygon points="600,190 730,255 730,275 600,210" className="fill-ink-200" />
              <polygon points="730,255 760,240 760,260 730,275" className="fill-ink-300" />
              <g className="fill-brand-600 stroke-brand-800" strokeWidth={0.6}>
                <rect x="612" y="168" width="18" height="14" />
                <rect x="636" y="180" width="18" height="14" />
                <rect x="660" y="192" width="18" height="14" />
                <rect x="684" y="204" width="18" height="14" />
                <rect x="612" y="192" width="18" height="14" />
                <rect x="660" y="216" width="18" height="14" />
              </g>
              <polygon
                points="600,250 730,315 730,275 600,210"
                className="fill-ink-100 stroke-ink-400"
                strokeWidth={1.2}
              />
              <polygon points="600,250 730,315 730,335 600,270" className="fill-ink-200" />
              <polygon points="730,315 760,300 760,320 730,335" className="fill-ink-300" />
              <g className="fill-brand-600 stroke-brand-800" strokeWidth={0.6}>
                <rect x="612" y="228" width="18" height="14" />
                <rect x="636" y="240" width="18" height="14" />
                <rect x="660" y="252" width="18" height="14" />
                <rect x="684" y="264" width="18" height="14" />
                <rect x="708" y="276" width="18" height="14" />
              </g>
            </g>
            {/* tumpukan box penerimaan (hijau — Barang Masuk) */}
            <g>
              <polygon
                points="150,290 200,315 200,265 150,240"
                className="fill-ok-500 stroke-ok-600"
              />
              <polygon points="200,315 250,290 250,265 200,290" className="fill-ok-600" />
              <polygon
                points="150,265 200,290 250,265 200,240"
                className="fill-ok-50 stroke-ok-600"
              />
              <polygon
                points="175,240 215,260 215,220 175,200"
                className="fill-ok-500 stroke-ok-600"
              />
              <polygon points="215,260 255,240 255,220 215,240" className="fill-ok-600" />
              <polygon
                points="175,220 215,240 255,220 215,200"
                className="fill-ok-50 stroke-ok-600"
              />
            </g>
            {/* tumpukan box pengiriman (merah — Barang Keluar) */}
            <g>
              <polygon
                points="610,500 670,530 670,480 610,450"
                className="fill-brand-500 stroke-brand-600"
              />
              <polygon points="670,530 730,500 730,480 670,500" className="fill-brand-600" />
              <polygon
                points="610,480 670,510 730,480 670,450"
                className="fill-brand-50 stroke-brand-600"
              />
              <polygon
                points="635,450 675,470 675,430 635,410"
                className="fill-brand-500 stroke-brand-600"
              />
              <polygon points="675,470 715,450 715,430 675,450" className="fill-brand-600" />
              <polygon
                points="635,430 675,450 715,430 675,410"
                className="fill-brand-50 stroke-brand-600"
              />
            </g>
            {/* conveyor rak -> pengiriman, box berjalan di atasnya */}
            <g>
              <polygon
                points="545,375 655,430 655,448 545,393"
                className="fill-white/[0.15] stroke-white/25"
              />
              <polygon
                points="545,393 655,448 655,456 545,401"
                className="fill-white/[0.08]"
              />
              <g className="gd-belt">
                <polygon
                  points="560,382 580,392 580,378 560,368"
                  className="fill-brand-500 stroke-brand-700"
                />
              </g>
              <g className="gd-belt gd-belt-delay">
                <polygon
                  points="560,382 580,392 580,378 560,368"
                  className="fill-brand-500 stroke-brand-700"
                />
              </g>
            </g>
            {/* forklift parkir di halaman pengiriman */}
            <g transform="translate(-70,-55)">
              <polygon
                points="560,585 620,615 620,575 560,545"
                className="fill-warn-500 stroke-warn-600"
                strokeWidth={1.2}
              />
              <polygon points="620,615 660,595 660,575 620,595" className="fill-warn-600" />
              <polygon
                points="560,565 620,595 660,575 620,555 560,545"
                className="fill-warn-50 stroke-warn-600"
              />
              <line
                x1="652"
                y1="560"
                x2="652"
                y2="600"
                className="stroke-ink-300"
                strokeWidth={3}
              />
              <line
                x1="660"
                y1="556"
                x2="660"
                y2="596"
                className="stroke-ink-300"
                strokeWidth={3}
              />
              <line
                x1="660"
                y1="596"
                x2="678"
                y2="588"
                className="stroke-ink-300"
                strokeWidth={2.5}
              />
              <circle cx="585" cy="612" r="7" className="fill-white" />
              <circle cx="625" cy="622" r="7" className="fill-white" />
            </g>
            {/* box retur (oranye) */}
            <g>
              <polygon
                points="150,480 210,510 210,460 150,430"
                className="fill-[#FB923C] stroke-[#EA580C]"
              />
              <polygon points="210,510 270,480 270,460 210,480" className="fill-[#F97316]" />
              <polygon
                points="150,460 210,490 270,460 210,430"
                className="fill-[#FFEDD5] stroke-[#EA580C]"
              />
              <polygon
                points="180,430 230,455 230,415 180,390"
                className="fill-[#FB923C] stroke-[#EA580C]"
              />
              <polygon points="230,455 280,430 280,415 230,430" className="fill-[#F97316]" />
              <polygon
                points="180,415 230,440 280,415 230,390"
                className="fill-[#FFEDD5] stroke-[#EA580C]"
              />
            </g>
            {/* kantor pusat (kaca hitam netral, atap tint merah) */}
            <g>
              <polygon
                points="430,300 520,345 520,255 430,210"
                className="fill-white/[0.08] stroke-white/25"
                strokeWidth={1.5}
              />
              <polygon
                points="520,345 610,300 610,210 520,255"
                className="fill-white/[0.12] stroke-white/25"
                strokeWidth={1.5}
              />
              <polygon
                points="430,210 520,255 610,210 520,165"
                className="fill-brand-500/20 stroke-brand-600"
                strokeWidth={1.5}
              />
              <line x1="475" y1="232" x2="475" y2="322" className="stroke-white/15" />
              <line x1="565" y1="232" x2="565" y2="322" className="stroke-white/15" />
              <line x1="430" y1="255" x2="610" y2="255" className="stroke-white/15" />
            </g>
            {/* unready kecil */}
            <g>
              <polygon
                points="400,560 440,580 440,550 400,530"
                className="fill-white/20 stroke-white/25"
              />
              <polygon points="440,580 480,560 480,550 440,560" className="fill-white/20" />
              <polygon
                points="400,550 440,570 480,550 440,530"
                className="fill-white/20 stroke-white/25"
              />
            </g>
            {/* pohon hias */}
            <g>
              <circle cx="120" cy="330" r="14" className="fill-ok-500" />
              <rect x="117" y="330" width="6" height="14" className="fill-warn-700" />
              <circle cx="740" cy="330" r="14" className="fill-ok-500" />
              <rect x="737" y="330" width="6" height="14" className="fill-warn-700" />
            </g>
            {/* titik pending berdenyut di Pengiriman */}
            {data.pendingTickets > 0 && (
              <circle cx="700" cy="440" r="6" className="fill-brand-500 gd-pulse" />
            )}
            {/* pekerja — muncul hanya bila ada pekerjaan di zonanya.
                W3 digeser ke depan rak (650,360): jalur W1 sempat berpapasan
                dengannya di (585,333) pada mockup; titik terdekat jalur ke
                posisi baru ~51 unit, jadi tidak bersinggungan. */}
            {data.workers.walker && (
              <g>
                <animateMotion
                  dur="8s"
                  repeatCount="indefinite"
                  path="M 200,300 L 430,400 L 660,300"
                />
                <g className="gd-bob">
                  <WorkerFigure shirt="fill-ink-400" box />
                </g>
              </g>
            )}
            {data.workers.shipping && (
              <g transform="translate(648,478)">
                <g className="gd-bob">
                  <WorkerFigure shirt="fill-brand-600" box />
                </g>
              </g>
            )}
            {data.workers.rack && (
              <g transform="translate(650,360)">
                <g className="gd-bob-slow">
                  <WorkerFigure shirt="fill-ink-500" scanner />
                </g>
              </g>
            )}
            {data.workers.receiving && (
              <g>
                <animateMotion
                  dur="5s"
                  repeatCount="indefinite"
                  path="M 175,345 L 255,378 L 175,345"
                />
                <g className="gd-bob-slow">
                  <WorkerFigure shirt="fill-ok-600" />
                </g>
              </g>
            )}
          </svg>

          {/* kartu pod */}
          <PodCard
            to="/transaksi/masuk"
            tag="Penerimaan"
            title="Barang Masuk"
            status="Lancar"
            className="left-[2.7%] top-[2.5%] border-ok-500/30 bg-ok-500/10"
          >
            <p>
              Masuk {monthLabel}: <b className="text-white">{fmt(data.inboundMonth)} unit</b>
            </p>
            <p>{fmt(data.ticketsDoneMonth)} tiket selesai</p>
          </PodCard>
          <PodCard
            to="/laporan/live-stok"
            tag="Penyimpanan"
            title="Rak Gudang Utama"
            status={
              data.criticalCount > 0 ? `${fmt(data.criticalCount)} perlu perhatian` : "Aman"
            }
            tone={data.criticalCount > 0 ? "warn" : "ok"}
            className="right-[2.7%] top-[2.5%]"
          >
            <p>
              Total stok: <b className="text-white">{fmt(data.totalStock)} unit</b>
            </p>
            <p>
              <b className="text-white">{fmt(data.criticalCount)} item</b> kritis / habis
            </p>
          </PodCard>
          <PodCard
            to="/permintaan/sisa"
            tag="Pengiriman"
            title="Barang Keluar"
            status={data.pendingTickets > 0 ? "Ada pending" : "Lancar"}
            tone={data.pendingTickets > 0 ? "warn" : "ok"}
            className="bottom-[2.5%] right-[2.7%] border-brand-500/40 bg-brand-500/10"
          >
            <p>
              Keluar {monthLabel}: <b className="text-white">{fmt(data.outboundMonth)} unit</b>
            </p>
            <p>
              <b className="text-white">{fmt(data.pendingTickets)} tiket</b> pending •{" "}
              {fmt(data.pendingItems)} item
            </p>
          </PodCard>
          <PodCard
            to="/persediaan/return"
            tag="Retur"
            title="Stok Retur"
            status="Aman"
            className="bottom-[2.5%] left-[2.7%]"
          >
            <p>
              Total: <b className="text-white">{fmt(data.totalRetur)} unit</b>
            </p>
            <p>
              Stok Baru: <b className="text-white">{fmt(data.totalBaru)} unit</b>
            </p>
          </PodCard>
          <PodCard
            to="/dashboard"
            tag="Kantor Gudang"
            title={`${fmt(data.activeItems)} item aktif`}
            className="left-1/2 top-[41%] -translate-x-1/2 text-center"
          >
            <p>{fmt(data.totalStock)} unit di Gudang Utama</p>
          </PodCard>
          <PodCard
            to="/persediaan/unready"
            tag="Unready"
            title={`${fmt(data.totalUnready)} unit`}
            className="bottom-[1%] left-1/2 -translate-x-1/2 text-center"
          >
            <p>menunggu servis</p>
          </PodCard>
        </GlassCard>

        {/* Panel Perlu Tindakan */}
        <GlassCard>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 font-display text-base font-extrabold text-white">
              Perlu Tindakan
              <span className="tnum flex h-5 min-w-5 items-center justify-center rounded-full bg-brand-600 px-1.5 text-xs font-bold text-[#ffffff]">
                {actionCount}
              </span>
            </CardTitle>
            <p className="mt-0.5 text-xs font-semibold text-ink-300">
              Hanya yang tidak bisa diputuskan sistem — sisanya sudah jalan sendiri.
            </p>
          </CardHeader>
          <CardContent className="space-y-3">
            {actionCount === 0 && (
              <div className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.05] p-4">
                <CheckCircle2 className="h-5 w-5 shrink-0 text-ok-500" />
                <p className="text-sm font-semibold text-white">
                  Semua beres — tidak ada antrean hari ini.
                </p>
              </div>
            )}
            {data.criticalTop.map((item) => (
              <Link
                key={item.id}
                to={`/persediaan/${item.id}`}
                className="block rounded-xl border border-white/10 bg-white/[0.05] p-3 transition hover:-translate-y-0.5 hover:border-brand-500/40"
              >
                <span className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/15 text-brand-100 ring-1 ring-brand-500/25">
                    <AlertTriangle className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-bold text-white">
                      {item.name}
                    </span>
                    <span className="block text-xs font-semibold text-ink-300">
                      Stok siap pakai {fmt(item.stock)} • Buffer {fmt(item.buffer)}
                    </span>
                  </span>
                  <span className="shrink-0 rounded-full bg-brand-500/15 px-2 py-0.5 text-[11px] font-bold text-brand-100">
                    {item.stock === 0 ? "HABIS" : "KRITIS"}
                  </span>
                  <ChevronRight className="mt-2 h-4 w-4 shrink-0 text-ink-400" />
                </span>
              </Link>
            ))}
            {data.pendingTickets > 0 && (
              <Link
                to="/permintaan/sisa"
                className="block rounded-xl border border-white/10 bg-white/[0.05] p-3 transition hover:-translate-y-0.5 hover:border-brand-500/40"
              >
                <span className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-warn-500/15 text-warn-100 ring-1 ring-warn-500/25">
                    <Hourglass className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-bold text-white">
                      {fmt(data.pendingTickets)} tiket belum terkirim
                    </span>
                    <span className="block text-xs font-semibold text-ink-300">
                      {fmt(data.pendingItems)} item masih pending di Sisa Belum Terkirim.
                    </span>
                  </span>
                  <span className="shrink-0 rounded-full bg-warn-500/15 px-2 py-0.5 text-[11px] font-bold text-warn-100">
                    {fmt(data.pendingTickets)} TIKET
                  </span>
                  <ChevronRight className="mt-2 h-4 w-4 shrink-0 text-ink-400" />
                </span>
              </Link>
            )}
            {data.criticalCount > data.criticalTop.length && (
              <Link
                to="/persediaan/peringatan-stok"
                className="block text-center text-xs font-bold text-ink-300 transition-colors hover:text-white"
              >
                Lihat {fmt(data.criticalCount - data.criticalTop.length)} item kritis lainnya →
              </Link>
            )}
          </CardContent>
        </GlassCard>
      </div>

      <p className="text-xs font-semibold text-ink-300">
        Angka diperbarui setiap kali halaman dibuka • Gudang Utama • Masuk &amp; keluar
        dihitung dari tanggal transaksi bulan berjalan ({monthLabel}). Pekerja di denah
        muncul mengikuti pekerjaan yang berjalan — tiket pending, stok kritis, dan
        barang masuk/keluar bulan ini.
      </p>
    </div>
  );
}
