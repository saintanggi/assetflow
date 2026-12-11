import { describe, expect, it } from "vitest";
import {
  arePaired,
  buildItemPairMap,
  getPartner,
  isPairAllowedDuplicate,
} from "./itemPairs.js";

const ROWS = [
  { item_a_id: "in-gree", item_b_id: "out-gree" },
  { item_a_id: "in-daikin", item_b_id: "out-daikin" },
];

describe("buildItemPairMap", () => {
  it("map dua arah; baris item sama dilewati; pasangan pertama menang", () => {
    const map = buildItemPairMap([
      ...ROWS,
      { item_a_id: "x", item_b_id: "x" },
      { item_a_id: "in-gree", item_b_id: "out-lain" },
    ]);
    expect(map.get("in-gree")).toBe("out-gree");
    expect(map.get("out-gree")).toBe("in-gree");
    expect(map.get("in-daikin")).toBe("out-daikin");
    expect(map.get("out-daikin")).toBe("in-daikin");
    expect(map.has("x")).toBe(false);
    expect(map.size).toBe(4);
  });

  it("baris kosong → map kosong", () => {
    expect(buildItemPairMap([]).size).toBe(0);
  });
});

describe("arePaired / getPartner", () => {
  const map = buildItemPairMap(ROWS);

  it("pasangan dua arah true; item sama / tidak dikenal false", () => {
    expect(arePaired(map, "in-gree", "out-gree")).toBe(true);
    expect(arePaired(map, "out-gree", "in-gree")).toBe(true);
    expect(arePaired(map, "in-gree", "out-daikin")).toBe(false);
    expect(arePaired(map, "in-gree", "in-gree")).toBe(false);
    expect(arePaired(map, "in-gree", "")).toBe(false);
    expect(arePaired(map, "tidak-ada", "out-gree")).toBe(false);
  });

  it("getPartner mengembalikan pasangan atau null", () => {
    expect(getPartner(map, "in-gree")).toBe("out-gree");
    expect(getPartner(map, "out-daikin")).toBe("in-daikin");
    expect(getPartner(map, "tidak-ada")).toBeNull();
    expect(getPartner(map, "")).toBeNull();
  });
});

describe("isPairAllowedDuplicate", () => {
  const map = buildItemPairMap(ROWS);

  it("pasangan + kondisi sama (case-insensitive) → boleh", () => {
    expect(isPairAllowedDuplicate(map, "out-gree", "BARU", "in-gree", "BARU")).toBe(true);
    expect(isPairAllowedDuplicate(map, "in-gree", "retur", "out-gree", "RETUR")).toBe(true);
  });

  it("pasangan tapi kondisi beda → tidak boleh", () => {
    expect(isPairAllowedDuplicate(map, "out-gree", "BARU", "in-gree", "RETUR")).toBe(false);
  });

  it("bukan pasangan → tidak boleh", () => {
    expect(isPairAllowedDuplicate(map, "out-daikin", "BARU", "in-gree", "BARU")).toBe(false);
  });

  it("item yang sama → tidak boleh, apa pun kondisinya", () => {
    expect(isPairAllowedDuplicate(map, "in-gree", "BARU", "in-gree", "BARU")).toBe(false);
    expect(isPairAllowedDuplicate(map, "in-gree", "BARU", "in-gree", "RETUR")).toBe(false);
  });
});
