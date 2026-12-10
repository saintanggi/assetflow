// Test untuk scripts/check-migration-versions.mjs — penjaga penomoran migrasi (S-18).
// Jalankan: node --test scripts/check-migration-versions.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { checkMigrationVersions } from "./check-migration-versions.mjs";

const f = (name, headerVersion = null) => ({ name, headerVersion });

test("lolos bila semua nomor unik dan header cocok", () => {
  const { errors } = checkMigrationVersions([
    f("20261210000001_unit_barcodes.sql", "20261210000001"),
    f("20261210000002_unit_barcodes_referensi.sql"),
    f("20261210000003_pagination_aggregates.sql", "20261210000003"),
  ]);
  assert.deepEqual(errors, []);
});

test("gagal bila satu nomor dipakai dua file BARU", () => {
  const { errors } = checkMigrationVersions([
    f("20261210000008_laporan_baru.sql"),
    f("20261210000008_laporan_baru_lagi.sql"),
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /duplikat 20261210000008/);
  assert.match(errors[0], /laporan_baru/);
});

test("dua pasangan duplikat lama dikecualikan (grandfathered)", () => {
  const { errors, warnings } = checkMigrationVersions([
    f("20261016000034_fix_sync_ship_asset_condition.sql", "20261016000034"),
    f("20261016000034_quick_ship_request.sql"),
    f("20261126000004_empty_stock_report_rpc.sql"),
    f("20261126000004_inventory_items_min_stock_default.sql"),
  ]);
  assert.deepEqual(errors, []);
  assert.equal(warnings.filter((w) => w.includes("duplikat lama")).length, 2);
});

test("gagal bila file ketiga memakai nomor duplikat lama", () => {
  const { errors } = checkMigrationVersions([
    f("20261126000004_empty_stock_report_rpc.sql"),
    f("20261126000004_inventory_items_min_stock_default.sql"),
    f("20261126000004_satu_lagi.sql"),
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /duplikat 20261126000004/);
});

test("gagal bila nama file tidak cocok pola versi", () => {
  const { errors } = checkMigrationVersions([
    f("fix_sesuatu.sql"),
    f("2026121_singkat.sql"),
  ]);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /tidak cocok pola/);
});

test("gagal bila header versi beda dengan nama file", () => {
  const { errors } = checkMigrationVersions([
    f("20261210000006_ship_upload_groups.sql", "20261210000009"),
  ]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /tidak sama dengan nama file/);
});

test("dua ketidakcocokan header lama dikecualikan (grandfathered)", () => {
  const { errors, warnings } = checkMigrationVersions([
    // 00023 tidak pernah jadi file — isi migrasi 00023 ada di file 00024.
    f("20261014000024_fix_reverse_txn.sql", "20261014000023"),
    // Sisa renumber fase Tinggi: file 00004 -> 00006, header lupa diubah.
    f("20261210000006_ship_upload_groups.sql", "20261210000004"),
  ]);
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /dikecualikan/);
  assert.match(warnings[1], /dikecualikan/);
});

test("loncat nomor dalam hari yang sama hanya peringatan, bukan galat", () => {
  const { errors, warnings } = checkMigrationVersions([
    f("20261014000022_split_request_items.sql"),
    f("20261014000024_fix_reverse_txn.sql", "20261014000023"),
  ]);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((w) => w.includes("loncat di 20261014")));
});
