// Shim: di Supabase Edge Function (Deno cloud bundler hanya mengizinkan npm:/jsr:/esm.sh
// dan memblokir host eksternal cdn.sheetjs.com:443). Input hanya berasal dari Google Sheet
// resmi yang dikonfigurasi Super Admin di tabel sheet_sync_sources.
export * from "npm:xlsx@0.18.5";
