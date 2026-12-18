import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./table";

// Tanpa ThemeProvider tema default gelap — persis keadaan bug dialog
// Detail Transaksi: tabel di dialog terang harus tetap terang.
function renderTable(tableDark?: boolean, rowDark?: boolean) {
  return render(
    <Table dark={tableDark}>
      <TableHeader>
        <TableRow dark={rowDark}>
          <TableHead>SKU</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        <TableRow dark={rowDark}>
          <TableCell>HDD-002</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
}

describe("Table dark merambat ke anak", () => {
  it("dark={false} di Table membuat head dan row terang walau tema gelap", () => {
    const { container } = renderTable(false);
    expect(screen.getByText("SKU").className).toContain("text-[#111827]");
    expect(screen.getByText("SKU").className).not.toContain("text-white");
    container.querySelectorAll("tr").forEach((tr) => {
      expect(tr.className).toContain("text-ink-700");
      expect(tr.className).not.toContain("text-white");
    });
    expect(container.querySelector("thead")?.className).toContain("bg-[#EEF2F7]");
  });

  it("tanpa prop tetap mengikuti tema gelap seperti sebelumnya", () => {
    renderTable();
    expect(screen.getByText("SKU").className).toContain("text-white");
  });

  it("prop eksplisit di anak menang atas prop Table", () => {
    const { container } = renderTable(false, true);
    container.querySelectorAll("tr").forEach((tr) => {
      expect(tr.className).toContain("text-white");
    });
  });
});
