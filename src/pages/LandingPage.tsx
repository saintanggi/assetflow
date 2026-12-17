import { Link } from "react-router-dom";
import type { CSSProperties } from "react";
import { Vault } from "@lucasmarkes/hairline/react";
import {
  Boxes,
  ArrowLeftRight,
  QrCode,
  BarChart3,
  ArrowRight,
  } from "lucide-react";
import type { LucideIcon } from "lucide-react";

interface Feature {
  icon: LucideIcon;
  title: string;
  description: string;
}

const FEATURES: Feature[] = [
  {
    icon: Boxes,
    title: "Aset Tetap",
    description:
      "Kelola seluruh aset tetap perusahaan — dari pembelian, penempatan, hingga kondisi dan status — dalam satu tempat yang rapi.",
  },
  {
    icon: ArrowLeftRight,
    title: "Persediaan & Transaksi",
    description:
      "Catat barang masuk, keluar, transfer, dan stock opname dengan saldo real-time per gudang dan lokasi.",
  },
  {
    icon: QrCode,
    title: "QR / Barcode",
    description:
      "Setiap aset punya kode QR unik yang tertaut ke halaman publik, memudahkan identifikasi dan inventarisasi di lapangan.",
  },
  {
    icon: BarChart3,
    title: "Laporan & Audit",
    description:
      "Pantau pergerakan aset dan stok lewat laporan visual, plus jejak audit lengkap untuk setiap perubahan data.",
  },
];

export function LandingPage() {
  return (
    <div className="bg-shell text-white">
      {/* Hero */}
      <section className="relative overflow-hidden">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(220,38,38,0.13),transparent_60%)]"
        />
        <div className="relative mx-auto flex max-w-7xl flex-col items-center px-4 py-20 text-center sm:py-28">
          <img
            src="/favicon.svg"
            alt="Logo Inventory Warehouse"
            className="mb-6 h-14 w-14 rounded-2xl shadow-soft"
          />
          <div className="mb-5 h-[3px] w-12 rounded-full bg-gradient-to-r from-brand-500 to-brand-800" />
          <h1 className="font-display text-4xl font-extrabold tracking-tight text-white sm:text-5xl lg:text-6xl">
            Inventory Warehouse
          </h1>
          <p className="mt-4 max-w-2xl text-base font-semibold text-ink-300 sm:text-lg">
            Sistem informasi manajemen aset tetap dan persediaan gudang — pencatatan
            akurat, pelacakan real-time, dan transparansi penuh untuk operasional
            perusahaan Anda.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Link
              to="/publik"
              className="inline-flex h-12 items-center justify-center gap-2 rounded-xl bg-gradient-to-b from-brand-500 to-brand-700 px-6 text-base font-extrabold text-[#ffffff] shadow-glow transition-all hover:from-brand-600 hover:to-brand-800"
            >
              Lihat Katalog Publik
              <ArrowRight className="h-4 w-4" />
            </Link>
            <Link
              to="/login"
              className="inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/[0.05] px-6 text-base font-bold text-white backdrop-blur transition-colors hover:border-brand-500/40 hover:bg-white/10"
            >
              Masuk
            </Link>
          </div>
          <div
            className="mt-10 w-full max-w-sm"
            style={
              {
                "--hairline-plate": "#F7F8FA",
                "--hairline-stroke": "1.2",
              } as CSSProperties
            }
          >
            <Vault
              theme="light"
              intensity={0.7}
              aria-label="Brankas aset — gerakkan kursor untuk memutar dial"
            />
            <p className="mt-2 text-xs font-semibold text-ink-300">
              Gerakkan kursor di atas brankas — putar dialnya sampai bautnya
              terbuka.
            </p>
          </div>
        </div>
      </section>

      {/* Fitur */}
      <section className="relative border-t border-white/10">
        <div className="mx-auto max-w-7xl px-4 py-16 sm:py-20">
          <h2 className="text-center font-display text-2xl font-extrabold text-white sm:text-3xl">
            Semua kebutuhan aset dalam satu platform
          </h2>
          <p className="mx-auto mt-3 max-w-xl text-center text-sm font-semibold text-ink-300 sm:text-base">
            Dirancang untuk tim operasional, gudang, dan manajemen — mudah dipakai,
            aman, dan dapat diaudit.
          </p>
          <div className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {FEATURES.map(({ icon: Icon, title, description }) => (
              <div
                key={title}
                className="rounded-xl border border-white/10 bg-white/[0.05] p-6 shadow-[0_8px_32px_rgba(0,0,0,0.35)] backdrop-blur-xl transition-colors hover:border-brand-500/40 hover:bg-white/[0.09]"
              >
                <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-500/15 text-brand-100 ring-1 ring-inset ring-brand-500/25">
                  <Icon className="h-5 w-5" />
                </div>
                <h3 className="mt-4 text-base font-bold text-white">{title}</h3>
                <p className="mt-2 text-sm font-medium leading-relaxed text-ink-300">{description}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* CTA bawah */}
      <section className="border-t border-white/10">
        <div className="mx-auto flex max-w-7xl flex-col items-center px-4 py-14 text-center">
          <h2 className="font-display text-xl font-extrabold text-white sm:text-2xl">
            Jelajahi katalog aset yang dipublikasikan
          </h2>
          <p className="mt-2 max-w-md text-sm font-semibold text-ink-300">
            Katalog publik dapat diakses siapa pun tanpa perlu masuk — cukup pindai
            QR code pada aset.
          </p>
          <Link
            to="/publik"
            className="mt-6 inline-flex h-12 items-center justify-center gap-2 rounded-xl bg-gradient-to-b from-brand-500 to-brand-700 px-6 text-base font-extrabold text-[#ffffff] shadow-glow transition-all hover:from-brand-600 hover:to-brand-800"
          >
            Buka Katalog Publik
            <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </section>
    </div>
  );
}
