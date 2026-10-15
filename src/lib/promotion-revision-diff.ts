export type PromotionRevisionOperation = "CREATE" | "CHANGE" | "CANCEL";
export type PromotionQuestionnaireMode = "UNCONFIGURED" | "NONE" | "TEMPLATE";

export interface PromotionRevisionComparison {
  title: string;
  productName: string;
  type: string;
  startDate: string;
  endDate: string;
  operation: PromotionRevisionOperation;
  reason: string | null;
  panelRevisionId: string | null;
  panelName: string | null;
  panelRevisionNo: number | null;
  questionnaireMode: PromotionQuestionnaireMode;
  questionnaireVersionId: string | null;
  questionnaireTemplateName: string | null;
  questionnaireTemplateScope: "AGENCY" | "WORKSPACE" | null;
  questionnaireTemplateKey: string | null;
  questionnaireVersionNo: number | null;
  questionnaireContentHash: string | null;
}

export interface PromotionRevisionStoreIdentity {
  storeId: string;
  chainCode: string;
  storeCode: string;
}

export interface PromotionRevisionDiff {
  changes: { field: string; label: string; before: string; after: string }[];
  stores: {
    addedCount: number;
    removedCount: number;
    added: { chainCode: string; storeCode: string }[];
    removed: { chainCode: string; storeCode: string }[];
  };
}

export function comparePromotionRevisions(
  before: PromotionRevisionComparison,
  after: PromotionRevisionComparison,
  beforeStores: PromotionRevisionStoreIdentity[],
  afterStores: PromotionRevisionStoreIdentity[],
): PromotionRevisionDiff {
  const changes: PromotionRevisionDiff["changes"] = [];
  const addChange = (field: string, label: string, oldValue: string, newValue: string) => {
    if (oldValue !== newValue) changes.push({ field, label, before: oldValue, after: newValue });
  };

  addChange("title", "Název", before.title, after.title);
  addChange("productName", "Produkt / skupina", before.productName, after.productName);
  addChange("type", "Typ", before.type, after.type);
  addChange("startDate", "Datum od", before.startDate, after.startDate);
  addChange("endDate", "Datum do", before.endDate, after.endDate);
  addChange("operation", "Operace", operationLabel(before.operation), operationLabel(after.operation));
  addChange("reason", "Důvod", before.reason ?? "Bez důvodu", after.reason ?? "Bez důvodu");
  if (before.panelRevisionId !== after.panelRevisionId) {
    addChange("panel", "Panel", panelDescription(before), panelDescription(after));
  }
  if (before.questionnaireMode !== after.questionnaireMode
    || before.questionnaireVersionId !== after.questionnaireVersionId
    || before.questionnaireContentHash !== after.questionnaireContentHash) {
    addChange("questionnaire", "Dotazník", questionnaireDescription(before), questionnaireDescription(after));
  }

  const beforeStoreIds = new Set(beforeStores.map((store) => store.storeId));
  const afterStoreIds = new Set(afterStores.map((store) => store.storeId));
  const added = afterStores.filter((store) => !beforeStoreIds.has(store.storeId));
  const removed = beforeStores.filter((store) => !afterStoreIds.has(store.storeId));
  const toDisplay = (stores: PromotionRevisionStoreIdentity[]) => stores
    .slice()
    .sort((left, right) => left.chainCode.localeCompare(right.chainCode)
      || left.storeCode.localeCompare(right.storeCode))
    .slice(0, 10)
    .map(({ chainCode, storeCode }) => ({ chainCode, storeCode }));

  return {
    changes,
    stores: {
      addedCount: added.length,
      removedCount: removed.length,
      added: toDisplay(added),
      removed: toDisplay(removed),
    },
  };
}

function operationLabel(operation: PromotionRevisionOperation): string {
  return operation === "CREATE" ? "Vytvoření" : operation === "CHANGE" ? "Změna" : "Zrušení";
}

function panelDescription(revision: PromotionRevisionComparison): string {
  return revision.panelName && revision.panelRevisionNo !== null
    ? `${revision.panelName} · revize ${revision.panelRevisionNo}`
    : "Bez panelu";
}

function questionnaireDescription(revision: PromotionRevisionComparison): string {
  if (revision.questionnaireMode === "NONE") return "Bez dotazníku";
  if (revision.questionnaireMode === "UNCONFIGURED") return "Nenakonfigurováno";
  const scope = revision.questionnaireTemplateScope === "AGENCY" ? "agentura" : "klient";
  const identity = revision.questionnaireTemplateKey ? `${scope} / ${revision.questionnaireTemplateKey}` : scope;
  return `${revision.questionnaireTemplateName ?? "Dotazník"} · ${identity}${revision.questionnaireVersionNo === null ? "" : ` · verze ${revision.questionnaireVersionNo}`}`;
}
