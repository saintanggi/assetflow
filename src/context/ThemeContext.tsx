import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";

/** Mode tampilan aplikasi — "dark" (kaca gelap, default sejak awal) atau
 *  "light" (terang). Pilihan disimpan per browser (localStorage) supaya
 *  tiap user bisa memilih sendiri; default selalu gelap.
 *
 *  Tema diterapkan sebagai atribut data-theme di <html>; nilai warna yang
 *  ikut tema didefinisikan di src/index.css, jadi komponen tidak perlu
 *  diubah-ubah class-nya. Hook ini aman dipakai tanpa provider (kembali
 *  ke "dark") — penting untuk smoke test yang me-render halaman langsung. */
export type Theme = "dark" | "light";

export const THEME_STORAGE_KEY = "assetflow-theme";

function readInitialTheme(): Theme {
  if (typeof window === "undefined") return "dark";
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: "dark",
  toggleTheme: () => {},
  setTheme: () => {},
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(readInitialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      /* penyimpanan tidak tersedia — tema tetap berlaku untuk sesi ini */
    }
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", theme === "dark" ? "#1F2937" : "#FFFFFF");
  }, [theme]);

  const setTheme = useCallback((next: Theme) => setThemeState(next), []);
  const toggleTheme = useCallback(
    () => setThemeState((t) => (t === "dark" ? "light" : "dark")),
    []
  );

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  return useContext(ThemeContext);
}
