// check-migration-versions.mjs — Penjaga penomoran migrasi Supabase (temuan audit S-18).
//
// Memindai supabase/migrations/*.sql dan GAGAL (exit 1) bila:
//   1. Ada nomor versi (14 digit awalan nama file) yang dipakai > 1 file
//      — KECUALI dua pasangan lama yang sudah diterapkan di produksi dan
//      dikecualikan eksplisit (GRANDFATHERED_DUPLICATES di bawah). Supabase
//      mengurutkan migrasi berdasarkan nama file; dua file dengan awalan
//      versi sama dieksekusi menurut urutan alfabet — rapuh dan bisa
//      berbeda dari niat penulis bila salah satu file di-rename.
//   2. Nama file tidak cocok pola `YYYYMMDDHHMMSS_nama_deskriptif.sql`.
//   3. Komentar header `-- YYYYMMDDHHMMSS ...` (bila ada di 10 baris pertama)
//      tidak sama dengan awalan versi nama file. File tanpa header versi
//      dilewati — banyak migrasi lama memang tidak punya header versi.
//
// Dua ketidakcocokan header yang SUDAH ADA di repo dikecualikan (grandfathered)
// karena file-file itu sudah diterapkan di produksi; mengubah isi file migrasi
// yang sudah diterapkan berisiko (cek hash Supabase CLI). Alasannya ada di
// docs/MIGRATIONS.md dan di daftar GRANDFATHERED_HEADER_MISMATCH di bawah.
//
// Peringatan (tidak menggagalkan): nomor urut yang loncat di hari yang sama.
// Loncat antar tanggal itu normal (counter direset tiap hari).
//
// Pemakaian:
//   node scripts/check-migration-versions.mjs [--dir supabase/migrations]
//   npm run check:migrations
// Dijalankan juga oleh CI (.github/workflows/ci.yml) di setiap push/PR ke main.

import { readdirSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = "supabase/migrations";
const VERSION_RE = /^(\d{14})_[a-z0-9_]+\.sql$/;
const HEADER_VERSION_RE = /^--\s*(\d{14})\b/;

// Nomor versi duplikat yang SUDAH ADA dan dibiarkan apa adanya: kedua
// pasangan sudah diterapkan di produksi dan me-rename file-nya berbahaya.
// Pengecualian hanya berlaku untuk pasangan file yang PERSIS seperti di bawah;
// bila ada file ketiga memakai nomor yang sama, tetap GAGAL. Alasan lengkap:
// docs/MIGRATIONS.md. Jangan tambah entri baru tanpa mencatat alasannya.
const GRANDFATHERED_DUPLICATES = new Map([
  [
    "20261016000034",
    [
      "20261016000034_fix_sync_ship_asset_condition.sql",
      "20261016000034_quick_ship_request.sql",
    ],
  ],
  [
    "20261126000004",
    [
      "20261126000004_empty_stock_report_rpc.sql",
      "20261126000004_inventory_items_min_stock_default.sql",
    ],
  ],
]);

// Ketidakcocokan header-vs-nama-file yang SUDAH ADA dan dibiarkan apa adanya.
// Jangan tambah entri baru tanpa mencatat alasannya di docs/MIGRATIONS.md.
const GRANDFATHERED_HEADER_MISMATCH = new Map([
  [
    "20261014000024_fix_reverse_txn.sql",
    {
      headerVersion: "20261014000023",
      reason:
        "Nomor 00023 tidak pernah jadi file; isi migrasi 00023 tersimpan " +
        "di file bernama 00024 (header menyebut 00023). Lihat docs/MIGRATIONS.md § 00023.",
    },
  ],
  [
    "20261210000006_ship_upload_groups.sql",
    {
      headerVersion: "20261210000004",
      reason:
        "Sisa renumber fase Tinggi (commit e9b8d42): file diganti nomor " +
        "00004 -> 00006, komentar header lupa ikut diubah. Komentar saja, " +
        "bukan isi SQL. Lihat docs/MIGRATIONS.md.",
    },
  ],
]);

/**
 * Periksa daftar file migrasi.
 * @param {{ name: string, headerVersion: string | null }[]} files
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function checkMigrationVersions(files) {
  const errors = [];
  const warnings = [];
  const byVersion = new Map();

  for (const file of files) {
    const match = VERSION_RE.exec(file.name);
    if (!match) {
      errors.push(
        `Nama file tidak cocok pola YYYYMMDDHHMMSS_nama.sql: ${file.name}`,
      );
      continue;
    }
    const version = match[1];
    if (!byVersion.has(version)) byVersion.set(version, []);
    byVersion.get(version).push(file.name);

    if (file.headerVersion === null) {
      warnings.push(`Tanpa header versi (-- YYYYMMDDHHMMSS): ${file.name}`);
      continue;
    }
    if (file.headerVersion !== version) {
      const allowed = GRANDFATHERED_HEADER_MISMATCH.get(file.name);
      if (allowed && allowed.headerVersion === file.headerVersion) {
        warnings.push(
          `Header basi (dikecualikan, sudah diterapkan): ${file.name} ` +
            `(nama ${version}, header ${file.headerVersion}) — ${allowed.reason}`,
        );
      } else {
        errors.push(
          `Header versi tidak sama dengan nama file: ${file.name} ` +
            `(nama ${version}, header ${file.headerVersion})`,
        );
      }
    }
  }

  for (const [version, names] of [...byVersion.entries()].sort()) {
    if (names.length > 1) {
      const allowed = GRANDFATHERED_DUPLICATES.get(version);
      const sameSet =
        allowed &&
        allowed.length === names.length &&
        allowed.every((n) => names.includes(n));
      if (sameSet) {
        warnings.push(
          `Nomor duplikat lama (dikecualikan, sudah diterapkan): ${version} ` +
            `dipakai ${names.length} file: ${names.join(", ")} — urutan aktual ` +
            `terverifikasi, lihat docs/MIGRATIONS.md. Jangan tambah file ke nomor ini.`,
        );
      } else {
        errors.push(
          `Nomor versi duplikat ${version} dipakai ${names.length} file: ${names.join(", ")}`,
        );
      }
    }
  }

  // Loncat nomor urut dalam hari yang sama (counter per hari) — peringatan saja.
  const byDay = new Map();
  for (const version of byVersion.keys()) {
    const day = version.slice(0, 8);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(Number(version.slice(8)));
  }
  for (const [day, counters] of [...byDay.entries()].sort()) {
    const sorted = [...counters].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i] !== sorted[i - 1] + 1) {
        warnings.push(
          `Nomor urut loncat di ${day}: ...${String(sorted[i - 1]).padStart(6, "0")} ` +
            `-> ...${String(sorted[i]).padStart(6, "0")} (cek docs/MIGRATIONS.md bila belum tercatat)`,
        );
      }
    }
  }

  return { errors, warnings };
}

function scanMigrationsDir(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => {
      const firstLines = readFileSync(join(dir, name), "utf8")
        .split("\n")
        .slice(0, 10);
      let headerVersion = null;
      for (const line of firstLines) {
        const m = HEADER_VERSION_RE.exec(line.trim());
        if (m) {
          headerVersion = m[1];
          break;
        }
      }
      return { name, headerVersion };
    });
}

// CLI — tidak jalan saat diimpor oleh test.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dirArgIndex = process.argv.indexOf("--dir");
  const dir =
    dirArgIndex >= 0 && process.argv[dirArgIndex + 1]
      ? process.argv[dirArgIndex + 1]
      : join(dirname(fileURLToPath(import.meta.url)), "..", MIGRATIONS_DIR);
  const files = scanMigrationsDir(dir);
  const { errors, warnings } = checkMigrationVersions(files);

  for (const w of warnings) console.log(`peringatan: ${w}`);
  if (errors.length > 0) {
    for (const e of errors) console.error(`GALAT: ${e}`);
    console.error(
      `\ncheck-migration-versions: GAGAL — ${errors.length} galat, ${files.length} file diperiksa.`,
    );
    console.error(
      "Jangan pakai nomor versi yang sudah ada; ambil nomor baru (lihat docs/MIGRATIONS.md).",
    );
    process.exit(1);
  }
  console.log(
    `check-migration-versions: OK — ${files.length} file, 0 nomor duplikat, ${warnings.length} peringatan.`,
  );
}
