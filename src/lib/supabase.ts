import { createClient } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

if (!supabaseUrl || !supabaseAnonKey) {
  // Jangan crash saat build; runtime akan gagal jelas bila env belum diisi.
  console.warn(
    "VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY belum diisi. Salin .env.example menjadi .env lalu isi nilainya."
  );
}

export const supabase = createClient(
  supabaseUrl ?? "https://placeholder.supabase.co",
  supabaseAnonKey ?? "placeholder-anon-key"
);

/** Basis URL aplikasi untuk QR code publik, mis. https://assetflow.vercel.app */
export const APP_URL =
  (import.meta.env.VITE_APP_URL as string | undefined)?.replace(/\/$/, "") ??
  (typeof window !== "undefined" ? window.location.origin : "");

/**
 * S-13 — CAPTCHA login (hCaptcha / Turnstile): PERSIAPAN SAJA, masih TERTUNDA.
 *
 * Site key widget captcha untuk halaman login. Sengaja opsional: tanpa kunci,
 * login jalan seperti sekarang tanpa error dan tanpa widget. Kunci TIDAK ADA
 * (menunggu Anggi) — JANGAN isi nilai sembarangan di sini.
 *
 * Bila suatu hari Anggi memberikan site key: isi `VITE_CAPTCHA_SITE_KEY` di
 * `.env` (dan di Vercel → Environment Variables), pasang widget captcha di
 * `LoginPage`, lalu teruskan tokennya ke `signIn(email, password, token)`
 * (lihat `src/context/AuthContext.tsx`). Secret key-nya diaktifkan terpisah
 * di Supabase Dashboard → Authentication → Bot Protection. Panduan lengkap:
 * `docs/CAPTCHA_LOGIN.md`.
 */
export const CAPTCHA_SITE_KEY =
  (import.meta.env.VITE_CAPTCHA_SITE_KEY as string | undefined)?.trim() || undefined;

/** True bila site key captcha sudah terisi (widget boleh dipasang). */
export const CAPTCHA_ENABLED = Boolean(CAPTCHA_SITE_KEY);

/** URL detail publik sebuah aset (yang di-encode ke QR code). */
export function publicAssetUrl(publicCode: string): string {
  return `${APP_URL}/publik/aset/${encodeURIComponent(publicCode)}`;
}
