import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    globals: true,
    // Tes DB PGlite memuat WASM + menjalankan banyak migrasi di beforeAll;
    // di bawah Vitest 5 hook itu melewati batas bawaan 10 detik saat suite
    // penuh berjalan paralel.
    hookTimeout: 60_000,
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
  },
});
