import { describe, expect, it } from "vitest";
import { parseBoldSegments } from "./chatText.js";

describe("parseBoldSegments", () => {
  it("teks polos kembali sebagai satu segmen biasa", () => {
    expect(parseBoldSegments("Halo, apa kabar?")).toEqual([{ text: "Halo, apa kabar?", bold: false }]);
  });

  it("**tebal** dipecah menjadi segmen tebal", () => {
    expect(parseBoldSegments('Tidak ditemukan **barang keluar** hari ini')).toEqual([
      { text: "Tidak ditemukan ", bold: false },
      { text: "barang keluar", bold: true },
      { text: " hari ini", bold: false },
    ]);
  });

  it("beberapa bagian tebal dipisah dengan benar", () => {
    const out = parseBoldSegments("**A** dan **B**");
    expect(out.filter((s) => s.bold).map((s) => s.text)).toEqual(["A", "B"]);
  });

  it("penanda ** yang tidak berpasangan dibiarkan apa adanya", () => {
    expect(parseBoldSegments("harga **100")).toEqual([{ text: "harga **100", bold: false }]);
  });
});
