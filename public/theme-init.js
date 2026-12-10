/* Terapkan tema tersimpan sebelum React dimuat (tanpa ini halaman sempat
   berkedip gelap bagi user yang memilih mode terang).
   File eksternal (bukan skrip inline) supaya Content-Security-Policy bisa
   melarang 'unsafe-inline' di script-src (R-7, audit 10 Des 2026). */
try {
  document.documentElement.dataset.theme =
    localStorage.getItem("assetflow-theme") === "light" ? "light" : "dark";
} catch (e) {
  document.documentElement.dataset.theme = "dark";
}
