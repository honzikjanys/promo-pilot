import { describe, expect, it } from "vitest";
import { previewStoreCodes } from "@/lib/store-code-preview";

const stores = [
  { id: "one", chainId: "chain-a", chainCode: "BIL", storeCode: "00123", name: "Praha", street: null, city: "Praha", isServiceable: true },
  { id: "two", chainId: "chain-a", chainCode: "BIL", storeCode: "00456", name: "Brno", street: null, city: "Brno", isServiceable: false },
  { id: "three", chainId: "chain-b", chainCode: "TES", storeCode: "00123", name: "Tesco", street: null, city: null, isServiceable: true },
];

describe("store code paste preview", () => {
  it("splits supported separators while preserving leading zeroes and duplicate/unknown tokens", () => {
    const preview = previewStoreCodes(" 00123, 00456;\n00123\t99999 ", "chain-a", stores);
    expect(preview.tokens).toEqual(["00123", "00456", "00123", "99999"]);
    expect(preview.duplicates).toEqual(["00123"]);
    expect(preview.unknown).toEqual(["99999"]);
    expect(preview.stores.map((store) => store.storeCode)).toEqual(["00123", "00456"]);
    expect(preview.unserviceable.map((store) => store.storeCode)).toEqual(["00456"]);
  });

  it("uses the selected chain to disambiguate identical codes", () => {
    const preview = previewStoreCodes("00123", "chain-b", stores);
    expect(preview.stores.map((store) => store.name)).toEqual(["Tesco"]);
    expect(preview.unknown).toEqual([]);
  });
});