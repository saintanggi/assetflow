import { describe, expect, it } from "vitest";
import { isEditablePasteTarget } from "./pasteTarget";

describe("isEditablePasteTarget", () => {
  it("mengenali input, textarea, dan select sebagai kolom teks", () => {
    expect(isEditablePasteTarget(document.createElement("input"))).toBe(true);
    expect(isEditablePasteTarget(document.createElement("textarea"))).toBe(true);
    expect(isEditablePasteTarget(document.createElement("select"))).toBe(true);
  });

  it("mengenali elemen contentEditable dan anak di dalamnya", () => {
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const child = document.createElement("span");
    editable.appendChild(child);
    expect(isEditablePasteTarget(editable)).toBe(true);
    expect(isEditablePasteTarget(child)).toBe(true);
  });

  it("contenteditable=false bukan kolom teks", () => {
    const notEditable = document.createElement("div");
    notEditable.setAttribute("contenteditable", "false");
    expect(isEditablePasteTarget(notEditable)).toBe(false);
  });

  it("elemen biasa, document, dan null bukan kolom teks", () => {
    expect(isEditablePasteTarget(document.createElement("div"))).toBe(false);
    expect(isEditablePasteTarget(document.createElement("button"))).toBe(false);
    expect(isEditablePasteTarget(document.body)).toBe(false);
    expect(isEditablePasteTarget(document)).toBe(false);
    expect(isEditablePasteTarget(null)).toBe(false);
  });
});
