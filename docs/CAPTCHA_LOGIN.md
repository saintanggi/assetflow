# CAPTCHA Login (hCaptcha / Turnstile)

> ⏸️ **STATUS: TERTUNDA — menunggu kunci dari Anggi (temuan audit S-13, 10 Des 2026).**
> Login saat ini hanya dilindungi rate limit bawaan Supabase Auth. Persiapan
> kodenya sudah selesai (lihat "Yang sudah disiapkan" di bawah), tapi **tidak
> ada widget captcha yang dipasang** dan **tidak ada kunci** — login berjalan
> seperti sekarang tanpa perubahan perilaku.

## Yang sudah disiapkan (persiapan saja)

| Tempat | Isi |
|---|---|
| `src/lib/supabase.ts` | `CAPTCHA_SITE_KEY` (dari `VITE_CAPTCHA_SITE_KEY`, opsional) + `CAPTCHA_ENABLED`. Tanpa env, keduanya kosong/`false`. |
| `src/context/AuthContext.tsx` | `signIn(email, password, captchaToken?)` — token hanya diteruskan ke `supabase.auth.signInWithPassword({ ..., options: { captchaToken } })` bila tersedia. Tanpa token, pemanggilan identik dengan sebelumnya. |
| `src/pages/LoginPage.tsx` | Komentar wiring di `onSubmit`; belum ada widget. |
| `.env.example` | Placeholder `VITE_CAPTCHA_SITE_KEY` (kosong, berkomentar). |

## Cara Anggi mengaktifkan (bila sudah ada kunci)

1. **Buat kunci** di penyedia yang dipilih (salah satu):
   - hCaptcha: https://dashboard.hcaptcha.com → Sites → New Site → salin **Site Key** + **Secret Key**.
   - Cloudflare Turnstile: https://dash.cloudflare.com → Turnstile → Add Site → salin **Site Key** + **Secret Key**.
2. **Aktifkan di Supabase** (secret key): Supabase Dashboard → **Authentication** →
   **Bot Protection** (atau **Security** → Captcha) → pilih provider yang sama →
   tempel **Secret Key** → Save. Tanpa langkah ini, Supabase akan menolak
   token captcha walau widget sudah terpasang.
3. **Isi site key di aplikasi**: `VITE_CAPTCHA_SITE_KEY=<site key>` di `.env`
   lokal dan di Vercel → Settings → Environment Variables (Production), lalu
   deploy ulang.
4. **Pasang widget di `LoginPage.tsx`** (belum dikerjakan — butuh site key):
   pakai `@hcaptcha/react-hcaptcha` (hCaptcha) atau `@marsidev/react-turnstile`
   (Turnstile), render widget di bawah tombol login, ambil token dari
   callback-nya, lalu panggil `signIn(email, password, token)`.
5. **Uji**: login tanpa menyelesaikan captcha harus ditolak Supabase
   ("captcha verification failed" / pesan sejenis); login dengan captcha
   terisi harus jalan normal (termasuk alur MFA).

## Yang TIDAK dilakukan

- Tidak ada widget captcha yang dipasang (butuh site key yang tidak ada).
- Tidak ada kunci apa pun yang diminta, disimpan, atau ditulis ke repo.
- Tidak ada perubahan perilaku login saat ini.
