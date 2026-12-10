// Tes pengunci S-13 (audit 10 Des 2026): CAPTCHA login masih TERTUNDA.
// Persiapan yang dikunci di sini: (a) tanpa VITE_CAPTCHA_SITE_KEY, captcha
// mati total (CAPTCHA_ENABLED false) sehingga login jalan seperti sekarang;
// (b) wiring pengiriman captchaToken ke signInWithPassword ada dan hanya
// aktif bila token tersedia. TIDAK ada widget captcha yang dipasang.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";

describe("S-13 persiapan CAPTCHA", () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("tanpa VITE_CAPTCHA_SITE_KEY, CAPTCHA_ENABLED false", async () => {
    vi.stubEnv("VITE_CAPTCHA_SITE_KEY", "");
    const mod = await import("../lib/supabase");
    expect(mod.CAPTCHA_SITE_KEY).toBeUndefined();
    expect(mod.CAPTCHA_ENABLED).toBe(false);
  });

  it("dengan site key terisi, CAPTCHA_ENABLED true", async () => {
    vi.stubEnv("VITE_CAPTCHA_SITE_KEY", "test-site-key");
    const mod = await import("../lib/supabase");
    expect(mod.CAPTCHA_SITE_KEY).toBe("test-site-key");
    expect(mod.CAPTCHA_ENABLED).toBe(true);
  });

  it("AuthContext meneruskan captchaToken hanya bila tersedia", () => {
    const src = readFileSync("src/context/AuthContext.tsx", "utf8");
    // Parameter opsional di signIn…
    expect(src).toContain("captchaToken?: string");
    // …diteruskan ke Supabase hanya bila ada token (tanpa token = tanpa options).
    expect(src).toContain("...(captchaToken ? { options: { captchaToken } } : {})");
    expect(src).toContain("signInWithPassword");
  });

  it("LoginPage belum memasang widget captcha (menunggu site key)", () => {
    const src = readFileSync("src/pages/LoginPage.tsx", "utf8");
    expect(src).not.toMatch(/hcaptcha|turnstile|CAPTCHA_SITE_KEY|grecaptcha/i);
    // …tapi mencatat rencana wiring-nya agar tidak hilang.
    expect(src).toContain("S-13");
  });

  it(".env.example hanya berisi placeholder kosong untuk site key", () => {
    const src = readFileSync(".env.example", "utf8");
    expect(src).toContain("VITE_CAPTCHA_SITE_KEY=");
    expect(src).toMatch(/TERTUNDA.*menunggu kunci dari Anggi/s);
  });
});
