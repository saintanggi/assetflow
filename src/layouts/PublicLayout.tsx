import { Link, Outlet } from "react-router-dom";
import { Toaster } from "sonner";
import { useTheme } from "../context/ThemeContext";

/**
 * Shell publik (landing, katalog, auth). Semua rute publik mengikuti tema
 * aplikasi: hitam elegan di mode gelap, terang terbaca di mode terang
 * (token ikut tema di halaman-halamannya).
 */
export function PublicLayout() {
  const { theme } = useTheme();
  const dark = theme === "dark";
  return (
    <div className={`flex min-h-screen flex-col ${dark ? "bg-shell" : "bg-ink-50"}`}>
      <header
        className={
          dark
            ? "border-b border-white/10 bg-shell/70 backdrop-blur-xl"
            : "border-b border-ink-200 bg-[#ffffff]"
        }
      >
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4">
          <Link to="/" className="flex min-h-11 items-center gap-2.5 py-1">
            <img
              src="/favicon.svg"
              alt="Logo Inventory Warehouse"
              className="h-9 w-9 rounded-xl ring-1 ring-brand-500/30"
            />
            <span
              className={`hidden whitespace-nowrap font-display text-base font-extrabold min-[420px]:inline min-[420px]:text-lg ${dark ? "text-white" : "text-[#1F2937]"}`}
            >
              Inventory Warehouse
            </span>
          </Link>
          <nav className="flex items-center gap-2 sm:gap-4">
            <Link
              to="/publik"
              className={`flex min-h-11 items-center whitespace-nowrap px-1 py-3 text-sm font-bold ${
                dark ? "text-ink-300 hover:text-white" : "text-ink-500 hover:text-brand-700"
              }`}
            >
              Katalog Publik
            </Link>
            <Link
              to="/login"
              className="flex min-h-11 items-center rounded-xl bg-brand-600 px-4 py-3 text-sm font-extrabold text-[#ffffff] transition-colors"
            >
              Masuk
            </Link>
          </nav>
        </div>
      </header>
      <main className="flex-1">
        <Outlet />
      </main>
      <footer
        className={
          dark
            ? "border-t border-white/10 bg-shell/70 py-6"
            : "border-t border-ink-200 bg-[#ffffff] py-6"
        }
      >
        <div
          className={`mx-auto max-w-7xl px-4 text-center text-sm font-semibold ${
            dark ? "text-ink-300" : "text-ink-500"
          }`}
        >
          © {new Date().getFullYear()} Inventory Warehouse — Sistem Informasi Manajemen Aset &amp; Gudang
        </div>
      </footer>
      <Toaster richColors position="top-right" />
    </div>
  );
}
