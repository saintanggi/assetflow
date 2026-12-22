import { Link } from "react-router-dom";

/** Header kaca gelap untuk halaman publik (di luar shell aplikasi). */
export function PublicHeader() {
  return (
    <header className="sticky top-0 z-30 border-b border-white/10 bg-shell/70 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-7xl items-center gap-3 px-4">
        <Link to="/publik" className="flex min-h-11 items-center gap-3 py-1">
          <img
            src="/favicon.svg"
            alt="Logo Inventory Warehouse"
            className="h-9 w-9 shrink-0 rounded-xl ring-1 ring-brand-500/30"
          />
          <div className="min-w-0">
            <p className="truncate font-display text-[15px] font-extrabold leading-tight text-white">
              Inventory Warehouse
            </p>
            <p className="text-xs font-extrabold text-brand-100">
              Katalog Aset Publik
            </p>
          </div>
        </Link>
        <Link
          to="/login"
          className="ml-auto flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-xl px-3 py-3 text-sm font-bold text-ink-300 transition-colors hover:bg-white/10 hover:text-white"
        >
          Masuk staf
        </Link>
      </div>
    </header>
  );
}
