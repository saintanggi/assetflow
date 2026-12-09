import { describe, expect, it } from "vitest";
import { sortLogRowsOldestFirst } from "../lib/transactionLog";

const row = (txnDate: string, createdAt: string, id: string) => ({
  txnDate,
  createdAt,
  id,
});

describe("sortLogRowsOldestFirst (urutan file Excel Log Transaksi)", () => {
  it("tanggal tertua di atas, terbaru di bawah", () => {
    const rows = [
      row("2026-12-08", "2026-12-08T10:00:00Z", "c"),
      row("2026-12-01", "2026-12-01T09:00:00Z", "a"),
      row("2026-12-05", "2026-12-05T08:00:00Z", "b"),
    ];
    expect(sortLogRowsOldestFirst(rows).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("tanggal sama diurutkan berdasarkan waktu pencatatan", () => {
    const rows = [
      row("2026-12-05", "2026-12-05T11:00:00Z", "b"),
      row("2026-12-05", "2026-12-05T08:00:00Z", "a"),
    ];
    expect(sortLogRowsOldestFirst(rows).map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("tidak mengubah array asli (tampilan layar tetap terbaru di atas)", () => {
    const rows = [
      row("2026-12-08", "2026-12-08T10:00:00Z", "c"),
      row("2026-12-01", "2026-12-01T09:00:00Z", "a"),
    ];
    sortLogRowsOldestFirst(rows);
    expect(rows.map((r) => r.id)).toEqual(["c", "a"]);
  });
});
