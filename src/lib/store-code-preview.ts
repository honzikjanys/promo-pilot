export interface StoreCodeCandidate {
  id: string;
  chainId: string;
  chainCode: string;
  storeCode: string;
  name: string;
  street: string | null;
  city: string | null;
  isServiceable: boolean;
}

export interface StoreCodePreview {
  tokens: string[];
  duplicates: string[];
  unknown: string[];
  stores: StoreCodeCandidate[];
  unserviceable: StoreCodeCandidate[];
}

export function previewStoreCodes(
  text: string,
  chainId: string,
  candidates: StoreCodeCandidate[],
): StoreCodePreview {
  const tokens = text.split(/[\s,;]+/).map((token) => token.trim()).filter(Boolean);
  const seen = new Set<string>();
  const duplicateSet = new Set<string>();
  const uniqueTokens: string[] = [];

  for (const token of tokens) {
    if (seen.has(token)) duplicateSet.add(token);
    else {
      seen.add(token);
      uniqueTokens.push(token);
    }
  }

  const chainStores = candidates.filter((store) => store.chainId === chainId);
  const stores = uniqueTokens.flatMap((token) => {
    const store = chainStores.find((candidate) => candidate.storeCode === token);
    return store ? [store] : [];
  });
  const matchedCodes = new Set(stores.map((store) => store.storeCode));

  return {
    tokens,
    duplicates: [...duplicateSet],
    unknown: uniqueTokens.filter((token) => !matchedCodes.has(token)),
    stores,
    unserviceable: stores.filter((store) => !store.isServiceable),
  };
}